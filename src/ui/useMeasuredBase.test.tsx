/**
 * @vitest-environment jsdom
 *
 * The base every pane measures against (#237, #487): the PR's base once gh
 * names one, else the task's own -- nothing detected from git, and no poll of
 * its own.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, renderHook } from '@testing-library/react';

import type { PrStatus } from '../gh/prStatus';
import type { Task } from '../types';

const prs = vi.hoisted(() => ({ current: null as PrStatus | null | undefined }));
vi.mock('../gh/prStore', () => ({
  usePrStatus: (t: unknown) => (t === null ? null : (prs.current ?? null)),
  getPrStatus: () => prs.current,
}));

import { useMeasuredBase } from './useMeasuredBase';

afterEach(() => {
  cleanup();
  prs.current = null;
});

const task = (over: Partial<Task> = {}) =>
  ({ id: 1, kind: 'work', status: 'idle', repoPath: '/r', worktreePath: '/w', branch: 'fix-login', baseBranch: 'main', ...over }) as Task;

describe('useMeasuredBase', () => {
  it("is the task's own base while there is no PR, and follows it when it changes", () => {
    const { result, rerender } = renderHook(({ t }) => useMeasuredBase(t), { initialProps: { t: task() } });
    expect(result.current).toEqual({ base: 'main', target: { base: 'main', from: 'task' }, settled: true });
    // The base picker wrote a new base; the task list hands the new row in.
    rerender({ t: task({ baseBranch: 'add-export' }) });
    expect(result.current.base).toBe('add-export');
  });

  it("is the PR's base once there is a PR", () => {
    prs.current = { number: 7, baseRefName: 'release' } as PrStatus;
    const { result } = renderHook(() => useMeasuredBase(task({ baseBranch: 'add-export' })));
    expect(result.current.base).toBe('release');
    expect(result.current.target).toEqual({ base: 'release', from: 'pr' });
  });

  it('is not settled until gh has answered', () => {
    prs.current = undefined;
    const { result } = renderHook(() => useMeasuredBase(task()));
    expect(result.current.settled).toBe(false);
  });

  it('keeps the stored base, settled, for a chat or a task with no branch', () => {
    for (const t of [task({ kind: 'chat', branch: '', baseBranch: '' }), task({ branch: '' })]) {
      const { result } = renderHook(() => useMeasuredBase(t));
      expect(result.current.settled).toBe(true);
      expect(result.current.target).toBeNull();
    }
  });
});
