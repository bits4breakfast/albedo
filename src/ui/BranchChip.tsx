/**
 * The header's git unit: `⑂ branch → base`. Its own component so a PR poll
 * re-renders this chip, not the shell around it.
 *
 * A button (#487): it opens a small popover about the base.
 *  - The task has a PR: the PR's base decides. The popover says so and links
 *    to the PR; the base is changed on GitHub, so nothing is picked here.
 *  - A review task: its base is the reviewed PR's, likewise not picked here.
 *  - An archived task, or one on its base itself: a note, no picker
 *    (`baseIsPickable`, the ⋯ menu's rule too).
 *  - gh has not answered yet: "Checking for a pull request…", no picker, since
 *    a PR found a moment later would decide instead.
 *  - Otherwise the base picker (BasePicker.tsx).
 * "Change Base…" in the task's ⋯ menu opens the same popover
 * (`requestBasePicker`).
 *
 * The popover is light, not modal: it closes when focus leaves it, when a
 * modal opens, on Escape from inside it and on a press outside, and it sits
 * below every modal (basepicker.css).
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { getPrStatus, usePrStatus } from '../gh/prStore';
import { prUnknown } from '../gh/prFailures';
import type { PrStatus } from '../gh/prStatus';
import { openExternal } from '../lib/openUrl';
import type { Task } from '../types';
import BasePicker from './BasePicker';
import { takeBasePickerRequest, useBasePickerRequests } from './basePickerRequests';
import { modalOpen } from './focusAreas';
import { BranchIcon } from './icons';
import { baseIsPickable, branchTooltip, mergeTarget, type MergeTarget } from './mergeTarget';
import './basepicker.css';

/** The popover's width, and the least room kept from the window's edges. */
const POP_W = 440;
const EDGE = 12;
const GAP = 6;
/**
 * Where focus goes in the popover: the picker's search field or a note's
 * button (marked `data-bp-entry`), else the popover itself.
 */
function focusEntry(pop: HTMLElement): void {
  (pop.querySelector<HTMLElement>('[data-bp-entry]') ?? pop).focus({ preventScroll: true });
}

/** What `focusOnItsOwn` (focusAreas.ts) marks focus the app placed with. */
const AUTO_FOCUS_ATTR = 'data-focus-auto';

/** What the popover holds for this task now. */
type Body =
  | { kind: 'pr'; pr: PrStatus; base: string }
  | { kind: 'review'; base: string }
  | { kind: 'note'; text: string; base: string }
  | { kind: 'pick'; base: string; unknown: boolean };

function bodyOf(task: Task, target: MergeTarget | null, pr: PrStatus | null): Body {
  const base = target?.base ?? task.baseBranch;
  if (target?.from === 'pr' && pr) return { kind: 'pr', pr, base };
  if (task.reviewUrl) return { kind: 'review', base };
  if (task.status === 'archived') {
    return { kind: 'note', base, text: 'The task is archived, so its base is no longer changed here.' };
  }
  if (!baseIsPickable(task)) {
    return { kind: 'note', base, text: `The task is on ${task.branch} itself, so there is no other base to merge into.` };
  }
  if (getPrStatus(task.id) === undefined) {
    return { kind: 'note', base, text: 'Checking for a pull request… If there is one, its base decides.' };
  }
  return { kind: 'pick', base, unknown: prUnknown(task.id) };
}

