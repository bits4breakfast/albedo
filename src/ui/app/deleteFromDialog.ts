/**
 * What the Delete Task dialog's `onDeleted` does once git is done: remove the
 * task, then tidy up and close. Kept out of AppDialogs so it can be tested
 * without rendering the shell (#470).
 *
 * The dialog awaits the returned promise. A failed delete is logged (console
 * and `~/.albedo/logs/task-end.jsonl`) and rethrown, so the dialog stays open
 * and shows it; the dialog closes only on success. A reload that fails after
 * the task is gone is logged on its own and is not a failed delete.
 */

import { appendAlbedoLog } from '../../lib/albedoLog';
import { forgetMergeUnpin } from '../unpinOnMerge';

/** Under `~/.albedo/logs`: a task that could not be ended, and why. */
export const TASK_END_LOG = 'task-end.jsonl';

export interface DeleteFromDialogDeps {
  deleteTask: (taskId: number) => Promise<void>;
  forgetResume: (taskId: number) => void;
  endTaskEvents: (taskId: number) => Promise<void>;
  /** Closes the dialog. */
  close: () => void;
  refresh: () => Promise<void>;
  /** Defaults to {@link appendAlbedoLog}. */
  log?: (file: string, entry: Record<string, unknown>) => Promise<void>;
}

export function deleteFromDialog(deps: DeleteFromDialogDeps): (taskId: number) => Promise<void> {
  const log = deps.log ?? appendAlbedoLog;
  return async (taskId) => {
    try {
      await deps.deleteTask(taskId);
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      console.error('deleteTask failed', e);
      void log(TASK_END_LOG, { taskId, action: 'delete', ok: false, message });
      throw e;
    }
    deps.forgetResume(taskId);
    // Its PR watch for Pinned (#474): a reused id is a new task.
    forgetMergeUnpin(taskId);
    void deps.endTaskEvents(taskId).catch(() => {});
    deps.close();
    // The task is gone by now: a failed reload is not a failed delete.
    void deps.refresh().catch((e: unknown) => console.error('refresh after deleteTask failed', e));
  };
}
