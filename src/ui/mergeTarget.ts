/**
 * The branch a task merges into, for the header (`⑂ branch → base`).
 *
 * Two sources, and only two (#487, the owner's decision):
 *  1. the PR's base, once the task has a PR: GitHub's answer is the one a
 *     merge uses, and it is changed on GitHub;
 *  2. otherwise the task's own base (`tasks.base_branch`): the branch the
 *     worktree was cut from until the user picks another (BranchChip).
 * Albedo never guesses a stack from git: a guess that missed made the Review
 * Guide cover two PRs' worth of changes (docs/REGRESSIONS.md).
 * A chat has no branch and so no base.
 */

import type { PrStatus } from '../gh/prStatus';
import type { Task } from '../types';

export interface MergeTarget {
  base: string;
  /** Where `base` came from: the PR, or the task's own base. */
  from: 'pr' | 'task';
}

export function mergeTarget(task: Pick<Task, 'kind' | 'branch' | 'baseBranch'>, pr: PrStatus | null): MergeTarget | null {
  if (task.kind === 'chat' || task.branch === '') return null;
  if (pr && pr.baseRefName !== '') return { base: pr.baseRefName, from: 'pr' };
  return task.baseBranch !== '' ? { base: task.baseBranch, from: 'task' } : null;
}

/**
 * What a task's work is measured against (#237): the branch it merges into,
 * by {@link mergeTarget}'s order, so the header's "→ base" and every count or
 * diff of the task's work (the Files pane, the guide, the file diff, the
 * commit counts) can never disagree. Measured on the owner's data: a task cut
 * from a parent branch whose PR was later retargeted to `main` showed "→ main"
 * in the header while the Files pane diffed against the parent -- which no
 * longer existed locally -- and said "No changes yet".
 *
 * No branch (a chat, the main checkout's browse task) keeps the stored base,
 * empty, exactly as before: `taskBase('')` is HEAD's upstream.
 */
export function measuredBase(task: Pick<Task, 'kind' | 'branch' | 'baseBranch'>, pr: PrStatus | null): string {
  return mergeTarget(task, pr)?.base ?? task.baseBranch;
}

/**
 * Whether the task's own base may be picked at all (#487), before asking
 * about its PR: a work task on a branch other than its base, still live. A
 * chat has no branch; a review task's base is the reviewed PR's; an archived
 * task is no longer measured; a task on its base itself (a session on main)
 * has nothing else to merge into. The ⋯ menu's "Change Base…" and the chip's
 * popover both ask this.
 */
export function baseIsPickable(task: Pick<Task, 'kind' | 'branch' | 'baseBranch' | 'status' | 'reviewUrl'>): boolean {
  return (
    task.kind !== 'chat' &&
    !task.reviewUrl &&
    task.branch !== '' &&
    task.status !== 'archived' &&
    task.branch !== task.baseBranch
  );
}

/**
 * The branch chip's tooltip: where the base comes from, and what a click does.
 * `how`: `pick` when a click opens the picker; `review` for a review task
 * (#287), whose base is the reviewed PR's; `fixed` when the base cannot be
 * changed from here now (archived, on its base, the PR not known yet).
 */
export function branchTooltip(
  branch: string,
  target: MergeTarget | null,
  prNumber: number | null,
  how: 'pick' | 'review' | 'fixed' = 'pick',
): string {
  if (target === null) return `Branch ${branch}`;
  if (target.from === 'pr') {
    return `Branch ${branch}, merging into ${target.base}, the base of PR #${prNumber ?? '?'}`;
  }
  if (how === 'review') return `Branch ${branch}, measured against ${target.base}, the base of the pull request under review`;
  if (how === 'fixed') return `Branch ${branch}, merging into ${target.base}`;
  return `Branch ${branch}, merging into ${target.base}. Click to change the base`;
}
