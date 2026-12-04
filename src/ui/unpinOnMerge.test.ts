// @vitest-environment jsdom
/**
 * A pinned task whose PR merges leaves Pinned (#474): only on a merge Albedo
 * watched happen -- the same PR seen open, then merged, on the same task and
 * branch, the open sighting kept across a restart. A merged PR never seen
 * open keeps the pin; a merge unpins once, so a pin again sticks.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { prOf } from '../triggers/fixtures';
import type { PrStatus } from '../gh/prStatus';
import { refreshPrStatus, setPrFetcherForTests } from '../gh/prStore';
import {
  MAX_RECORDS,
  forgetMergeUnpin,
  mergeRecordOf,
  mergeUnpinStep,
  resetMergeUnpinForTests,
  unpinMerged,
  type MergeUnpinTask,
} from './unpinOnMerge';

type PrTask = Parameters<typeof refreshPrStatus>[0];

let data: Map<string, string>;
let failWrites: boolean;
beforeEach(() => {
  data = new Map();
  failWrites = false;
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => {
        if (failWrites) throw new Error('QuotaExceededError');
        data.set(k, v);
      },
      removeItem: (k: string) => void data.delete(k),
    },
  });
  resetMergeUnpinForTests();
});
afterEach(() => setPrFetcherForTests(async () => null));

/** A restart: the PR store and the in-memory records start empty; storage stays. */
function restart(): void {
  setPrFetcherForTests(async () => null);
  resetMergeUnpinForTests();
}

