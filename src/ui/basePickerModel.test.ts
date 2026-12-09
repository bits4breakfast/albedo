import { describe, expect, it } from 'vitest';
import type { BranchList } from '../git/worktree';
import type { Task } from '../types';
import { baseRows, baseValueOf, branchChoices, branchNamesOf, previewText, siblingBranches } from './basePickerModel';

const own = { id: 1, repoPath: '/r', branch: 'fix-login' };
const other = (over: Partial<Task>) =>
  ({ id: 9, kind: 'work', status: 'idle', title: 'T', repoPath: '/r', branch: 'b', ...over }) as Task;

const list: BranchList = {
  current: 'main',
  all: [],
  locals: ['main', 'fix-login', 'add-export', 'release'],
  recentLocals: ['fix-login', 'release', 'add-export', 'main'],
  remoteRefs: ['origin/main', 'origin/fix-login', 'origin/hotfix', 'upstream/vendor'],
  remotes: ['origin', 'upstream'],
};

describe('siblingBranches (#487)', () => {
  it("lists other live tasks' branches in the same repository, each once, in the given order", () => {
    const tasks = [
      other({ id: 1, branch: 'fix-login', title: 'Itself' }),
      other({ id: 2, branch: 'add-export', title: 'Add export' }),
      other({ id: 3, branch: 'add-export', title: 'A second task on it' }),
      other({ id: 4, branch: 'old', status: 'archived' }),
      other({ id: 5, branch: '', kind: 'chat' }),
      other({ id: 6, branch: 'other-repo', repoPath: '/elsewhere' }),
      other({ id: 7, branch: 'fix-login', title: 'Another on its own branch' }),
      other({ id: 8, branch: 'docs', title: 'Docs', repoPath: '/r/' }),
    ];
    expect(siblingBranches(own, tasks)).toEqual([
      { branch: 'add-export', title: 'Add export' },
      { branch: 'docs', title: 'Docs' },
    ]);
  });
});

describe('siblingBranches: only branches that exist', () => {
  it('leaves out a task whose branch is neither local nor on a remote', () => {
    const tasks = [
      other({ id: 2, branch: 'add-export', title: 'Local' }),
      other({ id: 3, branch: 'hotfix', title: 'Remote only' }),
      other({ id: 4, branch: 'deleted-work', title: 'Gone' }),
    ];
    expect(siblingBranches(own, tasks, branchNamesOf(list)).map((s) => s.branch)).toEqual(['add-export', 'hotfix']);
  });
});

describe('branchChoices', () => {
  it("lists local branches, then remote ones with no local copy, without its own or a sibling's", () => {
    expect(branchChoices(list, 'fix-login', [{ branch: 'add-export', title: 'Add export' }])).toEqual([
      'main',
      'release',
      'origin/hotfix',
      'upstream/vendor',
    ]);
  });

  it('stores a remote ref as its branch name', () => {
    expect(baseValueOf('origin/hotfix', list)).toBe('hotfix');
    expect(baseValueOf('release', list)).toBe('release');
    // Only origin is looked up by name (baseOrUpstream): another remote's ref stays whole.
    expect(baseValueOf('upstream/vendor', list)).toBe('upstream/vendor');
  });
});

describe('baseRows', () => {
  const siblings = [{ branch: 'add-export', title: 'Add export' }];
  const branches = branchChoices(list, 'fix-login', siblings);

  it("puts other tasks' branches first", () => {
    expect(baseRows(siblings, branches, list, '').map((r) => `${r.group}:${r.label}=${r.value}`)).toEqual([
      'tasks:add-export=add-export',
      'branches:main=main',
      'branches:release=release',
      'branches:origin/hotfix=hotfix',
      'branches:upstream/vendor=upstream/vendor',
    ]);
  });

  it('finds a task by its title as well as its branch', () => {
    expect(baseRows(siblings, branches, list, 'add exp').map((r) => r.label)).toEqual(['add-export']);
    expect(baseRows(siblings, branches, list, 'hotf').map((r) => r.label)).toEqual(['origin/hotfix']);
  });
});

describe('previewText', () => {
  const main = { commits: 2, files: 9 };
  const parent = { commits: 1, files: 2 };

  it('shows nothing while either side is measured', () => {
    expect(previewText('parent', undefined, 'main', main)).toBeNull();
    expect(previewText('parent', parent, 'main', undefined)).toBeNull();
    expect(previewText(null, undefined, 'main', undefined)).toBeNull();
  });

  it('compares the candidate with the current base', () => {
    expect(previewText('parent', parent, 'main', main)).toBe(
      'Your work becomes 1 commit, 2 files against parent, from 2 commits, 9 files.',
    );
    expect(previewText('parent', main, 'main', main)).toBe('Your work becomes 2 commits, 9 files against parent, the same as now.');
    expect(previewText('parent', parent, 'main', null)).toBe('Your work becomes 1 commit, 2 files against parent.');
  });

  it('names the current base when that is what is highlighted', () => {
    expect(previewText('main', undefined, 'main', main)).toBe('Your work is 2 commits, 9 files against main.');
    expect(previewText(null, undefined, 'main', main)).toBe('Your work is 2 commits, 9 files against main.');
  });

  it('says when it could not be measured', () => {
    expect(previewText('parent', null, 'main', main)).toBe('Couldn’t measure your work against parent.');
    expect(previewText(null, undefined, 'main', null)).toBe('Couldn’t measure your work against main.');
  });
});
