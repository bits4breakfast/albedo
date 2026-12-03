// @vitest-environment jsdom
/**
 * A pinned task whose PR merges leaves Pinned (#474): once, the first time
 * the merge is seen -- live or after a restart -- so a merged task pinned
 * again stays pinned. A PR closed without merging changes nothing.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { prOf } from '../triggers/fixtures';
import type { PrStatus } from '../gh/prStatus';
import { refreshPrStatus, setPrFetcherForTests } from '../gh/prStore';
import { MAX_RECORDS, mergeUnpinStep, mergesSeenOf, unpinMerged, type MergeUnpinTask } from './unpinOnMerge';

type PrTask = Parameters<typeof refreshPrStatus>[0];

let data: Map<string, string>;
beforeEach(() => {
  data = new Map();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, v),
      removeItem: (k: string) => void data.delete(k),
    },
  });
});
afterEach(() => setPrFetcherForTests(async () => null));

describe('mergeUnpinStep', () => {
  it('writes down a merge first seen, and unpins only a pinned task', () => {
    expect(mergeUnpinStep([], prOf({ state: 'merged' }), true)).toEqual({ record: 412, unpin: true });
    expect(mergeUnpinStep([], prOf({ state: 'merged' }), false)).toEqual({ record: 412, unpin: false });
  });

  it('does nothing for a merge already seen', () => {
    expect(mergeUnpinStep([412], prOf({ state: 'merged' }), true)).toBeNull();
  });

  it('a later PR of the same task merging is a new merge', () => {
    expect(mergeUnpinStep([412], prOf({ state: 'merged', number: 500 }), true)).toEqual({ record: 500, unpin: true });
  });

  it('does nothing for an open, draft or closed-unmerged PR, no PR, or no answer yet', () => {
    for (const state of ['open', 'draft', 'closed'] as const) expect(mergeUnpinStep([], prOf({ state }), true)).toBeNull();
    expect(mergeUnpinStep([], null, true)).toBeNull();
    expect(mergeUnpinStep([], undefined, true)).toBeNull();
  });
});

describe('unpinMerged, against the PR store', () => {
  const task = (over: Partial<MergeUnpinTask> = {}): MergeUnpinTask & PrTask => ({
    id: 7, status: 'idle', reviewUrl: null, pinnedPosition: 1, branch: 'b', baseBranch: 'main', repoPath: '/r', worktreePath: '/wt', ...over,
  });

  async function answer(t: ReturnType<typeof task>, pr: PrStatus | null): Promise<void> {
    setPrFetcherForTests(async () => pr);
    await refreshPrStatus(t, { force: true });
  }

  /** Run one check, applying the unpins to `t` as the app's setPinned would. */
  function check(t: ReturnType<typeof task>): number[] {
    return unpinMerged([t], (id) => {
      if (id === t.id) t.pinnedPosition = null;
    });
  }

  it('unpins on the transition to merged, once', async () => {
    const t = task();
    await answer(t, prOf({ state: 'open' }));
    expect(check(t)).toEqual([]);
    expect(t.pinnedPosition).toBe(1);
    await answer(t, prOf({ state: 'merged' }));
    expect(check(t)).toEqual([7]);
    expect(t.pinnedPosition).toBeNull();
    expect(mergesSeenOf(7)).toEqual([412]);
  });

  it('a merged task pinned again stays pinned: on later answers, and after a restart', async () => {
    const t = task();
    await answer(t, prOf({ state: 'merged' }));
    expect(check(t)).toEqual([7]);
    t.pinnedPosition = 3; // pinned again by hand
    expect(check(t)).toEqual([]);
    await answer(t, prOf({ state: 'merged' }));
    expect(check(t)).toEqual([]);
    // A restart: the PR store starts empty, the record survives in storage.
    setPrFetcherForTests(async () => null);
    await answer(t, prOf({ state: 'merged' }));
    expect(check(t)).toEqual([]);
    expect(t.pinnedPosition).toBe(3);
  });

  it('a merge that happened while Albedo was closed unpins on the first answer', async () => {
    const t = task();
    // Never seen open in this run: the first answer is already merged.
    await answer(t, prOf({ state: 'merged' }));
    expect(check(t)).toEqual([7]);
    expect(t.pinnedPosition).toBeNull();
  });

  it('a merged task pinned only later -- seen merged while unpinned -- stays pinned', async () => {
    const t = task({ pinnedPosition: null });
    await answer(t, prOf({ state: 'merged' }));
    expect(check(t)).toEqual([]);
    expect(mergesSeenOf(7)).toEqual([412]);
    t.pinnedPosition = 1;
    expect(check(t)).toEqual([]);
    expect(t.pinnedPosition).toBe(1);
  });

  it('a PR closed without merging does not unpin, and writes nothing down', async () => {
    const t = task();
    await answer(t, prOf({ state: 'open' }));
    check(t);
    await answer(t, prOf({ state: 'closed' }));
    expect(check(t)).toEqual([]);
    expect(t.pinnedPosition).toBe(1);
    expect(mergesSeenOf(7)).toEqual([]);
  });

  it('skips archived and review tasks', async () => {
    const archived = task({ status: 'archived' });
    await answer(archived, prOf({ state: 'merged' }));
    expect(check(archived)).toEqual([]);
    const review = task({ reviewUrl: 'https://github.com/example/shop/pull/9' });
    await answer(review, prOf({ state: 'merged' }));
    expect(check(review)).toEqual([]);
    expect(mergesSeenOf(7)).toEqual([]);
  });

  it('keeps the newest records only', () => {
    // Bounded: the oldest go first.
    const all: Record<string, { prs: number[]; at: number }> = {};
    for (let i = 0; i < MAX_RECORDS + 5; i++) all[String(i)] = { prs: [1], at: i };
    data.set('albedo.pins.mergesSeen', JSON.stringify(all));
    const t = task({ id: 9999, pinnedPosition: null });
    return answer(t, prOf({ state: 'merged' })).then(() => {
      check(t);
      expect(mergesSeenOf(9999)).toEqual([412]);
      expect(mergesSeenOf(0)).toEqual([]);
      expect(mergesSeenOf(MAX_RECORDS + 4)).toEqual([1]);
    });
  });
});
