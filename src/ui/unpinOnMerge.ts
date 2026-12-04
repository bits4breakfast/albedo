/**
 * A pinned task whose PR merges leaves Pinned (#474, the owner's decision):
 * once, on a merge Albedo watched happen -- the same PR, on the same task and
 * branch, seen open and then seen merged.
 *
 * The open sighting is kept per task in localStorage
 * (`albedo.pins.mergesSeen`), so it survives a restart:
 *   - A PR seen open, then merged while Albedo was closed, is seen merged on
 *     the first answer of the next run, and unpins.
 *   - A merged PR never seen open does not unpin, and is written down as
 *     handled: a task moved onto an old branch whose PR merged long ago
 *     (branchSync), a new task on such a branch, a record lost to the size
 *     bound, storage that could not be read. Keeping the pin is the safe way
 *     to be wrong; you can always unpin by hand.
 *   - A merge, once handled, never unpins again: a merged task you pin
 *     again stays pinned.
 * Losing a record can therefore only skip an unpin, never cause one.
 *
 * A PR closed without merging changes nothing, and nothing here ever pins:
 * Mark as Not Done puts nothing back. The unpin is the menu's own
 * (`setPinned(id, false)`, useTasks.ts), and writes the row the same way.
 *
 * The records are held in memory as well, read from storage once: a write
 * that fails (storage full) still counts for the rest of the run, so it can
 * never unpin twice. Archive and Delete Task forget a task's record
 * (`forgetMergeUnpin`): an id that comes back belongs to a new task.
 *
 * Reads the PR store as it is polled; adds no `gh` calls of its own.
 */

import { useEffect, useRef } from 'react';
import type { Task } from '../types';
import { getPrStatus, subscribePrStatus } from '../gh/prStore';
import type { PrStatus } from '../gh/prStatus';
import { isPinned } from './pinned';
import { KEYS, readPersisted, writePersisted, type Codec } from './persisted';

/** Per task: the PR last seen open, the merges already handled, and when it last changed. */
export interface MergeRecord {
  /** The PR last seen open or draft, and the task's branch then. */
  open?: { pr: number; branch: string };
  /** Merged PRs already handled: unpinned, or seen merged without an open sighting. */
  handled: number[];
  at: number;
}

type RecordMap = Record<string, MergeRecord>;

/** At most this many tasks are remembered, the most recently changed kept. */
export const MAX_RECORDS = 200;

export const mergeRecordsCodec: Codec<RecordMap> = {
  decode: (raw) => {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    const out: RecordMap = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v !== 'object' || v === null) continue;
      const r = v as Record<string, unknown>;
      if (typeof r.at !== 'number' || !Array.isArray(r.handled)) continue;
      const o = r.open as Record<string, unknown> | undefined;
      const open =
        typeof o === 'object' && o !== null && Number.isInteger(o.pr) && typeof o.branch === 'string'
          ? { pr: o.pr as number, branch: o.branch }
          : undefined;
      out[k] = {
        at: r.at,
        handled: r.handled.filter((n): n is number => Number.isInteger(n)),
        ...(open ? { open } : {}),
      };
    }
    return out;
  },
  encode: (value) => (Object.keys(value).length === 0 ? null : JSON.stringify(value)),
};

/** The records, read from storage once per run and kept here after. */
let memory: RecordMap | null = null;

function readAll(): RecordMap {
  memory ??= readPersisted(KEYS.pinMergesSeen, mergeRecordsCodec, {});
  return memory;
}

function writeAll(all: RecordMap): void {
  const kept = Object.entries(all)
    .sort((a, b) => b[1].at - a[1].at)
    .slice(0, MAX_RECORDS);
  memory = Object.fromEntries(kept);
  writePersisted(KEYS.pinMergesSeen, mergeRecordsCodec, memory);
}

/** Test seam: forget the in-memory copy, as a restart does. */
export function resetMergeUnpinForTests(): void {
  memory = null;
}

/** A task's record, or null. */
export function mergeRecordOf(taskId: number): MergeRecord | null {
  return readAll()[String(taskId)] ?? null;
}

/** Archive and Delete Task: the task's record goes with it. */
export function forgetMergeUnpin(taskId: number): void {
  const all = readAll();
  if (!(String(taskId) in all)) return;
  const rest = { ...all };
  delete rest[String(taskId)];
  writeAll(rest);
}

/** What one PR answer means for one task's record. Pure. */
export interface MergeUnpinStep {
  /** The record to keep, or null when it does not change. */
  record: MergeRecord | null;
  unpin: boolean;
}

export function mergeUnpinStep(
  rec: MergeRecord | null | undefined,
  pr: PrStatus | null | undefined,
  task: { branch: string; pinned: boolean },
  now: number,
): MergeUnpinStep {
  const none: MergeUnpinStep = { record: null, unpin: false };
  if (!pr) return none;
  const handled = rec?.handled ?? [];
  if (pr.state === 'open' || pr.state === 'draft') {
    if (rec?.open?.pr === pr.number && rec.open.branch === task.branch) return none;
    return { record: { handled, open: { pr: pr.number, branch: task.branch }, at: now }, unpin: false };
  }
  if (pr.state === 'closed') {
    // Closed without merging: no longer open, nothing else.
    if (rec?.open?.pr !== pr.number) return none;
    return { record: { handled, at: now }, unpin: false };
  }
  // Merged.
  if (handled.includes(pr.number)) return none;
  const watched = rec?.open?.pr === pr.number && rec.open.branch === task.branch;
  return { record: { handled: [...handled, pr.number], at: now }, unpin: watched && task.pinned };
}

export type MergeUnpinTask = Pick<Task, 'id' | 'status' | 'reviewUrl' | 'pinnedPosition' | 'branch'>;

/**
 * Look at every task's PR answer: note PRs seen open, and unpin on a merge
 * of one. Archived tasks (not polled; Archive unpinned them) and review tasks
 * (never pinned; the PR is not theirs) are skipped. Returns the ids it
 * unpinned. Exported for tests; `useUnpinOnMerge` is the production caller.
 */
export function unpinMerged(
  tasks: readonly MergeUnpinTask[],
  unpin: (taskId: number) => void,
  now = Date.now(),
): number[] {
  const unpinned: number[] = [];
  for (const t of tasks) {
    if (t.status === 'archived' || t.reviewUrl) continue;
    const pr = getPrStatus(t.id);
    if (!pr) continue;
    const all = readAll();
    const step = mergeUnpinStep(all[String(t.id)], pr, { branch: t.branch, pinned: isPinned(t) }, now);
    if (!step.record) continue;
    // Written down first: whatever the unpin does, never twice.
    writeAll({ ...all, [String(t.id)]: step.record });
    if (step.unpin) {
      unpin(t.id);
      unpinned.push(t.id);
    }
  }
  return unpinned;
}

/** Watch every task's PR as the store hears of it, and unpin on a watched merge. */
export function useUnpinOnMerge(tasks: readonly MergeUnpinTask[], unpin: (taskId: number) => void): void {
  const tasksRef = useRef(tasks);
  tasksRef.current = tasks;
  const unpinRef = useRef(unpin);
  unpinRef.current = unpin;
  useEffect(() => {
    const check = () => void unpinMerged(tasksRef.current, (id) => unpinRef.current(id));
    check();
    return subscribePrStatus(check);
  }, []);
}
