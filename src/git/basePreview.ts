/**
 * What the base picker (#487) asks git: how a task's work measures against a
 * candidate base, and whether a branch's tip is already in the task's history.
 *
 * Neither decides anything. The task's base is the PR's, else the one stored
 * on the task (`mergeTarget`); these only help the user choose it.
 */

import { assertValidRefName } from './slug';
import { baseOrUpstream, commitsOnBranch, git, lineChangesSince, refExists, taskBase } from './worktree';

export interface WorkMeasure {
  /** Commits on the branch that the base lacks: what a PR would hold. */
  commits: number;
  /** Files changed since the merge base, committed and uncommitted: what the Files pane lists. */
  files: number;
}

type MeasuredTask = { repoPath: string; worktreePath: string; branch: string };

/**
 * The task's work against `base`, counted the way the header and the Files
 * pane count it: commits by `commitsOnBranch`, files by the diff from
 * `taskBase`. Null when git cannot say (no merge base, a branch that is gone).
 * Never throws.
 */
export async function measureWork(task: MeasuredTask, base: string): Promise<WorkMeasure | null> {
  try {
    const merge = await taskBase(task.worktreePath, base);
    if (merge === null) return null;
    const [commits, lines] = await Promise.all([
      commitsOnBranch(task.repoPath, base, task.branch),
      lineChangesSince(task.worktreePath, merge).catch(() => null),
    ]);
    if (commits === null || lines === null) return null;
    return { commits, files: lines.size };
  } catch {
    return null;
  }
}

/** The ref a branch name stands for here: the local branch, else `origin/<name>`; null for neither. */
async function refOf(cwd: string, branch: string): Promise<string | null> {
  if (await refExists(cwd, `refs/heads/${branch}`)) return `refs/heads/${branch}`;
  if (await refExists(cwd, `refs/remotes/origin/${branch}`)) return `refs/remotes/origin/${branch}`;
  return null;
}

async function isAncestor(cwd: string, ref: string, of: string): Promise<boolean> {
  return (await git(['merge-base', '--is-ancestor', ref, of], cwd)).code === 0;
}

/**
 * Whether `branch`'s tip is in the history of the task's HEAD, past its
 * current base: the task was built on top of it ("contains its tip"). A tip
 * the current base already holds (a branch merged long ago, a sibling with no
 * commits of its own) says nothing about stacking, so it is not counted.
 * A hint only: false whenever git cannot say. Never throws.
 */
export async function tipInHistory(worktreePath: string, branch: string, currentBase: string): Promise<boolean> {
  try {
    assertValidRefName(branch, 'branch');
    const ref = await refOf(worktreePath, branch);
    if (ref === null || !(await isAncestor(worktreePath, ref, 'HEAD'))) return false;
    if (currentBase === '' || currentBase.startsWith('-')) return true;
    const base = await baseOrUpstream(worktreePath, currentBase);
    return !(await isAncestor(worktreePath, ref, base));
  } catch {
    return false;
  }
}
