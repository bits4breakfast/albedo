/**
 * Everything Albedo keeps in localStorage: the keys, and one way to read and
 * write them.
 *
 * Only per-machine view preferences live here -- widths, which tab, which
 * notice was waved away -- the composer's unsent drafts and held messages,
 * comments on a waiting plan, and the Review Guide's cache and Reviewed
 * marks. Anything that has to survive
 * a reinstall or be reprocessed belongs in SQLite. Every key is listed below, so this file is
 * the whole answer to "what does the app remember outside the database".
 *
 * THE STORED STRINGS ARE A FORMAT. Users already have these values on disk,
 * so a codec may learn to read more, never to read less: numbers stay plain
 * strings, booleans stay '1'/'0', id lists stay JSON arrays. Change an
 * encoding and existing settings silently fall back to their defaults.
 *
 * Every access is wrapped: a locked-down WebView throws on `localStorage`
 * rather than returning null, and no remembered preference is worth an error.
 */

import { useEffect, useState, useSyncExternalStore } from 'react';
import type { Dispatch, SetStateAction } from 'react';

export const KEYS = {
  // The frame (App.tsx and its hooks in ui/app/).
  sidebarWidth: 'albedo.shell.sidebarWidth',
  /** The task list drawn as the rail of group counts (#266). Absent means expanded. */
  taskListCollapsed: 'albedo.shell.taskListCollapsed',
  /** The task list's tab: Building or Reviewing (#287). Absent means Building. */
  taskListTab: 'albedo.shell.taskListTab',
  paneMode: 'albedo.shell.paneMode',
  splitRatio: 'albedo.shell.splitRatio',
  orientation: 'albedo.shell.orientation',
  selectedTask: 'albedo.shell.selectedTask',
  activeProject: 'albedo.shell.activeProject',
  /** Where each project tab was last left: a task, or the project view (app/useSelection.ts owns the shape). */
  projectPlaces: 'albedo.shell.projectPlaces',
  /** The reading pane's tab in the project view. Tasks keep theirs in taskTabs. */
  rightTab: 'albedo.shell.rightTab',
  /** The reading pane's tab, per task (app/useTaskTabs.ts owns the shape, #314). */
  taskTabs: 'albedo.shell.taskTabs',
  filesPinned: 'albedo.shell.filesPinned',
  filesWidth: 'albedo.shell.filesWidth',
  shellOpen: 'albedo.shell.shellDrawerOpen',
  shellHeight: 'albedo.shell.shellDrawerHeight',
  dismissedNotices: 'albedo.shell.dismissedNotices',
  /** The shell owns this one's shape; the projects manager reads and unhides. */
  hiddenProjects: 'albedo.shell.hiddenProjects',
  projectOrder: 'albedo.shell.projectOrder',
  theme: 'albedo.shell.theme',
  zoom: 'albedo.zoom',
  /** The new-task dialog's default project. */
  lastProjectId: 'albedo.worktree.lastProjectId',
  touchedMode: 'albedo.touched.mode',
  /**
   * The Files pane's view, once remembered. No longer read or written (#335):
   * the view is per task, for the run (ui/filesView.ts). Kept so the name is not reused.
   */
  touchedView: 'albedo.touched.view',
  /** The editor's "PHPantom isn't installed" notice was dismissed (editor/phpantomNotice.ts). */
  phpantomMissingDismissed: 'albedo.editor.phpantomMissingDismissed',
  composerPx: 'albedo.composerPx',
  /** Unsent composer drafts, one per task (transcript/drafts.ts owns the shape). */
  composerDrafts: 'albedo.composerDrafts',
  /** Comments on a waiting plan, per prompt, not sent yet (transcript/planComments.ts owns the shape, #272). */
  planComments: 'albedo.planComments',
  /** Messages held back while offline, per task (transcript/outbox.ts owns the shape). */
  composerOutbox: 'albedo.composerOutbox',
  /** A PR's failing checks waiting to go with the next message, per task (ui/transcript/ciFailure.ts owns the shape, #280). */
  queuedCiFailures: 'albedo.composerCiFailures',
  /** Triggers' watch over each task's PR, and their cards waiting on you (triggers/store.ts owns the shape, #448). */
  triggers: 'albedo.triggers',
  /** What sessions asked for through Albedo's MCP server (ui/requestQueue.ts owns the shape). */
  requestQueue: 'albedo.requests',
  /** Absent means on. */
  notifications: 'albedo.notifications',
  /**
   * "Notify About PRs: Checks and Reviews" (ui/ciNotice.ts, ui/reviewNotice.ts).
   * The key predates reviews (#180) and is kept so the choice survives.
   * Absent means on.
   */
  ciNotifications: 'albedo.notifications.ci',
  /** "Keep the Mac Awake While Tasks Run" (ui/keepAwake.ts, #283). Absent means on. */
  keepAwake: 'albedo.keepAwake',
  /** "Group Tool Calls" in the transcript (ui/transcript/groupToolCalls.ts, #358). Absent means on. */
  groupToolCalls: 'albedo.transcript.groupToolCalls',
  commentsIntro: 'albedo.comments.intro',
  /** The build last run here, for What's New (ui/whatsNew.ts owns the shape). */
  whatsNewSeen: 'albedo.whatsNew.seen',
  /** Review Guides, one per task, newest 40 (guide/store.ts owns the shape). */
  reviewGuides: 'albedo.guide.guides',
  /** What the Review Guide has marked Reviewed, per task (guide/store.ts owns the shape). */
  reviewGuideReviewed: 'albedo.guide.reviewed',
  /** When something was last marked Reviewed, per task (guide/store.ts owns the shape, #315). */
  reviewGuideReviewedAt: 'albedo.guide.reviewedAt',
  /** Each review copy's last Update Copy: the heads before and after, and its explanation (guide/sinceReview.ts owns the shape, #352). */
  reviewUpdates: 'albedo.review.updates',
  /** What you saw of each PR you review, keyed by its url (gh/reviewStore.ts owns the shape, #287). */
  reviewSeen: 'albedo.reviews.seen',
  /** Squash and Merge's "Delete the branch on GitHub" choice (ui/MergeDialog.tsx, #236). Absent means on. */
  mergeDeleteBranch: 'albedo.pr.mergeDeleteBranch',
  /**
   * Create PR's draft-first PRs (#464): which tasks asked for one, whether
   * through "Create PR without Review…", and which PRs Albedo has already
   * marked ready for review (gh/draftReady.ts owns the shape).
   */
  prDraftReady: 'albedo.pr.draftReady',
  /** Per task, the PR last seen open and the merges handled, so a pinned task leaves Pinned once on a merge seen happen (ui/unpinOnMerge.ts owns the shape, #474). */
  pinMergesSeen: 'albedo.pins.mergesSeen',
  /** One per task: the model its session is launched on. */
  taskModel: (taskId: number) => `albedo.taskModel.${taskId}`,
} as const;