describe('mergeUnpinStep', () => {
  const on = { branch: 'b', pinned: true };

  it('notes a PR seen open, once', () => {
    expect(mergeUnpinStep(null, prOf({ state: 'open' }), on, 5)).toEqual({ record: { handled: [], open: { pr: 412, branch: 'b' }, at: 5 }, unpin: false });
    expect(mergeUnpinStep({ handled: [], open: { pr: 412, branch: 'b' }, at: 5 }, prOf({ state: 'draft' }), on, 6)).toEqual({ record: null, unpin: false });
  });

  it('unpins a pinned task on a merge of the PR seen open on its branch', () => {
    const rec = { handled: [], open: { pr: 412, branch: 'b' }, at: 5 };
    expect(mergeUnpinStep(rec, prOf({ state: 'merged' }), on, 6)).toEqual({ record: { handled: [412], at: 6 }, unpin: true });
    expect(mergeUnpinStep(rec, prOf({ state: 'merged' }), { ...on, pinned: false }, 6).unpin).toBe(false);
  });

  it('never unpins a merge not seen open: no record, another PR, another branch', () => {
    expect(mergeUnpinStep(null, prOf({ state: 'merged' }), on, 6)).toEqual({ record: { handled: [412], at: 6 }, unpin: false });
    expect(mergeUnpinStep({ handled: [], open: { pr: 9, branch: 'b' }, at: 5 }, prOf({ state: 'merged' }), on, 6).unpin).toBe(false);
    expect(mergeUnpinStep({ handled: [], open: { pr: 412, branch: 'other' }, at: 5 }, prOf({ state: 'merged' }), on, 6).unpin).toBe(false);
  });

  it('does nothing for a merge already handled', () => {
    expect(mergeUnpinStep({ handled: [412], at: 5 }, prOf({ state: 'merged' }), on, 6)).toEqual({ record: null, unpin: false });
  });

  it('a PR closed without merging only stops being open', () => {
    const rec = { handled: [], open: { pr: 412, branch: 'b' }, at: 5 };
    expect(mergeUnpinStep(rec, prOf({ state: 'closed' }), on, 6)).toEqual({ record: { handled: [], at: 6 }, unpin: false });
    expect(mergeUnpinStep(null, prOf({ state: 'closed' }), on, 6)).toEqual({ record: null, unpin: false });
    expect(mergeUnpinStep(rec, null, on, 6)).toEqual({ record: null, unpin: false });
    expect(mergeUnpinStep(rec, undefined, on, 6)).toEqual({ record: null, unpin: false });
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

  it('open then merged unpins, once', async () => {
    const t = task();
    await answer(t, prOf({ state: 'open' }));
    expect(check(t)).toEqual([]);
    expect(t.pinnedPosition).toBe(1);
    await answer(t, prOf({ state: 'merged' }));
    expect(check(t)).toEqual([7]);
    expect(t.pinnedPosition).toBeNull();
    expect(check(t)).toEqual([]);
  });

  it('a merged task pinned again stays pinned: on later answers, and after a restart', async () => {
    const t = task();
    await answer(t, prOf({ state: 'open' }));
    check(t);
    await answer(t, prOf({ state: 'merged' }));
    expect(check(t)).toEqual([7]);
    t.pinnedPosition = 3; // pinned again by hand
    await answer(t, prOf({ state: 'merged' }));
    expect(check(t)).toEqual([]);
    restart();
    await answer(t, prOf({ state: 'merged' }));
    expect(check(t)).toEqual([]);
    expect(t.pinnedPosition).toBe(3);
  });

  it('seen open, then merged while Albedo was closed: unpins on the first answer of the next run', async () => {
    const t = task();
    await answer(t, prOf({ state: 'open' }));
    check(t);
    restart();
    await answer(t, prOf({ state: 'merged' }));
    expect(check(t)).toEqual([7]);
    expect(t.pinnedPosition).toBeNull();
  });

  it('a branch switch onto a branch whose PR merged long ago does not unpin', async () => {
    const t = task();
    await answer(t, prOf({ state: 'open' }));
    check(t);
    // branchSync moves the task to an old branch: its PR is another, merged weeks ago.
    t.branch = 'old';
    await answer(t, prOf({ state: 'merged', number: 300 }));
    expect(check(t)).toEqual([]);
    expect(t.pinnedPosition).toBe(1);
  });

  it('the same PR number seen open on another branch does not count', async () => {
    const t = task({ branch: 'other' });
    await answer(t, prOf({ state: 'open' }));
    check(t);
    t.branch = 'b';
    await answer(t, prOf({ state: 'merged' }));
    expect(check(t)).toEqual([]);
    expect(t.pinnedPosition).toBe(1);
  });

  it('a new task on a branch whose PR is already merged does not unpin', async () => {
    const t = task({ id: 8 });
    await answer(t, prOf({ state: 'merged' }));
    expect(check(t)).toEqual([]);
    expect(t.pinnedPosition).toBe(1);
    // ...and is handled: it stays that way.
    expect(mergeRecordOf(8)?.handled).toEqual([412]);
  });

  it('an evicted record never unpins', async () => {
    const t = task();
    await answer(t, prOf({ state: 'open' }));
    check(t);
    // MAX_RECORDS newer records push task 7's out on the next write.
    const all: Record<string, unknown> = JSON.parse(data.get('albedo.pins.mergesSeen') ?? '{}');
    for (let i = 0; i < MAX_RECORDS; i++) all[String(1000 + i)] = { handled: [], at: Date.now() + 1000 + i };
    data.set('albedo.pins.mergesSeen', JSON.stringify(all));
    restart();
    const other = task({ id: 2000, pinnedPosition: null });
    await answer(other, prOf({ state: 'open', number: 1 }));
    unpinMerged([other], () => {});
    expect(mergeRecordOf(7)).toBeNull();
    await answer(t, prOf({ state: 'merged' }));
    expect(check(t)).toEqual([]);
    expect(t.pinnedPosition).toBe(1);
  });

  it('a PR closed without merging does nothing', async () => {
    const t = task();
    await answer(t, prOf({ state: 'open' }));
    check(t);
    await answer(t, prOf({ state: 'closed' }));
    expect(check(t)).toEqual([]);
    expect(t.pinnedPosition).toBe(1);
  });

  it('with storage refusing writes, a merge still unpins only once in the run', async () => {
    const t = task();
    failWrites = true;
    await answer(t, prOf({ state: 'open' }));
    check(t);
    await answer(t, prOf({ state: 'merged' }));
    expect(check(t)).toEqual([7]);
    t.pinnedPosition = 2;
    await answer(t, prOf({ state: 'merged' }));
    expect(check(t)).toEqual([]);
    expect(t.pinnedPosition).toBe(2);
  });

  it('archive and delete forget the record: a reused id starts with nothing seen open', async () => {
    const t = task();
    await answer(t, prOf({ state: 'open' }));
    check(t);
    forgetMergeUnpin(7);
    expect(mergeRecordOf(7)).toBeNull();
    await answer(t, prOf({ state: 'merged' }));
    expect(check(t)).toEqual([]);
  });

  it('skips archived and review tasks', async () => {
    const archived = task({ status: 'archived' });
    await answer(archived, prOf({ state: 'open' }));
    expect(check(archived)).toEqual([]);
    const review = task({ reviewUrl: 'https://github.com/example/shop/pull/9' });
    await answer(review, prOf({ state: 'open' }));
    check(review);
    expect(mergeRecordOf(7)).toBeNull();
  });
});
