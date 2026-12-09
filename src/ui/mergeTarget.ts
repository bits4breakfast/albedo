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
 * The branch chip's tooltip: where the base comes from, and what a click does.
 * `review`: a review task (#287), whose base is the reviewed PR's, recorded
 * when the copy was made; it is not picked here.
 */
export function branchTooltip(branch: string, target: MergeTarget | null, prNumber: number | null, review = false): string {
  if (target === null) return `Branch ${branch}`;
  if (target.from === 'pr') {
    return `Branch ${branch}, merging into ${target.base}, the base of PR #${prNumber ?? '?'}`;
  }
  if (review) return `Branch ${branch}, measured against ${target.base}, the base of the pull request under review`;
  return `Branch ${branch}, merging into ${target.base}. Click to change the base`;
}