export interface Codec<T> {
  /** The stored string as a value, or null when it is not one (reads as the fallback). */
  decode: (raw: string) => T | null;
  /**
   * The string to store. Null removes the key -- for values whose absence
   * already means the default. Undefined leaves whatever is stored alone, for
   * a value not worth remembering.
   */
  encode: (value: T) => string | null | undefined;
}

/** The stored value, or `fallback` when there is none, it does not decode, or storage throws. */
export function readPersisted<T, F = T>(key: string, codec: Codec<T>, fallback: F): T | F {
  try {
    const raw = window.localStorage.getItem(key);
    if (raw === null) return fallback;
    const value = codec.decode(raw);
    return value === null ? fallback : value;
  } catch {
    return fallback;
  }
}

/** Remember a value. Best effort, never throws: it is only lost on restart. */
export function writePersisted<T>(key: string, codec: Codec<T>, value: T): void {
  try {
    const raw = codec.encode(value);
    if (raw === undefined) return;
    if (raw === null) window.localStorage.removeItem(key);
    else window.localStorage.setItem(key, raw);
  } catch {
    /* private mode / quota -- a preference is not worth an error */
  }
}

/**
 * `useState` mirrored to storage: read once at mount, written whenever the
 * value changes (including the first render, as the hand-written effects it
 * replaced did). `codec` must be a module-level constant; a new object every
 * render would rewrite the key every render.
 */
