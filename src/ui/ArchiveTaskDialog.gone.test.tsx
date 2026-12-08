/**
 * @vitest-environment jsdom
 *
 * Ending a task whose worktree folder was already deleted outside Albedo
 * (#485). The dialog used to probe the missing folder, show its state as
 * unknown, ask for a tick about files that cannot exist, and then fail on
 * `git worktree remove` ("is not a working tree"). It now says the folder is
 * gone, asks only about the branch, and the task can be ended.
 */

import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Task } from '../types';
import type { WorkProbe } from '../git/worktree';

const removeWorktree = vi.fn(async () => {});
const worktreeAlreadyGone = vi.fn(async () => true);
const probeWorkAtRisk = vi.fn(async (): Promise<WorkProbe> => {
  throw new Error('the missing folder must not be probed');
});
const probeBranchAtRisk = vi.fn(
  async (): Promise<WorkProbe> => ({
    risk: { files: [], ahead: 0, aheadBase: 'main', head: 'a'.repeat(40) },
    filesError: null,
    aheadError: null,
    gone: true,
  }),
);
const mayDeleteTaskBranch = vi.fn(async () => true);

vi.mock('../git/worktree', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../git/worktree')>()),
  removeWorktree,
  worktreeAlreadyGone,
  probeWorkAtRisk,
  probeBranchAtRisk,
  mayDeleteTaskBranch,
}));
vi.mock('../lsp/phpantom', () => ({ stopPhpantom: async () => {} }));

const { ArchiveTaskDialog } = await import('./ArchiveTaskDialog');

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const task: Task = {
  id: 7, title: 'Tidy the parser', projectId: 1, repoPath: '/repo', baseBranch: 'main', branch: 'feature',
  worktreePath: '/wt/feature', sessionId: 's', ownsWorktree: true, createdBranch: true, kind: 'work',
  status: 'blocked', createdAt: 1, lastActivityAt: 1, seenAt: null, summary: null,
  reviewUrl: null,
  apiError: null,
  apiErrorText: null,
  spunFromTaskId: null, pinnedPosition: null,
};

const GONE = /The worktree folder is already gone;/;

function Shell({ intent, onEnded }: { intent: 'delete' | 'archive'; onEnded: (id: number) => Promise<void> }) {
  const [target, setTarget] = useState<Task | null>(task);
  const end = async (id: number) => {
    await onEnded(id);
    setTarget(null);
  };
  return (
    <ArchiveTaskDialog
      task={target}
      intent={intent}
      onClose={() => setTarget(null)}
      onArchived={end}
      onDeleted={end}
    />
  );
}

describe('ArchiveTaskDialog when the worktree folder is already gone', () => {
  it('says so, asks for no tick, and the delete completes', async () => {
    const onEnded = vi.fn(async () => {});
    render(<Shell intent="delete" onEnded={onEnded} />);

    expect(await screen.findByText(GONE)).toBeTruthy();
    expect(screen.getByText('folder already gone · nothing unmerged')).toBeTruthy();
    expect(worktreeAlreadyGone).toHaveBeenCalledWith('/repo', '/wt/feature');
    expect(probeBranchAtRisk).toHaveBeenCalledWith('/repo', 'feature', 'main');
    expect(probeWorkAtRisk).not.toHaveBeenCalled();
    // Nothing on disk can be lost, and nothing is unmerged: no acknowledgement.
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.queryByText(/uncommitted changes are unknown/)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Delete Task, Prune Worktree and Delete Branch' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(removeWorktree).toHaveBeenCalledWith(
      expect.objectContaining({ repoPath: '/repo', path: '/wt/feature', branch: 'feature', force: false, deleteBranch: true }),
    );
    expect(onEnded).toHaveBeenCalledWith(7);
  });

  it('still asks about unmerged commits on the branch before deleting it', async () => {
    probeBranchAtRisk.mockResolvedValueOnce({
      risk: { files: [], ahead: 2, aheadBase: 'main', head: 'a'.repeat(40) },
      filesError: null,
      aheadError: null,
      gone: true,
    });
    const onEnded = vi.fn(async () => {});
    render(<Shell intent="delete" onEnded={onEnded} />);
    expect(await screen.findByText(GONE)).toBeTruthy();
    expect(screen.getByText('folder already gone · 2 unmerged commit(s)')).toBeTruthy();

    // Keeping the branch (the default here) loses nothing: no tick.
    expect(screen.queryByRole('checkbox')).toBeNull();
    fireEvent.click(screen.getByRole('radio', { name: /Delete the Branch/ }));
    const tick = screen.getByRole('checkbox', {
      name: 'I understand 2 commit(s) not merged into main will be permanently lost.',
    });
    const button = screen.getByRole('button', { name: 'Delete Task and Discard Work' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(tick);
    fireEvent.click(button);
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(removeWorktree).toHaveBeenCalledWith(expect.objectContaining({ force: true, deleteBranch: true }));
  });

  it('words the tick about the branch when its commits cannot be counted', async () => {
    probeBranchAtRisk.mockResolvedValueOnce({
      risk: { files: [], ahead: null, aheadBase: 'main', head: null },
      filesError: null,
      aheadError: 'fatal: bad revision',
      gone: true,
    });
    render(<Shell intent="delete" onEnded={async () => {}} />);
    expect(await screen.findByText(GONE)).toBeTruthy();
    fireEvent.click(screen.getByRole('radio', { name: /Prune the Worktree and Delete the Branch/ }));
    expect(
      screen.getByRole('checkbox', {
        name: 'I understand Albedo could not check whether feature has commits that exist nowhere else, and that deleting it may lose them.',
      }),
    ).toBeTruthy();
    expect(screen.queryByText(/what is in this worktree/)).toBeNull();
  });

  it('labels the options for a folder that is not there', async () => {
    render(<Shell intent="delete" onEnded={async () => {}} />);
    expect(await screen.findByText(GONE)).toBeTruthy();
    expect(screen.getByRole('radio', { name: /^Prune the Worktree, Keep the Branch/ })).toBeTruthy();
    expect(screen.getByRole('radio', { name: /^Delete the Task Only/ })).toBeTruthy();
    expect(screen.queryByText(/Leave the Worktree on Disk/)).toBeNull();
    expect(screen.queryByText(/^Remove the Worktree/)).toBeNull();
    // Keep the branch: the button names the same verb.
    fireEvent.click(screen.getByRole('radio', { name: /^Prune the Worktree, Keep the Branch/ }));
    expect(screen.getByRole('button', { name: 'Delete Task and Prune Worktree' })).toBeTruthy();
  });

  it('serves Archive the same way', async () => {
    const onEnded = vi.fn(async () => {});
    render(<Shell intent="archive" onEnded={onEnded} />);
    expect(await screen.findByText(GONE)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Archive and Prune Worktree' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(removeWorktree).toHaveBeenCalledWith(expect.objectContaining({ force: false, deleteBranch: false }));
    expect(onEnded).toHaveBeenCalledWith(7);
  });

  it('probes the folder as before when it is not gone', async () => {
    worktreeAlreadyGone.mockResolvedValueOnce(false);
    probeWorkAtRisk.mockResolvedValueOnce({
      risk: { files: [], ahead: 0, aheadBase: 'main', head: 'a'.repeat(40) },
      filesError: null,
      aheadError: null,
    });
    render(<Shell intent="delete" onEnded={async () => {}} />);
    expect(await screen.findByText('clean · nothing unmerged')).toBeTruthy();
    expect(probeBranchAtRisk).not.toHaveBeenCalled();
    expect(screen.queryByText(GONE)).toBeNull();
  });
});
