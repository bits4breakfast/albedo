/**
 * Pinned's order (#469): a new pin at the end, a move that writes one row,
 * and the renumbering when two neighbours are too close to split.
 */

import { describe, expect, it } from 'vitest';
import type { Task } from '../types';
import { canPin, isPinned, movePin, nextPinPosition, pinSequence, placePin, type Pinnable, type PinWrites } from './pinned';

const seq = (...positions: [number, number][]): Pinnable[] => positions.map(([id, p]) => ({ id, pinnedPosition: p }));

/** The sequence after `writes`, in order: what the list would show. */
function after(s: Pinnable[], writes: PinWrites | null): number[] {
  const at = new Map(s.map((t) => [t.id, t.pinnedPosition as number]));
  for (const w of writes ?? []) at.set(w.id, w.position);
  return [...at.entries()].sort((a, b) => a[1] - b[1] || a[0] - b[0]).map(([id]) => id);
}

describe('isPinned and canPin', () => {
  it('is a number, not merely not null', () => {
    expect(isPinned({ pinnedPosition: 0 })).toBe(true);
    expect(isPinned({ pinnedPosition: -2 })).toBe(true);
    expect(isPinned({ pinnedPosition: null })).toBe(false);
    expect(isPinned({} as Pick<Task, 'pinnedPosition'>)).toBe(false);
  });

  it('offers a pin on a live Building task, a chat too, and never on Done, archived or a review task', () => {
    expect(canPin({ status: 'idle', reviewUrl: null })).toBe(true);
    expect(canPin({ status: 'running', reviewUrl: null })).toBe(true);
    expect(canPin({ status: 'blocked', reviewUrl: null })).toBe(true);
    expect(canPin({ status: 'done', reviewUrl: null })).toBe(false);
    expect(canPin({ status: 'archived', reviewUrl: null })).toBe(false);
    expect(canPin({ status: 'idle', reviewUrl: 'https://github.com/o/r/pull/1' })).toBe(false);
  });
});

describe('nextPinPosition', () => {
  it('goes after every other pin', () => {
    expect(nextPinPosition([])).toBe(1);
    expect(nextPinPosition([{ pinnedPosition: null }])).toBe(1);
    expect(nextPinPosition([{ pinnedPosition: 2 }, { pinnedPosition: 7.25 }, { pinnedPosition: null }])).toBe(8);
    // Positions moved below zero still sort before a new one.
    expect(nextPinPosition([{ pinnedPosition: -3 }])).toBe(1);
  });
});

describe('pinSequence', () => {
  const t = (id: number, over: Partial<Task>) =>
    ({ id, pinnedPosition: null, projectId: 1, status: 'idle', reviewUrl: null, ...over }) as Pick<
      Task,
      'id' | 'pinnedPosition' | 'projectId' | 'status' | 'reviewUrl'
    >;

  it('is every live pinned task, any project, in order, review tasks left out', () => {
    const tasks = [
      t(1, { pinnedPosition: 2 }),
      t(2, { pinnedPosition: 1 }),
      t(3, {}),
      t(4, { pinnedPosition: 0.5, projectId: 2 }),
      t(5, { pinnedPosition: 3, status: 'archived' }),
      t(6, { pinnedPosition: 4, reviewUrl: 'u' }),
      t(7, { pinnedPosition: 1.5, status: 'blocked' }),
    ];
    expect(pinSequence(tasks).map((x) => x.id)).toEqual([4, 2, 7, 1]);
  });
});

