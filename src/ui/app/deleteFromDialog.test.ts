/**
 * The Delete Task dialog's onDeleted (#470): a failed delete is logged and
 * rethrown so the dialog can show it, the dialog closes only on success, and
 * a reload that fails after the task is gone is not a failed delete.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { TASK_END_LOG, deleteFromDialog, type DeleteFromDialogDeps } from './deleteFromDialog';

vi.mock('../../lib/albedoLog', () => ({ appendAlbedoLog: vi.fn(async () => {}) }));

afterEach(() => {
  vi.restoreAllMocks();
});

function deps(over: Partial<DeleteFromDialogDeps> = {}) {
  return {
    deleteTask: vi.fn(async () => {}),
    forgetResume: vi.fn(),
    endTaskEvents: vi.fn(async () => {}),
    close: vi.fn(),
    refresh: vi.fn(async () => {}),
    log: vi.fn(async () => {}),
    ...over,
  };
}

describe('deleteFromDialog', () => {
  it('logs a failed delete, rethrows it, and leaves the dialog open', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const d = deps({
      deleteTask: vi.fn(async () => {
        throw new Error('FOREIGN KEY constraint failed');
      }),
    });
    await expect(deleteFromDialog(d)(124)).rejects.toThrow('FOREIGN KEY constraint failed');
    expect(d.log).toHaveBeenCalledWith(TASK_END_LOG, {
      taskId: 124,
      action: 'delete',
      ok: false,
      message: 'FOREIGN KEY constraint failed',
    });
    expect(error).toHaveBeenCalled();
    expect(d.close).not.toHaveBeenCalled();
    expect(d.forgetResume).not.toHaveBeenCalled();
    expect(d.endTaskEvents).not.toHaveBeenCalled();
    expect(d.refresh).not.toHaveBeenCalled();
  });

  it('logs a plugin rejection that is a bare string, as Tauri sends them', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const d = deps({ deleteTask: vi.fn(() => Promise.reject('database is locked')) });
    await expect(deleteFromDialog(d)(5)).rejects.toBe('database is locked');
    expect(d.log).toHaveBeenCalledWith(TASK_END_LOG, expect.objectContaining({ message: 'database is locked' }));
  });

  it('closes on success and tidies up', async () => {
    const d = deps();
    await deleteFromDialog(d)(7);
    expect(d.deleteTask).toHaveBeenCalledWith(7);
    expect(d.forgetResume).toHaveBeenCalledWith(7);
    expect(d.endTaskEvents).toHaveBeenCalledWith(7);
    expect(d.close).toHaveBeenCalledOnce();
    expect(d.refresh).toHaveBeenCalledOnce();
    expect(d.log).not.toHaveBeenCalled();
  });

  it('does not count a failed reload after the delete as a failed delete', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const d = deps({ refresh: vi.fn(() => Promise.reject(new Error('reload failed'))) });
    await expect(deleteFromDialog(d)(7)).resolves.toBeUndefined();
    expect(d.close).toHaveBeenCalledOnce();
    expect(d.log).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(error).toHaveBeenCalledWith('refresh after deleteTask failed', expect.any(Error)));
  });
});
