/**
 * The task list's filter field (#493) and what a filtered row draws.
 *
 * The field takes the place of the Building | Reviewing tabs while it is
 * open, so the list spends no row on it. It is opened by the magnifier in
 * the list's head, by ⌘F from anywhere but the editor and a written Review
 * Guide (shortcuts.ts), and by `/` from the list itself. The list owns what
 * it filters and what is highlighted; the field only reports the keys:
 *
 *   ↓ / ↑, ⌃N / ⌃P   move the highlight through the matches (to the ends, no wrap)
 *   ↩                open the highlighted row; the filter stays
 *   Esc              clear the text; on an empty field, close it
 *
 * Every key it acts on is stopped here, so the list's own j / k / arrows, a
 * row menu's Esc and the editor's Esc (which closes its file) never hear it;
 * any other key without Command or Control is stopped too, as the rename
 * field does, so typing "j" types. Command and Control combos go on to the
 * window: ⌘N, ⌘1–9 and the rest work from the field.
 */

import type { KeyboardEvent as ReactKeyboardEvent, MutableRefObject } from 'react';
import { Highlighted } from './Highlighted';
import { excerpt, hitsIn, type FilterMatch, type Range } from './taskFilter';

/** A magnifier: filter. */
export function FilterIcon({ size = 16 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.5} strokeLinecap="round" aria-hidden="true" focusable="false">
      <circle cx="7" cy="7" r="4.5" />
      <path d="M10.5 10.5 14 14" />
    </svg>
  );
}

export interface TaskFilterFieldProps {
  value: string;
  onChange: (value: string) => void;
  /** Matches and rows in the tab shown, while there is text; null without. */
  count: { shown: number; total: number } | null;
  /** The tab it filters, for the placeholder: the tabs are not on screen while it is open. */
  tabName: string;
  /** The highlighted row's element id. */
  activeId: string | null;
  onMove: (delta: 1 | -1) => void;
  onOpen: () => void;
  onEscape: () => void;
  /** ✕: clear and close. */
  onClose: () => void;
  inputRef: MutableRefObject<HTMLInputElement | null>;
}

export function TaskFilterField({
  value,
  onChange,
  count,
  tabName,
  activeId,
  onMove,
  onOpen,
  onEscape,
  onClose,
  inputRef,
}: TaskFilterFieldProps) {
  const onKeyDown = (e: ReactKeyboardEvent<HTMLInputElement>) => {
    // An input method's keys are its own until it commits -- and the field's:
    // stopped first, or an Esc that cancels a composition would reach the
    // window and the editor's Esc there would close its file.
    if (e.nativeEvent.isComposing || e.keyCode === 229) {
      e.stopPropagation();
      return;
    }
    const none = !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey;
    // ⌃N / ⌃P read from `key`: Control changes no letter on macOS. Stopped,
    // or the window's Ctrl+N (mod+n) would open New Task.
    const ctrlOnly = e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey;
    const letter = e.key.toLowerCase();
    let act: (() => void) | null = null;
    if ((none && e.key === 'ArrowDown') || (ctrlOnly && letter === 'n')) act = () => onMove(1);
    else if ((none && e.key === 'ArrowUp') || (ctrlOnly && letter === 'p')) act = () => onMove(-1);
    else if (none && e.key === 'Enter') act = onOpen;
    else if (none && e.key === 'Escape') act = onEscape;
    if (act) {
      e.preventDefault();
      e.stopPropagation();
      act();
      return;
    }
    // Esc with a modifier does nothing here, and goes no further: handled,
    // so full screen stays (#267), and stopped, so the editor's window Esc
    // does not close its file.
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (!(e.metaKey || e.ctrlKey || e.key === 'Tab')) e.stopPropagation();
  };
  const text = count ? `${count.shown} of ${count.total}` : '';
  return (
    <div className="task-filter">
      <span className="task-filter-glyph">
        <FilterIcon size={14} />
      </span>
      <input
        ref={inputRef}
        className="task-filter-input"
        type="text"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        onKeyDown={onKeyDown}
        aria-label="Filter Tasks"
        placeholder={`Filter ${tabName}`}
        aria-activedescendant={activeId ?? undefined}
        spellCheck={false}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
      />
      {/* Polite: said once the typing pauses, never over it. */}
      <span className="task-filter-count" role="status" aria-live="polite" title={count ? `${text} in ${tabName} match` : undefined}>
        {text}
      </span>
      <button type="button" className="task-filter-close" onClick={onClose} aria-label="Clear and Close the Filter" title="Clear and close (Esc twice)">
        ✕
      </button>
    </div>
  );
}

/** `text`, with the part of `range` between `from` and its end marked. */
export function Marked({ text, range, from = 0 }: { text: string; range: Range | null; from?: number }) {
  return <Highlighted text={text} hits={hitsIn(range, from, from + text.length)} className="task-hit" />;
}

/**
 * The second line of a row whose title does not hold the text (#493): where
 * it matched, the branch or the summary, from shortly before the match.
 */
export function FoundLine({ found, className }: { found: FilterMatch | null | undefined; className: string }) {
  if (!found?.where) return null;
  const { field, text, range } = found.where;
  const shown = excerpt(text, range);
  return (
    <span className={className} data-field={field}>
      {field === 'branch' && <span className="task-found-label">branch </span>}
      <span className="task-found-text">
        <Marked text={shown.text} range={shown.range} />
      </span>
    </span>
  );
}
