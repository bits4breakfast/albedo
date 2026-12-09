/**
 * A base picked from the remote-only branches (#487) is stored by its bare
 * name, `x`, with no local `x`. The archive and delete probes counted
 * `x..HEAD` and failed on it ("unknown"); they now measure against
 * `origin/x`, and leave a local base as it was. Against a real repository.
 */

import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { probeBranchAtRisk, probeWorkAtRisk, setGitRunner, unmergedCommits, type GitRunner } from './worktree';

const ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 't',
  GIT_AUTHOR_EMAIL: 't@example.com',
  GIT_COMMITTER_NAME: 't',
  GIT_COMMITTER_EMAIL: 't@example.com',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: '/dev/null',
};

let dir = '';
let clone = '';
let restore: GitRunner | null = null;

function sh(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: ENV });
}
function commit(cwd: string, file: string): void {
  writeFileSync(join(cwd, file), `${file}\n`);
  sh(cwd, 'add', file);
  sh(cwd, 'commit', '-q', '-m', `add ${file}`);
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'remote-only-base-'));
  restore = setGitRunner(async (args, cwd) => {
    try {
      const stdout = execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: ENV });
      return { code: 0, stdout, stderr: '' };
    } catch (err) {
      const e = err as { status?: number; stdout?: string; stderr?: string };
      return { code: e.status ?? 1, stdout: e.stdout ?? '', stderr: e.stderr ?? '' };
    }
  });
  const origin = join(dir, 'origin');
  sh(dir, 'init', '-q', '-b', 'main', origin);
  commit(origin, 'base.txt');
  sh(origin, 'checkout', '-q', '-b', 'parent');
  commit(origin, 'parent.txt');
  sh(origin, 'checkout', '-q', 'main');
  clone = join(dir, 'clone');
  sh(dir, 'clone', '-q', origin, clone);
  // Stacked on the parent, which this clone has only as origin/parent.
  sh(clone, 'checkout', '-q', '-b', 'child', 'origin/parent', '--no-track');
  commit(clone, 'child.txt');
});

afterEach(() => {
  if (restore) setGitRunner(restore);
  restore = null;
  rmSync(dir, { recursive: true, force: true });
});

describe('a base with no local branch (#487)', () => {
  it('counts unmerged commits against origin/<base>', async () => {
    expect((await unmergedCommits(clone, 'parent')).ahead).toBe(1);
  });

  it('counts against a local base as before', async () => {
    expect((await unmergedCommits(clone, 'main')).ahead).toBe(2);
  });

  it('lets the archive probe say how many commits are at risk, not "unknown"', async () => {
    const probe = await probeWorkAtRisk(clone, 'parent');
    expect(probe.aheadError).toBeNull();
    expect(probe.risk.ahead).toBe(1);
  });

  it('lets the gone-folder probe count them too', async () => {
    const probe = await probeBranchAtRisk(clone, 'child', 'parent');
    expect(probe.aheadError).toBeNull();
    expect(probe.risk.ahead).toBe(1);
    expect(probe.risk.aheadBase).toBe('origin/parent');
  });
});
