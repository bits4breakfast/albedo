/**
 * The production presence probe behind {@link worktreeAlreadyGone} (#485),
 * against the fs plugin's own rejections. The plugin's `exists` answers false
 * for any stat error, so it is not used: only "not found" may mean absent.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

const stat = vi.fn();
vi.mock('@tauri-apps/plugin-fs', () => ({ stat, exists: vi.fn(async () => false) }));

const { setGitRunner, worktreeAlreadyGone } = await import('./worktree');

const ENOENT = 'failed to get metadata of path: /wt/feature with error: No such file or directory (os error 2)';
const EACCES = 'failed to get metadata of path: /wt/feature with error: Permission denied (os error 13)';
const PARENT_ENOENT = 'failed to get metadata of path: /wt with error: No such file or directory (os error 2)';
const PARENT_EACCES = 'failed to get metadata of path: /wt with error: Permission denied (os error 13)';

/** `stat` answers per path: a string rejects, an object resolves. */
function statBy(answers: Record<string, string | { isDirectory: boolean }>) {
  stat.mockImplementation(async (p: string) => {
    const a = answers[p];
    if (a === undefined) throw new Error(`unexpected stat of ${p}`);
    if (typeof a === 'string') throw a;
    return a;
  });
}

let restore: ReturnType<typeof setGitRunner> | null = null;
const listed: string[][] = [];
function gitListsNothing() {
  restore = setGitRunner(async (args) => {
    listed.push(args);
    return { code: 0, stdout: 'worktree /repo\nHEAD ' + 'a'.repeat(40) + '\nbranch refs/heads/main\n', stderr: '' };
  });
}

afterEach(() => {
  if (restore) setGitRunner(restore);
  restore = null;
  listed.length = 0;
  stat.mockReset();
});

describe('worktreeAlreadyGone through the fs plugin', () => {
  it('is gone when the folder is not found, its parent is there, and git does not list it', async () => {
    gitListsNothing();
    statBy({ '/wt/feature': ENOENT, '/wt': { isDirectory: true } });
    expect(await worktreeAlreadyGone('/repo', '/wt/feature')).toBe(true);
  });

  it('is not gone when the parent is missing too (an unplugged volume, a dangling symlink)', async () => {
    gitListsNothing();
    statBy({ '/wt/feature': ENOENT, '/wt': PARENT_ENOENT });
    expect(await worktreeAlreadyGone('/repo', '/wt/feature')).toBe(false);
    expect(listed).toEqual([]);
  });

  it('is not gone when the parent cannot be probed, or is not a directory', async () => {
    gitListsNothing();
    statBy({ '/wt/feature': ENOENT, '/wt': PARENT_EACCES });
    expect(await worktreeAlreadyGone('/repo', '/wt/feature')).toBe(false);
    statBy({ '/wt/feature': ENOENT, '/wt': { isDirectory: false } });
    expect(await worktreeAlreadyGone('/repo', '/wt/feature')).toBe(false);
    expect(listed).toEqual([]);
  });

  it('is not gone when stat fails with a permission error, and git is not asked', async () => {
    gitListsNothing();
    stat.mockRejectedValue(EACCES);
    expect(await worktreeAlreadyGone('/repo', '/wt/feature')).toBe(false);
    expect(listed).toEqual([]);
  });

  it('is not gone on a scope refusal', async () => {
    gitListsNothing();
    stat.mockRejectedValue('forbidden path: /wt/feature');
    expect(await worktreeAlreadyGone('/repo', '/wt/feature')).toBe(false);
  });

  it('is not gone when stat succeeds', async () => {
    gitListsNothing();
    stat.mockResolvedValue({ isDirectory: true });
    expect(await worktreeAlreadyGone('/repo', '/wt/feature')).toBe(false);
  });
});
