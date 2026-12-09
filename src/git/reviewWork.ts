/**
 * Whether a finished turn left work on a task's branch: commits against its
 * base, or uncommitted changes. One of the two facts behind Ready to Review
 * and My Review (`ui/taskGroups.ts`); an open PR, the other way to have work,
 * comes from the PR store and needs nothing here.
 *
 * Asked once per finished turn, never on a timer: work only appears while
 * Claude works, and a turn's end is when to look. For every idle work task
 * with no open PR -- the list asks (`wantsWorkProbe`) -- since #464 keeps a
 * branch with changes and no PR in My Review, seen or not: a launch costs one
 * look per such task, one at a time (the chain below). The count is the Create PR
 * badge's (`commitsOnBranch`, through `baseOrUpstream`), and the changes are
 * the Files pane's (`uncommittedChanges`); nothing here counts on its own.
 *
 * In memory: like a PR's checks, the answer is stale by the next turn.
 */

import { useEffect, useRef, useSyncExternalStore } from 'react';
import type { Task } from '../types';
import { commitsOnBranch, uncommittedChanges } from './worktree';
import { getPrStatus } from '../gh/prStore';
import { measuredBase } from '../ui/mergeTarget';

type WorkTask = Pick<Task, 'id' | 'kind' | 'repoPath' | 'baseBranch' | 'branch' | 'worktreePath'>;

interface Entry {
  /** The finish this answer is for; a later one makes it stale. */
  finishedAt: number;
  /** The base it was measured against: a base changed since (#487) makes it stale too. */
  base: string;
  /** Null when git could not say either way. */
  work: boolean | null;
}

const cache = new Map<number, Entry>();
const inflight = new Set<string>();
const listeners = new Set<() => void>();
let version = 0;
/** One look at a time: a launch with several unseen finishes is not a burst of git. */
let chain: Promise<unknown> = Promise.resolve();

function emit(): void {
  version += 1;
  for (const l of listeners) l();
}

/**
 * Work, given the commit count and whether the worktree is dirty. Null only
 * when git answered neither; one answer showing work is enough.
 */
export function workFrom(commits: number | null, dirty: boolean | null): boolean | null {
  if ((commits ?? 0) > 0 || dirty === true) return true;
  if (commits === null && dirty === null) return null;
  return false;
}

async function gitProbe(task: WorkTask): Promise<boolean | null> {
  const [commits, dirty] = await Promise.all([
    // Against the PR's base when there is one, else the task's own, like the
    // Create PR count and the Files pane (#237, #487).
    task.branch
      ? commitsOnBranch(task.repoPath, measuredBase(task, getPrStatus(task.id) ?? null), task.branch)
      : Promise.resolve(null),
    uncommittedChanges(task.worktreePath).then(
      (c) => c.dirty,
      () => null,
    ),
  ]);
  return workFrom(commits, dirty);
}

let probe: (task: WorkTask) => Promise<boolean | null> = gitProbe;

/**
 * Whether the branch has work now (#464): the same look, asked directly, for
 * the task bar's "Create PR without Review…". Through the test seam, like the
 * list's. Never rejects; a failure reads as "cannot say".
 */
export function branchWorkNow(task: WorkTask): Promise<boolean | null> {
  return probe(task).catch(() => null);
}

/** Test seam: swap the git probe; clears the cache. */
export function setWorkProbeForTests(next: (task: WorkTask) => Promise<boolean | null>): void {
  probe = next;
  cache.clear();
  inflight.clear();
  chain = Promise.resolve();
}

/** What the probe measures the task against now: the PR's base, else the task's own (#487). */
function baseOf(task: WorkTask): string {
  return measuredBase(task, getPrStatus(task.id) ?? null);
}

/**
 * The answer for this finish and the task's base as it is now, or undefined
 * while there is none: a base changed with the picker is asked again.
 */
export function getReviewWork(task: WorkTask, finishedAt: number | null): boolean | null | undefined {
  const e = cache.get(task.id);
  return e !== undefined && e.finishedAt === finishedAt && e.base === baseOf(task) ? e.work : undefined;
}

/** Look once for this finish and base. Never rejects; a failure reads as "cannot say". */
export function probeReviewWork(task: WorkTask, finishedAt: number): Promise<void> {
  const base = baseOf(task);
  const key = `${task.id}:${finishedAt}:${base}`;
  if (inflight.has(key) || getReviewWork(task, finishedAt) !== undefined) return Promise.resolve();
  inflight.add(key);
  const run = chain.then(() =>
    probe(task)
      .catch(() => null)
      .then((work) => {
        cache.set(task.id, { finishedAt, base, work });
        emit();
      })
      .finally(() => inflight.delete(key)),
  );
  chain = run;
  return run;
}

/** Bumped on every answer, for a list that renders many tasks. */
export function useReviewWorkVersion(): number {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => {
        listeners.delete(cb);
      };
    },
    () => version,
  );
}

/** Look at each of these finishes once. */
export function useReviewWorkProbes(wanted: { task: WorkTask; finishedAt: number }[]): void {
  const ref = useRef(wanted);
  ref.current = wanted;
  // The base is in the key (#487): a task whose base changed is looked at again.
  const key = wanted.map((w) => `${w.task.id}:${w.finishedAt}:${baseOf(w.task)}`).join(',');
  useEffect(() => {
    for (const w of ref.current) void probeReviewWork(w.task, w.finishedAt);
  }, [key]);
}
