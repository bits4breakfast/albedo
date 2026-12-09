/**
 * The base picker (#487): what the branch chip opens for a task with no PR.
 *
 * It names the current base, searches, and lists other tasks' branches first
 * (`basePickerModel.ts`), then the repository's branches. The footer previews
 * how the measured work would change -- commits and files against the
 * highlighted branch, against the current base -- and Set Base stores the
 * highlighted one as the task's base (`setTaskBase`), which every count, diff
 * and guide then measures against.
 *
 * Keyboard: the search field keeps focus; ↑/↓ move the highlight, Enter sets
 * the highlighted branch. Escape and a click outside close it (BranchChip).
 * The WAI-ARIA combobox pattern, as the New Task dialog's branch field.
 */

import { useEffect, useId, useMemo, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import type { Task } from '../types';
import { listTasks, setTaskBase } from '../db';
import { listBranches, type BranchList } from '../git/worktree';
import { measureWork, tipInHistory, type WorkMeasure } from '../git/basePreview';
import { assertValidRefName } from '../git/slug';
import { Highlighted } from './Highlighted';
import { baseRows, branchChoices, branchNamesOf, previewText, siblingBranches, type BaseRow, type SiblingBranch } from './basePickerModel';

/** Only the first few other tasks' branches are asked about "contains its tip". */
const TIP_LIMIT = 20;
/** Arrowing through rows measures only where the highlight rests. */
const MEASURE_DELAY_MS = 150;

type Lists = { kind: 'loading' } | { kind: 'error'; message: string } | { kind: 'ready'; list: BranchList; siblings: SiblingBranch[] };

type PickerTask = Pick<Task, 'id' | 'repoPath' | 'worktreePath' | 'branch' | 'baseBranch'>;

export interface BasePickerProps {
  task: PickerTask;
  /** The base now: the task's own (there is no PR). */
  current: string;
  /** gh could not say whether there is a PR: said, since one would decide instead. */
  unknownPr?: boolean;
  /** Close the popover; `saved` after a base was set. */
  onClose: (saved: boolean) => void;
}

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export default function BasePicker({ task, current, unknownPr = false, onClose }: BasePickerProps): ReactNode {
  const [lists, setLists] = useState<Lists>({ kind: 'loading' });
  const [tips, setTips] = useState<ReadonlySet<string>>(() => new Set());
  const [query, setQuery] = useState('');
  /** The row moved to by the keyboard or the pointer; null: the default one (below). */
  const [moved, setMoved] = useState<number | null>(null);
  /** Measures by base: undefined while asked, null when git could not say. */
  const [measures, setMeasures] = useState<ReadonlyMap<string, WorkMeasure | null>>(() => new Map());
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listId = useId();
  const asked = useRef(new Set<string>());
  /** Gone (closed, another task selected) by the time a save lands: it closes nothing then. */
  const mounted = useRef(true);
  useEffect(
    () => () => {
      mounted.current = false;
    },
    [],
  );

  // The branches and the other tasks, once per opening.
  useEffect(() => {
    let live = true;
    void Promise.all([listBranches(task.repoPath), listTasks()])
      .then(([list, tasks]) => {
        if (!live) return;
        const siblings = siblingBranches(task, tasks, branchNamesOf(list));
        setLists({ kind: 'ready', list, siblings });
        // The hint, for the first group only; each answer lands on its own.
        for (const s of siblings.slice(0, TIP_LIMIT)) {
          void tipInHistory(task.worktreePath, s.branch, current).then((yes) => {
            if (live && yes) setTips((was) => new Set(was).add(s.branch));
          });
        }
      })
      .catch((e: unknown) => {
        if (live) setLists({ kind: 'error', message: messageOf(e) });
      });
    return () => {
      live = false;
    };
    // One read per opening: the popover mounts for it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const branches = useMemo(
    () => (lists.kind === 'ready' ? branchChoices(lists.list, task.branch, lists.siblings) : []),
    [lists, task.branch],
  );
  const rows: BaseRow[] = useMemo(
    () => (lists.kind === 'ready' ? baseRows(lists.siblings, branches, lists.list, query) : []),
    [lists, branches, query],
  );

  // Opens on the current base when it is listed; a query highlights the top
  // match, until a key or the pointer moves the highlight.
  const active =
    moved !== null && moved < rows.length
      ? moved
      : query.trim() !== ''
        ? rows.length > 0
          ? 0
          : -1
        : rows.findIndex((r) => r.value === current);
  const setActive = (next: number | ((was: number) => number)) =>
    setMoved(typeof next === 'function' ? next(active) : next);
  const candidate = rows[active]?.value ?? null;

  // Measure the current base at once, and the highlighted one once it rests.
  const measure = (base: string) => {
    if (asked.current.has(base)) return;
    asked.current.add(base);
    void measureWork(task, base).then((m) => setMeasures((was) => new Map(was).set(base, m)));
  };
  useEffect(() => {
    if (current !== '') measure(current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    if (candidate === null || candidate === current) return;
    const timer = window.setTimeout(() => measure(candidate), MEASURE_DELAY_MS);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [candidate]);

  // Keep the highlighted row in view while arrowing.
  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView?.({ block: 'nearest' });
  }, [active]);

  const canSet = candidate !== null && candidate !== current && !saving;
  const save = async () => {
    if (!canSet || candidate === null) return;
    try {
      assertValidRefName(candidate, 'base branch');
    } catch (e) {
      setSaveError(messageOf(e));
      return;
    }
    setSaving(true);
    setSaveError(null);
    try {
      await setTaskBase(task.id, candidate);
      if (mounted.current) onClose(true);
    } catch (e) {
      console.error('[base] could not set the base of task', task.id, e);
      if (!mounted.current) return;
      setSaveError(`Couldn’t set the base: ${messageOf(e)}`);
      setSaving(false);
    }
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.nativeEvent.isComposing) return;
    const last = rows.length - 1;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      setActive((a) => (a >= last ? 0 : a + 1));
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      setActive((a) => (a <= 0 ? Math.max(last, 0) : a - 1));
    } else if (e.key === 'Enter') {
      e.preventDefault();
      e.stopPropagation();
      void save();
    }
  };

  const preview =
    saveError ??
    previewText(candidate, candidate === null ? undefined : measures.get(candidate), current, measures.get(current));

  let status: string | null = null;
  if (lists.kind === 'loading') status = 'Reading branches…';
  else if (lists.kind === 'error') status = `Couldn’t read the branches: ${lists.message}`;
  else if (rows.length === 0) status = query.trim() === '' ? 'No other branches.' : `No branch matches “${query.trim()}”.`;

  const option = (r: BaseRow, i: number) => (
    <BaseOption
      key={`${r.group}\n${r.label}`}
      id={`${listId}-${i}`}
      index={i}
      row={r}
      active={i === active}
      current={r.value === current}
      tip={r.group === 'tasks' && tips.has(r.value)}
      onHover={() => i !== active && setActive(i)}
      onPick={() => {
        setActive(i);
        inputRef.current?.focus();
      }}
    />
  );
  const split = rows.findIndex((r) => r.group === 'branches');
  const taskRows = split < 0 ? rows : rows.slice(0, split);
  const branchRows = split < 0 ? [] : rows.slice(split);
  return (
    <>
      <div className="bp-now">
        Merges into <span className="bp-mono">{current || '(none)'}</span>.{' '}
        {unknownPr
          ? 'GitHub couldn’t be asked about a pull request; if there is one, its base decides.'
          : 'This task has no PR, so you choose.'}
      </div>
      <input
        ref={inputRef}
        className="bp-search"
        type="text"
        role="combobox"
        aria-label="Search branches"
        aria-expanded={rows.length > 0}
        aria-controls={listId}
        aria-activedescendant={rows[active] ? `${listId}-${active}` : undefined}
        aria-autocomplete="list"
        placeholder="Search branches and tasks"
        value={query}
        spellCheck={false}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        // Focused by the popover once it is placed (BranchChip.tsx).
        data-bp-entry=""
        onChange={(e) => {
          setQuery(e.target.value);
          setMoved(null);
        }}
        onKeyDown={onKeyDown}
      />
      <div className="bp-list" id={listId} role="listbox" aria-label="Branches" ref={listRef}>
        {taskRows.length > 0 && (
          <div role="group" aria-labelledby={`${listId}-tasks`}>
            <div className="bp-group" id={`${listId}-tasks`}>
              Other tasks’ branches
            </div>
            {taskRows.map((r, i) => option(r, i))}
          </div>
        )}
        {branchRows.length > 0 && (
          <div role="group" aria-labelledby={`${listId}-branches`}>
            <div className="bp-group" id={`${listId}-branches`}>
              Branches
            </div>
            {branchRows.map((r, i) => option(r, split + i))}
          </div>
        )}
      </div>
      {status && (
        <div className="bp-status" role="status">
          {status}
        </div>
      )}
      <div className="bp-foot">
        <span className="bp-preview" role="status" data-tone={saveError ? 'error' : undefined}>
          {preview}
        </span>
        <button type="button" className="btn btn-primary" disabled={!canSet} onClick={() => void save()}>
          {saving ? 'Setting…' : 'Set Base'}
        </button>
      </div>
    </>
  );
}

function BaseOption({
  id,
  index,
  row,
  active,
  current,
  tip,
  onHover,
  onPick,
}: {
  id: string;
  index: number;
  row: BaseRow;
  active: boolean;
  current: boolean;
  tip: boolean;
  onHover: () => void;
  onPick: () => void;
}): ReactNode {
  const notes = [row.title, current ? 'current' : null, tip ? 'contains its tip' : null].filter(Boolean).join(' · ');
  return (
    <div
      id={id}
      role="option"
      aria-selected={active}
      data-index={index}
      className="bp-row"
      // Move, not enter: a list scrolling under a resting pointer must not
      // drag the highlight with it.
      onMouseMove={onHover}
      // Keep focus in the search field: a click must not blur it first.
      onMouseDown={(e) => e.preventDefault()}
      onClick={onPick}
    >
      <span className="bp-name">
        <Highlighted text={row.label} hits={row.hits} className="bp-hit" />
      </span>
      {notes && <span className="bp-note">{notes}</span>}
    </div>
  );
}
