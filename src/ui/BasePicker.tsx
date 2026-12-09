/**
 * The base picker (#487): what the branch chip opens for a task with no PR.
 *
 * It names the current base, searches, and lists other tasks' branches first
 * (`basePickerModel.ts`), then the repository's branches. The footer previews
 * how the measured work would change -- commits and files against the
 * highlighted branch, against the current base. Setting a row stores it as
 * the task's base (`setTaskBase`), which every count, diff and guide then
 * measures against.
 *
 * The action sits where the pointer is (#489). The highlighted row -- the one
 * under a moving pointer, or moved to with ↑/↓, or the top match while typing
 * -- carries its own Set Base button, and a click anywhere on a row sets that
 * row; Enter sets the highlighted one. There is no Set Base in the footer:
 * there was, and since the highlight follows the pointer, the pointer
 * travelling down to it crossed other rows and handed it whichever came last
 * (the current base, so it was disabled and the click did nothing). Only real
 * pointer movement moves the highlight: not a scroll, and not the list
 * re-rendering under a still pointer, nor the first move after opening (the
 * popover may open under the pointer). The current base's row has no button,
 * and the button is for the pointer only (not a Tab stop, hidden from the
 * accessibility tree): Enter is the keyboard's way. A double click sets once,
 * and its second half is swallowed rather than landing on what the closed
 * popover uncovered.
 * The search field keeps focus throughout. Escape and a click outside close
 * it (BranchChip). The WAI-ARIA combobox pattern, as the New Task dialog's
 * branch field.
 *
 * A save says so in the footer while it runs, and says so again if the
 * database has not answered after {@link SAVE_SLOW_MS}; a failure is shown
 * there too. Nothing about a save is silent.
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
/**
 * A save not answered by then is said to be waiting on the database. It is
 * not abandoned: a second write racing a late first one could land in either
 * order, so Set Base stays busy until this one answers (sqlx gives up by
 * itself within about 35 s: a 5 s busy timeout, a 30 s wait for a connection).
 */
export const SAVE_SLOW_MS = 8000;

/**
 * How long after a click that set the base the rest of that gesture is
 * swallowed: a double click's second half would otherwise land on whatever
 * the closed popover uncovered (a terminal, a transcript button, an
 * Allow/Deny card).
 */
export const GESTURE_TAIL_MS = 500;

const TAIL_EVENTS = ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'dblclick'] as const;

/** How far, in px, a click may be from the first and still be its second half. */
const SAME_SPOT_PX = 4;

/** The click that set the base: where, when, and whether its double click is already over. */
export interface ClickGesture {
  x: number;
  y: number;
  /** `performance.now()` at the click. */
  at: number;
  /** Its dblclick has been seen (it landed on the popover): nothing left to swallow. */
  ended: boolean;
}

let endTail: (() => void) | null = null;

/** End a gesture tail still being swallowed (tests: one test's tail is not the next's). */
export function endGestureTail(): void {
  endTail?.();
}

/**
 * Swallow, in the capture phase, the second half of a double click whose
 * first click set the base and closed the popover -- and nothing else. The
 * first event that is not that second half ends it and goes through
 * untouched: one more than {@link SAME_SPOT_PX} from the first click, or a
 * mousedown, mouseup or click with `detail` under 2 (a fresh single click).
 * It ends on the dblclick, or {@link GESTURE_TAIL_MS} after the first click.
 * Not installed when the double click already ended on the popover.
 */