describe('placePin', () => {
  const s = seq([1, 1], [2, 2], [3, 3], [4, 4]);

  it('writes one row: the midpoint of its new neighbours', () => {
    const w = placePin(s, 4, 2);
    expect(w).toEqual([{ id: 4, position: 1.5 }]);
    expect(after(s, w)).toEqual([1, 4, 2, 3]);
  });

  it('to the top: below the first; to the end: after the last', () => {
    expect(placePin(s, 3, 1)).toEqual([{ id: 3, position: 0 }]);
    expect(after(s, placePin(s, 3, 1))).toEqual([3, 1, 2, 4]);
    expect(placePin(s, 1, null)).toEqual([{ id: 1, position: 5 }]);
    expect(after(s, placePin(s, 1, null))).toEqual([2, 3, 4, 1]);
  });

  it('writes nothing where it already is, or for a task not in the group', () => {
    expect(placePin(s, 2, 3)).toBeNull();
    expect(placePin(s, 2, 2)).toBeNull();
    expect(placePin(s, 4, null)).toBeNull();
    expect(placePin(s, 9, 1)).toBeNull();
    expect(placePin(s, 1, 9)).toBeNull();
  });

  it('renumbers the group, in its new order, once two neighbours are too close to split', () => {
    const tight = seq([1, 1], [2, 1 + 1e-9], [3, 2]);
    const w = placePin(tight, 3, 2);
    expect(after(tight, w)).toEqual([1, 3, 2]);
    // Only the rows whose place changed are written: 1 and 3 keep 1 and 2.
    expect(w).toEqual([{ id: 2, position: 3 }]);
  });

  it('keeps splitting the same gap for a long time before it has to renumber', () => {
    let s2 = seq([1, 1], [2, 2], [3, 3]);
    // Drag 3 between 1 and the one below it, again and again.
    let writes = 0;
    for (let i = 0; i < 15; i++) {
      const target = after(s2, null)[1]!;
      const w = placePin(s2, after(s2, null)[2]!, target)!;
      writes += w.length;
      const at = new Map(s2.map((t) => [t.id, t.pinnedPosition]));
      for (const x of w) at.set(x.id, x.position);
      s2 = [...at.entries()].map(([id, p]) => ({ id, pinnedPosition: p })).sort((a, b) => a.pinnedPosition! - b.pinnedPosition!);
    }
    expect(writes).toBe(15);
  });
});

describe('movePin', () => {
  const s = seq([1, 1], [2, 2], [3, 3]);
  const all = [1, 2, 3];

  it('moves one place up or down, writing one row', () => {
    expect(after(s, movePin(s, 2, -1, all))).toEqual([2, 1, 3]);
    expect(movePin(s, 2, -1, all)).toHaveLength(1);
    expect(after(s, movePin(s, 2, 1, all))).toEqual([1, 3, 2]);
    expect(after(s, movePin(s, 1, 1, all))).toEqual([2, 1, 3]);
    expect(after(s, movePin(s, 3, -1, all))).toEqual([1, 3, 2]);
  });

  it('has no move past either end, or for a task not shown', () => {
    expect(movePin(s, 1, -1, all)).toBeNull();
    expect(movePin(s, 3, 1, all)).toBeNull();
    expect(movePin(seq([5, 1]), 5, 1, [5])).toBeNull();
    expect(movePin(s, 9, 1, all)).toBeNull();
    expect(movePin(s, 2, 1, [1, 3])).toBeNull();
  });

  it('steps over a pinned task shown elsewhere for now (Needs You), past the neighbour shown', () => {
    // A, H, B with H in Needs You: Pinned shows A, B.
    const abh = seq([1, 1], [9, 2], [2, 3]);
    const shown = [1, 2];
    expect(after(abh, movePin(abh, 2, -1, shown))).toEqual([2, 1, 9]);
    expect(after(abh, movePin(abh, 1, 1, shown))).toEqual([9, 2, 1]);
    // The top shown row has no Move Up, though H sits above it in the order.
    expect(movePin(seq([9, 1], [1, 2], [2, 3]), 1, -1, shown)).toBeNull();
    expect(movePin(seq([1, 1], [2, 2], [9, 3]), 2, 1, shown)).toBeNull();
  });

  it('orders tasks of different projects against each other (the Other tab)', () => {
    // Positions are one order: a list of mixed projects moves through all of it.
    const mixed = seq([1, 1], [2, 2], [3, 3]);
    expect(after(mixed, movePin(mixed, 3, -1, [1, 3]))).toEqual([3, 1, 2]);
    expect(after(mixed, placePin(mixed, 3, 2))).toEqual([1, 3, 2]);
  });
});
