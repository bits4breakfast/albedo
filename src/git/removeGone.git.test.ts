/**
 * Removing a worktree whose folder was deleted outside Albedo, against a real
 * git repository (#485). Git refuses `worktree remove` once it has forgotten
 * the path ("is not a working tree", exit 128); removal must count as done
 * then, prune, and still apply the branch rules.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, statSync, symlinkSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  GitError,
  removeWorktree,
  setGitRunner,
  setPathPresenceProbe,
  worktreeAlreadyGone,
  type GitRunner,
  type PathPresenceProbe,
} from './worktree';

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
};

let root = '';
let restoreRunner: GitRunner | null = null;
let restoreProbe: PathPresenceProbe | null = null;

function sh(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: ENV });
}

function useRealGit(): void {
  restoreRunner = setGitRunner(async (args, cwd) => {
    try {
      const stdout = execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: ENV });
      return { code: 0, stdout, stderr: '' };
    } catch (err) {
      const e = err as { status?: number; stdout?: string; stderr?: string };
      return { code: e.status ?? 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
    }
  });
  // Like the app's probe: absent only when the OS says not found.
  restoreProbe = setPathPresenceProbe(async (p) => {
    try {
      return statSync(p).isDirectory() ? 'directory' : 'other';
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return 'absent';
      throw e;
    }
  });
}

afterEach(() => {
  if (restoreRunner) setGitRunner(restoreRunner);
  if (restoreProbe) setPathPresenceProbe(restoreProbe);
  restoreRunner = null;
  restoreProbe = null;
  if (root) rmSync(root, { recursive: true, force: true });
  root = '';
});

/** `<root>/repo` on main, and `<root>/wt` on `feature` with one commit main lacks. */
function makeRepo(): { repo: string; wt: string } {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'remove-gone-')));
  const repo = join(root, 'repo');
  const wt = join(root, 'wt');
  mkdirSync(repo);
  sh(repo, 'init', '-q', '-b', 'main');
  sh(repo, 'commit', '-q', '--allow-empty', '-m', 'init');
  sh(repo, 'worktree', 'add', '-q', '-b', 'feature', wt);
  sh(wt, 'commit', '-q', '--allow-empty', '-m', 'work');
  return { repo, wt };
}

const branches = (repo: string) => sh(repo, 'branch', '--format=%(refname:short)').trim().split('\n');

describe('removeWorktree with the folder already gone (real git)', () => {
  it('ends cleanly when git has already forgotten the worktree', async () => {
    const { repo, wt } = makeRepo();
    rmSync(wt, { recursive: true, force: true });
    sh(repo, 'worktree', 'prune');
    // What the owner saw: git itself refuses.
    expect(() => sh(repo, 'worktree', 'remove', '--', wt)).toThrow(/is not a working tree/);

    useRealGit();
    expect(await worktreeAlreadyGone(repo, wt)).toBe(true);
    await removeWorktree({ repoPath: repo, path: wt, branch: 'feature', force: false, deleteBranch: false });
    expect(branches(repo)).toEqual(['feature', 'main']);
  });

  it('prunes a prunable listing, and -d still refuses an unmerged branch', async () => {
    const { repo, wt } = makeRepo();
    rmSync(wt, { recursive: true, force: true });
    expect(sh(repo, 'worktree', 'list', '--porcelain')).toContain('prunable');

    useRealGit();
    const err = await removeWorktree({ repoPath: repo, path: wt, branch: 'feature', force: false, deleteBranch: true }).catch(
      (e: unknown) => e,
    );
    expect((err as GitError).kind).toBe('branch-not-merged');
    expect(sh(repo, 'worktree', 'list', '--porcelain')).not.toContain(wt);
    expect(branches(repo)).toEqual(['feature', 'main']);
  });

  it('deletes the branch with -D once its commits were acknowledged', async () => {
    const { repo, wt } = makeRepo();
    rmSync(wt, { recursive: true, force: true });

    useRealGit();
    const head = sh(repo, 'rev-parse', 'refs/heads/feature').trim();
    await removeWorktree({
      repoPath: repo,
      path: wt,
      branch: 'feature',
      force: true,
      deleteBranch: true,
      acknowledged: { risk: { files: [], ahead: 1, aheadBase: 'main', head }, baseBranch: 'main' },
    });
    expect(branches(repo)).toEqual(['main']);
  });

  it('is not gone when its parent folder is missing too (an unplugged volume)', async () => {
    const { repo } = makeRepo();
    const vol = join(root, 'vol');
    mkdirSync(vol);
    const wt = join(vol, 'wt');
    sh(repo, 'worktree', 'add', '-q', '-b', 'on-volume', wt);
    // Like a /Volumes mount point disappearing: the parent goes with it.
    rmSync(vol, { recursive: true, force: true });
    expect(sh(repo, 'worktree', 'list', '--porcelain')).toContain('prunable');

    useRealGit();
    expect(await worktreeAlreadyGone(repo, wt)).toBe(false);
  });

  it('is not gone behind a dangling symlink', async () => {
    const { repo } = makeRepo();
    const target = join(root, 'target');
    mkdirSync(target);
    const link = join(root, 'link');
    symlinkSync(target, link);
    const wt = join(link, 'wt');
    sh(repo, 'worktree', 'add', '-q', '-b', 'linked', wt);
    rmSync(target, { recursive: true, force: true });

    useRealGit();
    expect(await worktreeAlreadyGone(repo, wt)).toBe(false);
  });

  it('is not gone while the folder is there', async () => {
    const { repo, wt } = makeRepo();
    useRealGit();
    expect(await worktreeAlreadyGone(repo, wt)).toBe(false);
  });
});