export default function BranchChip({ task }: { task: Task }): ReactNode {
  const pr = usePrStatus(task);
  const target = mergeTarget(task, pr);
  const body = bodyOf(task, target, pr);
  const [open, setOpen] = useState(false);
  const chipRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);

  // Another task in the bar: whatever was open was about the last one.
  useEffect(() => setOpen(false), [task.id]);
  // "Change Base…" from a ⋯ menu, for this task.
  const asked = useBasePickerRequests();
  useEffect(() => {
    if (takeBasePickerRequest(task.id)) setOpen(true);
  }, [task.id, asked]);

  const close = useCallback((refocus: boolean) => {
    setOpen(false);
    if (!refocus) return;
    // Back to the chip only from the popover, or from nowhere: never from a
    // field or a dialog that took focus meanwhile.
    const at = document.activeElement;
    if (at === null || at === document.body || (popRef.current?.contains(at) ?? false)) chipRef.current?.focus();
  }, []);

  const how = body.kind === 'pick' || body.kind === 'pr' ? 'pick' : body.kind === 'review' ? 'review' : 'fixed';
  return (
    <>
      <button
        ref={chipRef}
        type="button"
        className="main-ident-branch main-ident-chip"
        title={branchTooltip(task.branch, target, pr?.number ?? null, how)}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
      >
        <BranchIcon />
        <span className="main-ident-text">{task.branch}</span>
        {target ? (
          <span className="main-ident-base">
            <span className="main-ident-arrow" aria-hidden="true">
              →
            </span>
            {/* The arrow is drawn, not read: a screen reader hears "into". */}
            <span className="sr-only">into </span>
            <span className="main-ident-text">{target.base}</span>
          </span>
        ) : null}
      </button>
      {open && (
        <BasePopover anchor={chipRef} popRef={popRef} onClose={close} entry={body.kind}>
          {popoverBody(task, body, close)}
        </BasePopover>
      )}
    </>
  );
}

function Note({ base, children, link }: { base: string; children: ReactNode; link?: { label: string; url: string } }): ReactNode {
  return (
    <div className="bp-now">
      <p className="bp-para">
        Merges into <span className="bp-mono">{base || '(none)'}</span>. {children}
      </p>
      {link && (
        <div className="bp-actions">
          <button type="button" className="btn" data-bp-entry="" onClick={() => void openExternal(link.url)}>
            {link.label}
          </button>
        </div>
      )}
    </div>
  );
}

function popoverBody(task: Task, body: Body, close: (refocus: boolean) => void): ReactNode {
  switch (body.kind) {
    case 'pr':
      return (
        <Note
          base={body.base}
          link={body.pr.url ? { label: `Open PR #${body.pr.number} on GitHub`, url: body.pr.url } : undefined}
        >
          It is the base of PR #{body.pr.number}. To change it, edit the pull request’s base on GitHub; Albedo follows
          the change at its next check.
        </Note>
      );
    case 'review':
      return (
        <Note
          base={body.base}
          link={task.reviewUrl ? { label: 'Open the Pull Request on GitHub', url: task.reviewUrl } : undefined}
        >
          It is the base of the pull request under review.
        </Note>
      );
    case 'note':
      return <Note base={body.base}>{body.text}</Note>;
    case 'pick':
      return <BasePicker task={task} current={body.base} unknownPr={body.unknown} onClose={() => close(true)} />;
  }
}

/**
 * The popover under the chip: in a portal, fixed, kept in the window and
 * placed again when the bar reflows. Light, not modal: it closes when focus
 * leaves it or a modal opens, on Escape from inside it, and on a press
 * outside. Tab stays inside while it is open.
 */
