/**
 * The base picker's git questions (#487) against a real repository: the work
 * measured against a candidate base, and "contains its tip".
 *
 * The repository is the owner's case: `parent` is another task's branch cut
 * from `main`, and `child` was built on top of it. Measured against `main`,
 * `child` holds both branches' commits -- two PRs' worth; against `parent`,
 * only its own.
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setGitRunner, type GitRunner } from './worktree';
import { measureWork, tipInHistory } from './basePreview';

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
let restore: GitRunner | null = null;

function sh(...args: string[]): string {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: ENV });
}
function commit(file: string, text: string): void {
  writeFileSync(join(root, file), text);
  sh('add', file);
  sh('commit', '-q', '-m', `change ${file}`);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'base-preview-'));
  restore = setGitRunner(async (args, cwd) => {
    try {
      const stdout = execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: ENV });
      return { code: 0, stdout, stderr: '' };
    } catch (err) {
      const e = err as { status?: number; stdout?: string; stderr?: string };
      return { code: e.status ?? 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
    }
  });
  sh('init', '-q', '-b', 'main');
  commit('base.txt', 'base\n');
  sh('branch', 'merged-long-ago');
  sh('checkout', '-q', '-b', 'parent');
  commit('p1.txt', 'one\n');
  commit('p2.txt', 'two\n');
  sh('checkout', '-q', '-b', 'child');
  commit('c1.txt', 'child\n');
  sh('checkout', '-q', 'main');
  sh('branch', 'sibling');
  sh('checkout', '-q', 'sibling');
  commit('s.txt', 'elsewhere\n');
  sh('checkout', '-q', 'child');
});

afterEach(() => {
  if (restore) setGitRunner(restore);
  restore = null;
  rmSync(root, { recursive: true, force: true });
});

const child = () => ({ repoPath: root, worktreePath: root, branch: 'child' });

describe('measureWork', () => {
  it("counts a stacked branch's own work against its parent, and both PRs' against main", async () => {
    expect(await measureWork(child(), 'main')).toEqual({ commits: 3, files: 3 });
    expect(await measureWork(child(), 'parent')).toEqual({ commits: 1, files: 1 });
  });

  it('counts uncommitted changes among the files, as the Files pane does', async () => {
    writeFileSync(join(root, 'c1.txt'), 'child, edited\n');
    writeFileSync(join(root, 'base.txt'), 'base, edited\n');
    expect(await measureWork(child(), 'parent')).toEqual({ commits: 1, files: 2 });
  });

  it('is null for a base git cannot find', async () => {
    expect(await measureWork(child(), 'no-such-branch')).toBeNull();
  });
});

describe('tipInHistory', () => {
  it('is true for a branch the task was built on, past its current base', async () => {
    expect(await tipInHistory(root, 'parent', 'main')).toBe(true);
  });

  it('is false for a branch beside it, one the base already holds, or one that is gone', async () => {
    expect(await tipInHistory(root, 'sibling', 'main')).toBe(false);
    expect(await tipInHistory(root, 'merged-long-ago', 'main')).toBe(false);
    expect(await tipInHistory(root, 'no-such-branch', 'main')).toBe(false);
  });

  it('never passes an option-like name to git', async () => {
    expect(await tipInHistory(root, '--all', 'main')).toBe(false);
  });
});
