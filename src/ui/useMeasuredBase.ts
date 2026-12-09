/**
 * The base a task's work is measured against, live (#237): the PR's base once
 * gh answers, else the task's own base (`measuredBase` in mergeTarget.ts,
 * #487). The header's branch chip, the Files pane, the guide, the file diff
 * and the Create PR count all read it here, so none of them can measure
 * against a branch the header does not show.
 *
 * Nothing here polls: the PR's base comes from the PR store's own poll, and
 * the task's base changes only through the base picker, whose write
 * (`setTaskBase`) re-reads the task list and so re-renders every reader.
 */

import { getPrStatus, usePrStatus } from '../gh/prStore';
import type { Task } from '../types';
import { measuredBase, mergeTarget, type MergeTarget } from './mergeTarget';

/** What the PR store needs. */
type BaseTask = Pick<Task, 'id' | 'kind' | 'status' | 'branch' | 'baseBranch' | 'worktreePath' | 'repoPath'>;

function hasBranch(task: BaseTask | null): task is BaseTask {
  return task !== null && task.kind !== 'chat' && task.status !== 'archived' && task.branch !== '';
}

export interface MeasuredBase {
  /** The base name to hand the git helpers: '' when the task has no branch. */
  base: string;
  /** What the header shows, and where it came from. */
  target: MergeTarget | null;
  /**
   * gh has answered for the PR (or there is no branch to ask about). Until it
   * has, `base` may still move to the PR's: a pane says "can't find the base"
   * only once it is settled, so a stored base that is gone does not flash.
   */
  settled: boolean;
}

export function useMeasuredBase(task: BaseTask | null): MeasuredBase {
  const branchTask = task !== null && hasBranch(task) ? task : null;
  const pr = usePrStatus(branchTask);
  if (task === null) return { base: '', target: null, settled: true };
  const settled = branchTask === null || getPrStatus(branchTask.id) !== undefined;
  return { base: measuredBase(task, pr), target: mergeTarget(task, pr), settled };
}
