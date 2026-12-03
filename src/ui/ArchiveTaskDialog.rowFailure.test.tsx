/**
 * @vitest-environment jsdom
 *
 * Deleting a task whose row step fails (#470). The dialog used to call
 * `onDeleted` without waiting, so a rejected delete stayed open with nothing
 * said. It now awaits it: a failure is shown in the dialog, the button is
 * usable again, and a success closes the dialog as before.
 */

import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Task } from '../types';
import type { WorkProbe } from '../git/worktree';

const removeWorktree = vi.fn(async () => {});
// The owner's case: the worktree folder is already gone, so nothing can be read.
const probeWorkAtRisk = vi.fn(async (): Promise<WorkProbe> => ({
  risk: { files: null, ahead: null, aheadBase: null, head: null },
  filesError: 'not a git repository',
  aheadError: 'not a git repository',
}));
const mayDeleteTaskBranch = vi.fn(async () => false);

vi.mock('../git/worktree', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../git/worktree')>()),
  removeWorktree,
  probeWorkAtRisk,
  mayDeleteTaskBranch,
}));
vi.mock('../lsp/phpantom', () => ({ stopPhpantom: async () => {} }));

const { ArchiveTaskDialog } = await import('./ArchiveTaskDialog');

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const task: Task = {
  id: 12, title: 'Fix the importer', projectId: 1, repoPath: '/r/app', baseBranch: 'main', branch: 'fix-importer',
  worktreePath: '/wt/fix-importer', sessionId: 's', ownsWorktree: true, createdBranch: true, kind: 'work',
  status: 'blocked', createdAt: 1, lastActivityAt: 1, seenAt: null, summary: null,
  reviewUrl: null,
  apiError: null,
  apiErrorText: null,
  spunFromTaskId: null, pinnedPosition: null,
};

/** Holds the dialog open the way AppDialogs does: closed only by onClose or a delete that resolved. */
function Shell({ onDeleted }: { onDeleted: (id: number) => Promise<void> }) {
  const [target, setTarget] = useState<Task | null>(task);
  return (
    <ArchiveTaskDialog
      task={target}
      intent="delete"
      onClose={() => setTarget(null)}
      onArchived={() => {}}
      onDeleted={async (id) => {
        await onDeleted(id);
        setTarget(null);
      }}
    />
  );
}

async function chooseDeleteTaskOnly() {
  await waitFor(() => expect(probeWorkAtRisk).toHaveBeenCalled());
  fireEvent.click(screen.getByRole('radio', { name: /Delete the Task Only/ }));
  return screen.getByRole('button', { name: 'Delete Task Only' });
}

describe('ArchiveTaskDialog when the delete itself fails', () => {
  it('shows the failure, stays open, and lets the user try again', async () => {
    const onDeleted = vi.fn(async (): Promise<void> => {
      throw new Error('database is locked');
    });
    render(<Shell onDeleted={onDeleted} />);
    fireEvent.click(await chooseDeleteTaskOnly());

    expect(await screen.findByText('Could not delete the task: database is locked')).toBeTruthy();
    expect(screen.getByText('The task has NOT been deleted')).toBeTruthy();
    expect(screen.getByText('The task is still here, so you can try again.')).toBeTruthy();
    // Not dressed up as a git failure: no git ran.
    expect(screen.queryByText(/git refused/)).toBeNull();
    expect(removeWorktree).not.toHaveBeenCalled();
    expect(screen.getByRole('heading', { name: 'Delete Task' })).toBeTruthy();
    const button = screen.getByRole('button', { name: 'Delete Task Only' }) as HTMLButtonElement;
    expect(button.disabled).toBe(false);

    // Trying again works, and a success closes the dialog.
    onDeleted.mockImplementationOnce(async () => {});
    fireEvent.click(button);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(onDeleted).toHaveBeenCalledTimes(2);
  });

  it('closes on a delete that succeeds, with nothing shown', async () => {
    const onDeleted = vi.fn(async () => {});
    render(<Shell onDeleted={onDeleted} />);
    fireEvent.click(await chooseDeleteTaskOnly());
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(onDeleted).toHaveBeenCalledWith(12);
  });

  it('says the worktree is already gone when git succeeded and the row did not', async () => {
    probeWorkAtRisk.mockResolvedValueOnce({
      risk: { files: [], ahead: 0, aheadBase: 'main', head: 'abc' },
      filesError: null,
      aheadError: null,
    });
    const onDeleted = vi.fn(async (): Promise<void> => {
      throw new Error('database is locked');
    });
    render(<Shell onDeleted={onDeleted} />);
    await waitFor(() => expect(probeWorkAtRisk).toHaveBeenCalled());
    fireEvent.click(await screen.findByRole('button', { name: 'Delete Task, Worktree and Branch' }));

    expect(await screen.findByText('Could not delete the task: database is locked')).toBeTruthy();
    expect(removeWorktree).toHaveBeenCalledOnce();
    expect(
      screen.getByText(
        'The worktree was removed; the task is still here. “Delete the Task Only” is now selected, so trying again runs no git.',
      ),
    ).toBeTruthy();
    expect((screen.getByRole('radio', { name: /Delete the Task Only/ }) as HTMLInputElement).checked).toBe(true);

    // The retry deletes only the task: git is not run on the removed worktree again.
    onDeleted.mockImplementationOnce(async () => {});
    fireEvent.click(screen.getByRole('button', { name: 'Delete Task Only' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(removeWorktree).toHaveBeenCalledOnce();
    expect(onDeleted).toHaveBeenCalledTimes(2);
  });
});