export function usePersisted<T>(
  key: string,
  codec: Codec<T>,
  fallback: T,
): [T, Dispatch<SetStateAction<T>>] {
  const [value, setValue] = useState<T>(() => readPersisted(key, codec, fallback));
  useEffect(() => writePersisted(key, codec, value), [key, codec, value]);
  return [value, setValue];
}

// ---------------------------------------------------------------------------
// Shared codecs
// ---------------------------------------------------------------------------

/** '1' / '0'. Anything else is not a flag. */
export const flagCodec: Codec<boolean> = {
  decode: (raw) => (raw === '1' ? true : raw === '0' ? false : null),
  encode: (value) => (value ? '1' : '0'),
};

/**
 * An id, as `String(id)`. Lenient on purpose, as the readers it replaced were:
 * anything `Number()` makes finite is accepted, which includes ''.
 */
export const idCodec: Codec<number> = {
  decode: (raw) => (Number.isFinite(Number(raw)) ? Number(raw) : null),
  encode: (value) => String(value),
};

/** A JSON array of numbers. Non-numbers inside it are dropped, not fatal. */
export const numberListCodec: Codec<number[]> = {
  decode: (raw) => {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is number => typeof v === 'number') : null;
  },
  encode: (value) => JSON.stringify(value),
};

/** A JSON array of strings. Non-strings inside it are dropped, not fatal. */
export const stringListCodec: Codec<string[]> = {
  decode: (raw) => {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : null;
  },
  encode: (value) => JSON.stringify(value),
};

/** Only 'off' is stored; on removes the key. Anything else reads as on. */
const onOffCodec: Codec<boolean> = {
  decode: (raw) => raw !== 'off',
  encode: (on) => (on ? null : 'off'),
};

/** One of a fixed set of strings; anything else reads as the fallback. */
export function oneOfCodec<T extends string>(values: readonly T[]): Codec<T> {
  return {
    decode: (raw) => ((values as readonly string[]).includes(raw) ? (raw as T) : null),
    encode: (value) => value,
  };
}

// ---------------------------------------------------------------------------
// On/off switches
// ---------------------------------------------------------------------------

/** An on-by-default preference, from {@link persistedSwitch}. */
export interface PersistedSwitch {
  /** The setting. Never throws: no storage reads as on. */
  get: () => boolean;
  /** Remember it, and tell every component showing it. */
  set: (on: boolean) => void;
  subscribe: (cb: () => void) => () => void;
}

/**
 * An on/off preference stored under `key`, on by default: only 'off' is
 * stored, on removes the key -- the format the hand-written copies used.
 *
 * The value is read from storage once and then held, so a component asking
 * on every render costs nothing; `set` drops the held value, so the next read
 * is storage's answer again (a write storage refused still reads as on). The
 * held value belongs to the storage it came from: a different
 * `window.localStorage` (a test's fresh store) is read afresh.
 */
export function persistedSwitch(key: string): PersistedSwitch {
  const listeners = new Set<() => void>();
  let held: { store: unknown; on: boolean } | null = null;
  const get = (): boolean => {
    let store: unknown;
    try {
      store = window.localStorage;
    } catch {
      return true;
    }
    if (held !== null && held.store === store) return held.on;
    const on = readPersisted(key, onOffCodec, true);
    held = { store, on };
    return on;
  };
  const set = (on: boolean): void => {
    writePersisted(key, onOffCodec, on);
    held = null;
    for (const l of [...listeners]) l();
  };
  const subscribe = (cb: () => void): (() => void) => {
    listeners.add(cb);
    return () => {
      listeners.delete(cb);
    };
  };
  return { get, set, subscribe };
}

/** A switch for the component that shows or obeys it: re-rendered when it is set. */
export function usePersistedSwitch(sw: PersistedSwitch): [boolean, (on: boolean) => void] {
  return [useSyncExternalStore(sw.subscribe, sw.get), sw.set];
}
