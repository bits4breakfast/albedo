/**
 * The header's git unit: `⑂ branch → base`. Its own component so a PR poll
 * re-renders this chip, not the shell around it.
 *
 * A button (#487): it opens a small popover about the base.
 *  - The task has a PR: the PR's base decides. The popover says so and links
 *    to the PR; the base is changed on GitHub, so nothing is picked here.
 *  - A review task: its base is the reviewed PR's, likewise not picked here.
 *  - Otherwise the base picker (BasePicker.tsx).
 * "Change Base…" in the task's ⋯ menu opens the same popover
 * (`requestBasePicker`).
 */

import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { usePrStatus } from '../gh/prStore';
import type { PrStatus } from '../gh/prStatus';
import { openExternal } from '../lib/openUrl';
import type { Task } from '../types';
import BasePicker from './BasePicker';
import { takeBasePickerRequest, useBasePickerRequests } from './basePickerRequests';
import { BranchIcon } from './icons';
import { branchTooltip, mergeTarget, type MergeTarget } from './mergeTarget';
import './basepicker.css';

/** The popover's width, and the least room kept from the window's edges. */
const POP_W = 440;
const EDGE = 12;
const GAP = 6;

export default function BranchChip({ task }: { task: Task }): ReactNode {
  const pr = usePrStatus(task);
  const target = mergeTarget(task, pr);
  const review = !!task.reviewUrl;
  const [open, setOpen] = useState(false);
  const chipRef = useRef<HTMLButtonElement>(null);

  // Another task in the bar: whatever was open was about the last one.
  useEffect(() => setOpen(false), [task.id]);
  // "Change Base…" from a ⋯ menu, for this task.
  const asked = useBasePickerRequests();
  useEffect(() => {
    if (takeBasePickerRequest(task.id)) setOpen(true);
  }, [task.id, asked]);

  const close = useCallback((refocus: boolean) => {
    setOpen(false);
    if (refocus) chipRef.current?.focus();
  }, []);

  return (
    <>
      <button
        ref={chipRef}
        type="button"
        className="main-ident-branch main-ident-chip"
        title={branchTooltip(task.branch, target, pr?.number ?? null, review)}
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
        <BasePopover anchor={chipRef} onClose={close}>
          {popoverBody(task, target, pr, review, close)}
        </BasePopover>
      )}
    </>
  );
}

function popoverBody(
  task: Task,
  target: MergeTarget | null,
  pr: PrStatus | null,
  review: boolean,
  close: (refocus: boolean) => void,
): ReactNode {
  if (target?.from === 'pr' && pr) {
    return (
      <div className="bp-now">
        <p className="bp-para">
          Merges into <span className="bp-mono">{target.base}</span>, the base of PR #{pr.number}. To change it, edit
          the pull request’s base on GitHub; Albedo follows the change at its next check.
        </p>
        {pr.url && (
          <div className="bp-actions">
            <button type="button" className="btn" autoFocus onClick={() => void openExternal(pr.url)}>
              Open PR #{pr.number} on GitHub
            </button>
          </div>
        )}
      </div>
    );
  }
  if (review) {
    const url = task.reviewUrl;
    return (
      <div className="bp-now">
        <p className="bp-para">
          Measured against <span className="bp-mono">{target?.base ?? task.baseBranch}</span>, the base of the pull
          request under review.
        </p>
        {url && (
          <div className="bp-actions">
            <button type="button" className="btn" autoFocus onClick={() => void openExternal(url)}>
              Open the Pull Request on GitHub
            </button>
          </div>
        )}
      </div>
    );
  }
  return <BasePicker task={task} current={target?.base ?? task.baseBranch} onClose={() => close(true)} />;
}

/**
 * The popover under the chip: in a portal, fixed, kept in the window. Escape
 * and a press outside close it; Tab stays inside.
 */
function BasePopover({
  anchor,
  onClose,
  children,
}: {
  anchor: React.RefObject<HTMLButtonElement | null>;
  onClose: (refocus: boolean) => void;
  children: ReactNode;
}): ReactNode {
  const ref = useRef<HTMLDivElement>(null);
  const [place, setPlace] = useState<{ top: number; left: number; width: number; maxHeight: number } | null>(null);

  useLayoutEffect(() => {
    const measure = () => {
      const r = anchor.current?.getBoundingClientRect();
      if (!r) return;
      const width = Math.min(POP_W, window.innerWidth - 2 * EDGE);
      const left = Math.max(EDGE, Math.min(r.left, window.innerWidth - EDGE - width));
      const top = r.bottom + GAP;
      setPlace({ top, left, width, maxHeight: Math.max(160, window.innerHeight - top - EDGE) });
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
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
      // Capture, as the ⋯ menu does, so the editor's own Escape does not also
      // hear it; prevented, since stopping it keeps it from the full-screen
      // guard (escapeKeepsFullscreen.ts), which marks it handled only at the end.
      e.preventDefault();
      e.stopPropagation();
      onClose(true);
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [anchor, onClose]);

  // Tab and Shift+Tab go round the popover's own controls.
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (e.key !== 'Tab' || e.ctrlKey || e.metaKey || e.altKey) return;
    const stops = Array.from(
      ref.current?.querySelectorAll<HTMLElement>('input:not([disabled]), button:not([disabled])') ?? [],
    );
    if (stops.length === 0) return;
    const at = stops.indexOf(document.activeElement as HTMLElement);
    const next = e.shiftKey ? (at <= 0 ? stops.length - 1 : at - 1) : at >= stops.length - 1 ? 0 : at + 1;
    e.preventDefault();
    stops[next]?.focus();
  };

  return createPortal(
    <div
      ref={ref}
      className="bp-pop"
      role="dialog"
      aria-label="Change Base"
      // The area cycle (focusAreas.ts) leaves plain Tab to the popover.
      data-focus-keeps-tab=""
      style={place ?? { visibility: 'hidden' }}
      onKeyDown={onKeyDown}
    >
      {children}
    </div>,
    document.body,
  );
}
