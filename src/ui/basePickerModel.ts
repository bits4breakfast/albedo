/**
 * What the base picker (#487) lists, and in which order. Pure, so the order is
 * tested without a DOM or git; `BasePicker.tsx` only renders it.
 *
 * Two groups:
 *  - **Other tasks' branches** first: stacking on a sibling task is the
 *    common case. Other non-archived tasks in the same repository, each once,
 *    in the task list's order (most recent activity first).
 *  - **Branches**: the New Task dialog's base list (#88, `orderBranches`) --
 *    local branches, then remote ones with no local copy -- minus the ones
 *    already listed as a task's.
 * The task's own branch is never offered, nor its remote copy.
 *
 * A row's `value` is what is stored as the base: a branch name, not
 * `origin/x` -- `baseOrUpstream` measures a name with no local branch against
 * `origin/<name>`, and `gh pr create --base` wants the bare name.
 */

import { fuzzyMatch, normaliseQuery } from '../lib/fuzzy';
import { normalizePath } from '../git/reconcile';
import { localCheckoutFor, type BranchList } from '../git/worktree';
import type { Task } from '../types';
import { BRANCH_LIMIT, filterBranches, orderBranches } from './branchPickerModel';

export interface SiblingBranch {
  branch: string;
  /** The task's title, shown beside its branch. */
  title: string;
}

export interface BaseRow {
  group: 'tasks' | 'branches';
  /** What is shown: the branch, or a remote ref (`origin/x`). */
  label: string;
  /** What is stored as the base when this row is picked. */
  value: string;
  /** Indices into `label` to emphasise. */
  hits: number[];
  /** A task's title, for the first group. */
  title?: string;
}

type OwnTask = Pick<Task, 'id' | 'repoPath' | 'branch'>;
type OtherTask = Pick<Task, 'id' | 'repoPath' | 'branch' | 'title' | 'kind' | 'status'>;

/** Every branch name the repository has, local or on a remote (`origin/x` -> `x`). */
export function branchNamesOf(list: Pick<BranchList, 'locals' | 'remoteRefs' | 'remotes'>): Set<string> {
  return new Set([...list.locals, ...list.remoteRefs.map((r) => localCheckoutFor(r, list).branch)]);
}

/**
 * Other tasks' branches in this task's repository, each branch once, and only
 * those that exist (`exists`, from {@link branchNamesOf}): a task whose branch
 * was deleted has nothing to measure against.
 */
export function siblingBranches(own: OwnTask, tasks: readonly OtherTask[], exists?: ReadonlySet<string>): SiblingBranch[] {
  const repo = normalizePath(own.repoPath);
  const seen = new Set<string>([own.branch]);
  const out: SiblingBranch[] = [];
  for (const t of tasks) {
    if (t.id === own.id || t.kind === 'chat' || t.status === 'archived' || t.branch === '') continue;
    if (normalizePath(t.repoPath) !== repo || seen.has(t.branch)) continue;
    if (exists && !exists.has(t.branch)) continue;
    seen.add(t.branch);
    out.push({ branch: t.branch, title: t.title });
  }
  return out;
}

/**
 * The base a listed ref stands for: `origin/x` -> `x`, a local branch as it
 * is. Another remote's ref stays whole: `baseOrUpstream` falls back to
 * `origin/<name>` only, so `upstream/x` stored as `x` would not be found.
 */
export function baseValueOf(ref: string, list: Pick<BranchList, 'locals' | 'remotes'>): string {
  const { branch, track } = localCheckoutFor(ref, list);
  return track === null || track === `origin/${branch}` ? branch : ref;
}

/**
 * The "Branches" group with nothing typed: local branches, then remote ones
 * with no local copy, in the New Task dialog's order -- without the task's own
 * branch and without what the first group already lists.
 */
export function branchChoices(list: BranchList, own: string, siblings: readonly SiblingBranch[]): string[] {
  const taken = new Set(siblings.map((s) => s.branch));
  taken.add(own);
  const pickable = [
    ...list.locals,
    ...list.remoteRefs.filter((r) => !list.locals.includes(localCheckoutFor(r, list).branch)),
  ].filter((ref) => !taken.has(localCheckoutFor(ref, list).branch));
  return orderBranches(pickable, list, null);
}

/** Both groups, filtered and ranked by `query`; the first group stays first. */
export function baseRows(
  siblings: readonly SiblingBranch[],
  branches: readonly string[],
  list: Pick<BranchList, 'locals' | 'remotes'>,
  query: string,
  limit = BRANCH_LIMIT,
): BaseRow[] {
  const q = normaliseQuery(query);
  const tasks: BaseRow[] = [];
  for (const s of siblings) {
    if (q === '') {
      tasks.push({ group: 'tasks', label: s.branch, value: s.branch, hits: [], title: s.title });
      continue;
    }
    const hit = fuzzyMatch(q, s.branch, s.branch.toLowerCase());
    // A task is also found by its title: that is what the user knows it by.
    if (hit || s.title.replace(/\s+/g, '').toLowerCase().includes(q)) {
      tasks.push({ group: 'tasks', label: s.branch, value: s.branch, hits: hit?.indices ?? [], title: s.title });
    }
  }
  const rest = filterBranches(branches, query, limit).rows.map<BaseRow>((r) => ({
    group: 'branches',
    label: r.name,
    value: baseValueOf(r.name, list),
    hits: r.hits,
  }));
  return [...tasks, ...rest];
}

/** "1 commit, 2 files". */
export function workText(m: { commits: number; files: number }): string {
  return `${m.commits} ${m.commits === 1 ? 'commit' : 'commits'}, ${m.files} ${m.files === 1 ? 'file' : 'files'}`;
}

/**
 * The footer's preview (#487): how the measured work would change. Null while
 * either side is still being measured: nothing is shown then.
 * `candidate`/`current`: undefined while measuring, null when git could not say.
 */
export function previewText(
  candidateBase: string | null,
  candidate: { commits: number; files: number } | null | undefined,
  currentBase: string,
  current: { commits: number; files: number } | null | undefined,
): string | null {
  if (candidateBase === null || candidateBase === currentBase) {
    if (current === undefined) return null;
    if (current === null) return `Couldn’t measure your work against ${currentBase}.`;
    return `Your work is ${workText(current)} against ${currentBase}.`;
  }
  if (candidate === undefined || current === undefined) return null;
  if (candidate === null) return `Couldn’t measure your work against ${candidateBase}.`;
  const now = `Your work becomes ${workText(candidate)} against ${candidateBase}`;
  if (current === null) return `${now}.`;
  if (current.commits === candidate.commits && current.files === candidate.files) return `${now}, the same as now.`;
  return `${now}, from ${workText(current)}.`;
}