function BasePopover({
  anchor,
  popRef: ref,
  onClose,
  entry,
  children,
}: {
  anchor: React.RefObject<HTMLButtonElement | null>;
  /** What the popover holds; when it changes, focus goes to the new entry. */
  entry: string;
  popRef: React.RefObject<HTMLDivElement | null>;
  onClose: (refocus: boolean) => void;
  children: ReactNode;
}): ReactNode {
  const [place, setPlace] = useState<{ top: number; left: number; width: number; maxHeight: number } | null>(null);

  useLayoutEffect(() => {
    const measure = () => {
      const r = anchor.current?.getBoundingClientRect();
      if (!r) return;
      const width = Math.min(POP_W, window.innerWidth - 2 * EDGE);
      const left = Math.max(EDGE, Math.min(r.left, window.innerWidth - EDGE - width));
      const top = r.bottom + GAP;
      setPlace((was) => {
        const next = { top, left, width, maxHeight: Math.max(160, window.innerHeight - top - EDGE) };
        return was && was.top === next.top && was.left === next.left && was.width === next.width && was.maxHeight === next.maxHeight
          ? was
          : next;
      });
    };
    measure();
    window.addEventListener('resize', measure);
    // The task bar reflows without a window resize: a title rename, the PR
    // badge arriving, a pane dragged.
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(measure);
    const chip = anchor.current;
    if (ro && chip) {
      ro.observe(chip);
      if (chip.parentElement) ro.observe(chip.parentElement);
    }
    return () => {
      window.removeEventListener('resize', measure);
      ro?.disconnect();
    };
  }, [anchor]);

  useEffect(() => {
    const onPointerDown = (e: PointerEvent) => {
      const t = e.target;
      // The chip toggles on its own click.
      if (t instanceof Node && (ref.current?.contains(t) || anchor.current?.contains(t))) return;
      onClose(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.isComposing) return;
      // Only an Escape meant for the popover: one pressed in a dialog or a
      // field elsewhere is theirs.
      if (!(ref.current?.contains(document.activeElement) ?? false)) return;
      // Capture, as the ⋯ menu does, so the editor's own Escape does not also
      // hear it; prevented, since stopping it keeps it from the full-screen
      // guard (escapeKeepsFullscreen.ts), which marks it handled only at the end.
      e.preventDefault();
      e.stopPropagation();
      onClose(true);
    };
    // A modal over the app (⌘/ and the like): the popover goes rather than
    // sit under it with Escape and focus of its own.
    const mo = new MutationObserver(() => {
      if (modalOpen()) onClose(false);
    });
    mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['aria-modal'] });
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKey, true);
    return () => {
      mo.disconnect();
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [anchor, ref, onClose]);

  // Focus leaving the popover closes it, as a menu closes on blur: to
  // anything outside it but the chip (which toggles it itself), or out of the
  // window. Looked at once the move has settled, for two that are not the
  // user's: the focused control went away (a button disabled under the
  // pointer), and focus the app placed on its own -- the terminal of a task
  // just selected takes focus a frame later (focusOnItsOwn, focusAreas.ts),
  // which "Change Base…" on another task's row would otherwise lose to.
  const onBlur = (e: React.FocusEvent<HTMLDivElement>) => {
    const to = e.relatedTarget;
    if (to instanceof Node && (ref.current?.contains(to) || anchor.current?.contains(to))) return;
    window.setTimeout(() => {
      const el = ref.current;
      if (!el) return;
      const at = document.activeElement;
      if (at && (el.contains(at) || anchor.current?.contains(at))) return;
      if (!document.hasFocus()) onClose(false);
      else if (at === null || at === document.body || at.hasAttribute(AUTO_FOCUS_ATTR)) focusEntry(el);
      else onClose(false);
    }, 0);
  };

  // Tab and Shift+Tab go round the popover's own controls.
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Tab' || e.ctrlKey || e.metaKey || e.altKey) return;
    const stops = Array.from(
      ref.current?.querySelectorAll<HTMLElement>(
        'input:not([disabled]):not([tabindex="-1"]), button:not([disabled]):not([tabindex="-1"])',
      ) ?? [],
    );
    if (stops.length === 0) return;
    const at = stops.indexOf(document.activeElement as HTMLElement);
    const next = e.shiftKey ? (at <= 0 ? stops.length - 1 : at - 1) : at >= stops.length - 1 ? 0 : at + 1;
    e.preventDefault();
    stops[next]?.focus();
  };

  // Focus goes in once the popover is placed, not on mount: until then it is
  // visibility: hidden, and WebKit will not focus anything under that (as
  // ReviewAnyPr.tsx does; `autoFocus` would run too early). A note with no
  // button takes focus itself, so Escape and focus leaving work the same.
  // The same once the content changes ("Checking for a pull request…"
  // becoming the picker), if focus is on the popover itself, not in a control.
  const placed = place !== null;
  useLayoutEffect(() => {
    const el = ref.current;
    if (placed && el && (!el.contains(document.activeElement) || document.activeElement === el)) focusEntry(el);
  }, [placed, entry, ref]);

  return createPortal(
    <div
      ref={ref}
      className="bp-pop"
      role="dialog"
      aria-label="Change Base"
      // Clicks on its text keep focus inside, so they do not read as leaving.
      tabIndex={-1}
      // The area cycle (focusAreas.ts) leaves plain Tab to the popover.
      data-focus-keeps-tab=""
      style={place ?? { visibility: 'hidden' }}
      onKeyDown={onKeyDown}
      onBlur={onBlur}
    >
      {children}
    </div>,
    document.body,
  );
}
