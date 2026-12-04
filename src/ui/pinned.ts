/**
 * Pinned tasks (#469): which tasks are pinned, their order, and where a pin
 * goes when it is made or moved.
 *
 * Pure. The fact is `Task.pinnedPosition` (migration v21): null for not
 * pinned, else the task's place in the Pinned group, lowest first, ties by
 * id. A fraction, so a move normally writes one row -- the midpoint of its
 * new neighbours. Only when two neighbours are too close to split does a move
 * renumber the group (1, 2, 3, …), which writes the rows that changed.
 *
 * Positions are one order across every live pinned task, whatever its
 * project: a list showing tasks of several projects (the Other tab) orders
 * them against each other, and a list of one project orders a subset of that
 * order. A move is decided by the rows Pinned shows -- its neighbours there
 * -- so a pinned task in Needs You for now is stepped over, keeps its place,
 * and comes back to it.
 *
 * Archive, Mark as Done and a merge of the task's PR unpin; the merge only
 * when its PR was seen open first, and once (#474, unpinOnMerge.ts), so a
 * merged task pinned again stays pinned.
 */

import type { Task } from '../types';

export type Pinnable = Pick<Task, 'id' | 'pinnedPosition'>;

/** A number, not merely "not null": a row read without the column has none. */
export function isPinned(task: Pick<Task, 'pinnedPosition'>): boolean {
  return typeof task.pinnedPosition === 'number';
}

/**
 * Pinning is offered on a live task of the Building list: not archived (an
 * archive clears it), not Done (Mark as Done clears it), not a review task.
 */
export function canPin(task: Pick<Task, 'status' | 'reviewUrl'>): boolean {
  return task.status !== 'archived' && task.status !== 'done' && !task.reviewUrl;
}

/** Lowest first; ties, which only a hand-edited database has, by id. */
export function comparePinned(a: Pinnable, b: Pinnable): number {
  const d = (a.pinnedPosition ?? 0) - (b.pinnedPosition ?? 0);
  return d !== 0 ? d : a.id - b.id;
}

/** A new pin's place: after every other, wherever it is. */
export function nextPinPosition(tasks: readonly Pick<Task, 'pinnedPosition'>[]): number {
  let max = 0;
  for (const t of tasks) if (typeof t.pinnedPosition === 'number' && t.pinnedPosition > max) max = t.pinnedPosition;
  return Math.floor(max) + 1;
}

/** Every live pinned task of the Building list, in order: the one order positions are written in. */
export function pinSequence<T extends Pick<Task, 'id' | 'pinnedPosition' | 'status' | 'reviewUrl'>>(tasks: readonly T[]): T[] {
  return tasks.filter((t) => isPinned(t) && t.status !== 'archived' && !t.reviewUrl).sort(comparePinned);
}

/** The rows a move writes: each task's new position. */
export type PinWrites = { id: number; position: number }[];

/** Closer than this, two neighbours are renumbered rather than split again. */
const MIN_GAP = 1e-6;

/**
 * Put `id` just before `beforeId` in `seq` (null: at the end). The writes
 * that make it so, or null when it is already there.
 */
export function placePin(seq: readonly Pinnable[], id: number, beforeId: number | null): PinWrites | null {
  const from = seq.findIndex((t) => t.id === id);
  if (from === -1 || beforeId === id) return null;
  const rest = seq.filter((t) => t.id !== id);
  const at = beforeId === null ? rest.length : rest.findIndex((t) => t.id === beforeId);
  if (at === -1) return null;
  // Already there: the same neighbours before and after.
  if (at === from) return null;
  const prev = rest[at - 1]?.pinnedPosition ?? null;
  const next = rest[at]?.pinnedPosition ?? null;
  if (prev === null && next === null) return [{ id, position: 1 }];
  if (prev === null) return [{ id, position: (next as number) - 1 }];
  if (next === null) return [{ id, position: Math.floor(prev) + 1 }];
  if (next - prev > MIN_GAP) return [{ id, position: (prev + next) / 2 }];
  // Too close to split: number the whole group again, in its new order.
  const moving = seq[from] as Pinnable;
  const order = [...rest.slice(0, at), moving, ...rest.slice(at)];
  return order.flatMap((t, i) => (t.pinnedPosition === i + 1 ? [] : [{ id: t.id, position: i + 1 }]));
}

/**
 * Move Up (-1) or Move Down (1): one place among `visible`, the ids Pinned
 * shows in order -- past the neighbour shown above or below it, whatever is
 * hidden between. Null where nothing shown would change: at that end, or
 * when the task is not shown in Pinned. That is when the menu leaves it out.
 */
export function movePin(seq: readonly Pinnable[], id: number, dir: -1 | 1, visible: readonly number[]): PinWrites | null {
  const shown = visible.filter((v) => seq.some((t) => t.id === v));
  const i = shown.indexOf(id);
  if (i === -1) return null;
  if (dir === -1) {
    const above = shown[i - 1];
    return above === undefined ? null : placePin(seq, id, above);
  }
  const below = shown[i + 1];
  if (below === undefined) return null;
  // Just after it: before whatever follows it in the whole order.
  const rest = seq.filter((t) => t.id !== id);
  const after = rest[rest.findIndex((t) => t.id === below) + 1];
  return placePin(seq, id, after?.id ?? null);
}
