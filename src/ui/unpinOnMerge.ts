/**
 * A pinned task whose PR is merged leaves Pinned (#474, the owner's
 * decision): once, the first time Albedo sees that PR merged.
 *
 * Once, so a merged task you pin again stays pinned. The fact that decides it
 * is "this machine has seen PR #N of this task merged", kept per task in
 * localStorage (`albedo.pins.mergesSeen`) -- not the run's previous answer,
 * which `mergeNotice.ts` uses:
 *   - A merge that happened while Albedo was closed is seen merged on the
 *     first answer of the next run; nothing was written for it, so it unpins.
 *   - A merged task pinned again afterwards was written down when it was first
 *     seen merged, so no later answer, in this run or the next, unpins it.
 * Every merged PR of a live task is written down when first seen, pinned or
 * not: a merged task you pin later was seen merged before you pinned it.
 *
 * A PR closed without merging changes nothing, and nothing here ever pins:
 * Mark as Not Done puts nothing back. The unpin is the menu's own
 * (`setPinned(id, false)`, useTasks.ts), and writes the row the same way.
 *
 * Reads the PR store as it is polled; adds no `gh` calls of its own.
 */

import { useEffect, useRef } from 'react';
import type { Task } from '../types';
import { getPrStatus, subscribePrStatus } from '../gh/prStore';
import type { PrStatus } from '../gh/prStatus';
import { isPinned } from './pinned';
import { KEYS, readPersisted, writePersisted, type Codec } from './persisted';

/** Per task: the merged PRs already seen, and when the last was first seen. */
export interface MergesSeen {
  prs: number[];
  at: number;
}

type SeenMap = Record<string, MergesSeen>;

/** At most this many tasks are remembered, the newest kept. */
export const MAX_RECORDS = 200;

export const mergesSeenCodec: Codec<SeenMap> = {
  decode: (raw) => {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    const out: SeenMap = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v !== 'object' || v === null) continue;
      const r = v as Record<string, unknown>;
      if (typeof r.at !== 'number' || !Array.isArray(r.prs)) continue;
      out[k] = { at: r.at, prs: r.prs.filter((n): n is number => Number.isInteger(n)) };
    }
    return out;
  },
  encode: (value) => (Object.keys(value).length === 0 ? null : JSON.stringify(value)),
};

function readAll(): SeenMap {
  return readPersisted(KEYS.pinMergesSeen, mergesSeenCodec, {});
}

function writeAll(all: SeenMap): void {
  const kept = Object.entries(all)
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, MAX_RECORDS);
  writePersisted(KEYS.pinMergesSeen, mergesSeenCodec, Object.fromEntries(kept));
}

/** The merged PRs already seen for a task. */
export function mergesSeenOf(taskId: number): number[] {
  return readAll()[String(taskId)]?.prs ?? [];
}

/** What one PR answer means for one task. Pure. */
export type MergeUnpinStep =
  /** Nothing new: not merged, not known yet, or this merge was seen before. */
  | null
  /** First seen merged: write it down, and unpin the task if it is pinned. */
  | { record: number; unpin: boolean };

export function mergeUnpinStep(
  seen: readonly number[],
  pr: PrStatus | null | undefined,
  pinned: boolean,
): MergeUnpinStep {
  if (!pr || pr.state !== 'merged') return null;
  if (seen.includes(pr.number)) return null;
  return { record: pr.number, unpin: pinned };
}

export type MergeUnpinTask = Pick<Task, 'id' | 'status' | 'reviewUrl' | 'pinnedPosition'>;

/**
 * Look at every task's PR answer and unpin where a merge is first seen.
 * Archived tasks (not polled; Archive unpinned them) and review tasks (never
 * pinned; the PR is not theirs) are skipped. Returns the ids it unpinned.
 * Exported for tests; `useUnpinOnMerge` is the production caller.
 */
export function unpinMerged(
  tasks: readonly MergeUnpinTask[],
  unpin: (taskId: number) => void,
  now = Date.now(),
): number[] {
  // One read of the records per answer, whatever the task count.
  let all: SeenMap | null = null;
  const unpinned: number[] = [];
  for (const t of tasks) {
    if (t.status === 'archived' || t.reviewUrl) continue;
    const pr = getPrStatus(t.id);
    if (!pr || pr.state !== 'merged') continue;
    all ??= readAll();
    const was: MergesSeen | undefined = all[String(t.id)];
    const step = mergeUnpinStep(was?.prs ?? [], pr, isPinned(t));
    if (!step) continue;
    // Written down first: whatever the unpin does, never twice.
    all = { ...all, [String(t.id)]: { prs: [...(was?.prs ?? []), step.record], at: now } };
    writeAll(all);
    if (step.unpin) {
      unpin(t.id);
      unpinned.push(t.id);
    }
  }
  return unpinned;
}

/** Watch every task's PR as the store hears of it, and unpin on a first-seen merge. */
export function useUnpinOnMerge(tasks: readonly MergeUnpinTask[], unpin: (taskId: number) => void): void {
  const tasksRef = useRef(tasks);
  tasksRef.current = tasks;
  const unpinRef = useRef(unpin);
  unpinRef.current = unpin;
  useEffect(() => {
    const check = () => void unpinMerged(tasksRef.current, (id) => unpinRef.current(id));
    check();
    return subscribePrStatus(check);
  }, []);
}
