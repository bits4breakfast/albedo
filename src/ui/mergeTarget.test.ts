import { describe, expect, it } from 'vitest';
import type { PrStatus } from '../gh/prStatus';
import { baseIsPickable, branchTooltip, measuredBase, mergeTarget } from './mergeTarget';

const work = { kind: 'work' as const, branch: 'fix-login', baseBranch: 'main' };
const pr = (baseRefName: string) => ({ number: 12, baseRefName }) as PrStatus;

describe('mergeTarget: two sources, the PR and the task (#487)', () => {
  it("is the task's own base while there is no PR", () => {
    expect(mergeTarget(work, null)).toEqual({ base: 'main', from: 'task' });
    // A base the user picked is just the stored base: nothing guesses past it.
    expect(mergeTarget({ ...work, baseBranch: 'add-export' }, null)).toEqual({ base: 'add-export', from: 'task' });
  });

  it("is the PR's base once there is one, whatever the task's base", () => {
    expect(mergeTarget(work, pr('add-export'))).toEqual({ base: 'add-export', from: 'pr' });
    expect(mergeTarget({ ...work, baseBranch: 'add-export' }, pr('main'))).toEqual({ base: 'main', from: 'pr' });
  });

  it("falls back to the task's base when gh did not name one", () => {
    expect(mergeTarget(work, pr(''))).toEqual({ base: 'main', from: 'task' });
  });

  it('is nothing for a chat, or a task with no branch or base', () => {
    expect(mergeTarget({ kind: 'chat', branch: '', baseBranch: '' }, null)).toBeNull();
    expect(mergeTarget({ ...work, baseBranch: '' }, null)).toBeNull();
  });
});

describe('measuredBase (#237)', () => {
  const cut = { kind: 'work' as const, branch: 'feature-b', baseBranch: 'feature-a' };

  it("is the PR's base once there is one: a PR retargeted to main is measured against main", () => {
    expect(measuredBase(cut, pr('main'))).toBe('main');
  });

  it("is the task's base with no PR: a branch stacked on another task's is measured against it", () => {
    expect(measuredBase(cut, null)).toBe('feature-a');
  });

  it('is the stored base, empty or not, for no branch: a chat, the main checkout', () => {
    expect(measuredBase({ kind: 'chat', branch: '', baseBranch: '' }, null)).toBe('');
    expect(measuredBase({ kind: 'work', branch: '', baseBranch: '' }, pr('main'))).toBe('');
  });

  it('agrees with the header whenever the header names a base', () => {
    for (const p of [pr('main'), pr(''), null]) {
      expect(measuredBase(cut, p)).toBe(mergeTarget(cut, p)!.base);
    }
  });
});

describe('branchTooltip', () => {
  it('says where the base came from, and what a click does', () => {
    expect(branchTooltip('fix-login', { base: 'main', from: 'task' }, null)).toBe(
      'Branch fix-login, merging into main. Click to change the base',
    );
    expect(branchTooltip('fix-login', { base: 'add-export', from: 'pr' }, 12)).toBe(
      'Branch fix-login, merging into add-export, the base of PR #12',
    );
    expect(branchTooltip('fix-login', null, null)).toBe('Branch fix-login');
  });

  it('offers no change on a review task, whose base is the reviewed PR’s', () => {
    expect(branchTooltip('review/9', { base: 'main', from: 'task' }, null, 'review')).toBe(
      'Branch review/9, measured against main, the base of the pull request under review',
    );
  });
});

describe('baseIsPickable (#487)', () => {
  const live = { kind: 'work' as const, branch: 'fix-login', baseBranch: 'main', status: 'idle' as const, reviewUrl: null };

  it('is a live work task on a branch other than its base', () => {
    expect(baseIsPickable(live)).toBe(true);
  });

  it('is not a chat, a review task, an archived task, one with no branch, or one on its base itself', () => {
    expect(baseIsPickable({ ...live, kind: 'chat', branch: '' })).toBe(false);
    expect(baseIsPickable({ ...live, reviewUrl: 'https://github.com/acme/app/pull/9' })).toBe(false);
    expect(baseIsPickable({ ...live, status: 'archived' })).toBe(false);
    expect(baseIsPickable({ ...live, branch: '' })).toBe(false);
    expect(baseIsPickable({ ...live, branch: 'main' })).toBe(false);
  });

  it('says nothing about a click where the base is fixed', () => {
    expect(branchTooltip('main', { base: 'main', from: 'task' }, null, 'fixed')).toBe('Branch main, merging into main');
  });
});