function swallowGestureTail(g: ClickGesture): void {
  endGestureTail();
  const left = GESTURE_TAIL_MS - (performance.now() - g.at);
  if (g.ended || left <= 0) return;
  const stop = (e: Event) => {
    const m = e as MouseEvent;
    const far = Math.hypot((m.clientX ?? 0) - g.x, (m.clientY ?? 0) - g.y) > SAME_SPOT_PX;
    const single = (e.type === 'mousedown' || e.type === 'mouseup' || e.type === 'click') && m.detail < 2;
    if (far || single) {
      done();
      return;
    }
    e.preventDefault();
    e.stopPropagation();
    if (e.type === 'dblclick') done();
  };
  const done = () => {
    window.clearTimeout(timer);
    for (const t of TAIL_EVENTS) window.removeEventListener(t, stop, true);
    if (endTail === done) endTail = null;
  };
  endTail = done;
  for (const t of TAIL_EVENTS) window.addEventListener(t, stop, true);
  const timer = window.setTimeout(done, left);
}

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
  /** The row moved to by the keyboard or a moving pointer; null: the default one (below). */
  const [moved, setMoved] = useState<number | null>(null);
  /** Measures by base: undefined while asked, null when git could not say. */
  const [measures, setMeasures] = useState<ReadonlyMap<string, WorkMeasure | null>>(() => new Map());
  /** The base being written, while a save runs. */
  const [saving, setSaving] = useState<string | null>(null);
  /** The save has gone {@link SAVE_SLOW_MS} without an answer. */
  const [slow, setSlow] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const listRef = useRef<HTMLDivElement>(null);
  /**
   * Where the pointer last was, anywhere in the window: a pointermove at the
   * same place is the engine re-sending it (a scroll, the list re-rendering
   * under it), not the user moving it, and must not move the highlight.
   */
  const pointerAt = useRef<{ x: number; y: number } | null>(null);
  useEffect(() => {
    // Bubble, on the window: after a row's own handler has compared with it.
    const note = (e: PointerEvent) => {
      pointerAt.current = { x: e.clientX, y: e.clientY };
    };
    window.addEventListener('pointermove', note);
    return () => window.removeEventListener('pointermove', note);
  }, []);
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
  // match, until a key or the moving pointer moves the highlight.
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

  /** A save is on its way: read before `saving` has re-rendered (a double click). */
  const inFlight = useRef(false);
  /** The click that started the save, if one did; its dblclick marks it ended. */
  const gesture = useRef<ClickGesture | null>(null);
  useEffect(() => {
    const onDouble = () => {
      if (gesture.current) gesture.current.ended = true;
    };
    window.addEventListener('dblclick', onDouble, true);
    return () => window.removeEventListener('dblclick', onDouble, true);
  }, []);
  /**
   * Set `base`: the highlighted row's, or the row clicked. `click`: a click
   * started it, and the second half of its double click, if it comes after
   * the popover has closed, is swallowed.
   */
  const save = async (base: string | null = candidate, click?: ClickGesture) => {
    if (base === null || base === current || inFlight.current) return;
    try {
      assertValidRefName(base, 'base branch');
    } catch (e) {
      setSaveError(messageOf(e));
      return;
    }
    inFlight.current = true;
    gesture.current = click ?? null;
    setSaving(base);
    setSlow(false);
    setSaveError(null);
    const started = performance.now();
    const timer = window.setTimeout(() => {
      console.warn('[base] no answer from the database after', SAVE_SLOW_MS, 'ms setting the base of task', task.id);
      if (mounted.current) setSlow(true);
    }, SAVE_SLOW_MS);
    try {
      await setTaskBase(task.id, base);
      console.info('[base] set the base of task', task.id, 'in', Math.round(performance.now() - started), 'ms');
      if (mounted.current) {
        if (click) swallowGestureTail(click);
        onClose(true);
      }
    } catch (e) {
      console.error('[base] could not set the base of task', task.id, e);
      inFlight.current = false;
      if (!mounted.current) return;
      setSaveError(`Couldn’t set the base: ${messageOf(e)}`);
      setSaving(null);
      setSlow(false);
    } finally {
      window.clearTimeout(timer);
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
    (saving !== null
      ? slow
        ? `Still waiting for the database to set ${saving}. Closing this does not cancel it.`
        : `Setting the base to ${saving}…`
      : previewText(candidate, candidate === null ? undefined : measures.get(candidate), current, measures.get(current)));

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
      saving={saving === null ? null : saving === r.value}
      onPointerMove={(e) => {
        const was = pointerAt.current;
        // No position known yet (the popover may open under the pointer): this
        // move only tells us where it is; the window listener records it.
        if (was === null || (was.x === e.clientX && was.y === e.clientY)) return;
        if (i !== active) setActive(i);
      }}
      onSet={(e) => {
        setActive(i);
        inputRef.current?.focus();
        void save(r.value, { x: e.clientX, y: e.clientY, at: performance.now(), ended: false });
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
        <span className="bp-preview" role="status" data-tone={saveError ? 'error' : slow ? 'slow' : undefined}>
          {preview}
        </span>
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
  saving,
  onPointerMove,
  onSet,
}: {
  id: string;
  index: number;
  row: BaseRow;
  active: boolean;
  current: boolean;
  tip: boolean;
  /** null: no save running; true: this row's; false: another row's. */
  saving: boolean | null;
  onPointerMove: (e: React.PointerEvent<HTMLDivElement>) => void;
  /** A click on the row or its button: set this row. */
  onSet: (e: React.MouseEvent) => void;
}): ReactNode {
  const notes = [row.title, current ? 'current' : null, tip ? 'contains its tip' : null].filter(Boolean).join(' · ');
  // On the highlighted row, and on the row being saved wherever the highlight
  // has gone; never on the current base, which is set already.
  const button = !current && (saving === null ? active : saving);
  return (
    <div
      id={id}
      role="option"
      aria-selected={active}
      data-index={index}
      className="bp-row"
      // Move, not enter: a list scrolling or re-rendering under a resting
      // pointer must not drag the highlight with it (the handler also
      // ignores a move to where the pointer already was).
      onPointerMove={onPointerMove}
      // Keep focus in the search field: a click must not blur it first.
      onMouseDown={(e) => e.preventDefault()}
      onClick={onSet}
    >
      <span className="bp-name">
        <Highlighted text={row.label} hits={row.hits} className="bp-hit" />
      </span>
      {notes && <span className="bp-note">{notes}</span>}
      {button && (
        <button
          type="button"
          className="btn btn-primary bp-set"
          // For the pointer only: it comes and goes with the highlight, and a
          // focused button unmounting would drop focus to the body. Enter in
          // the search field is the keyboard's and a screen reader's way,
          // and an option's children are presentational anyway.
          tabIndex={-1}
          aria-hidden="true"
          aria-label={saving === true ? `Setting ${row.label} as base` : `Set ${row.label} as base`}
          disabled={saving !== null}
          // As the row: focus stays in the search field.
          onMouseDown={(e) => e.preventDefault()}
          onClick={(e) => {
            e.stopPropagation();
            onSet(e);
          }}
        >
          {saving === true ? 'Setting…' : 'Set Base'}
        </button>
      )}
    </div>
  );
}
