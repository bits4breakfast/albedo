/**
 * src/capture/index.ts
 *
 * Public surface of the capture module (see docs/ARCHITECTURE.md):
 *
 *   startCapture(): Promise<CaptureHandle>
 *   onCaptureUpdate(cb): () => void
 *   deriveStatus(messages): TaskStatus
 *
 * Nothing outside this directory may import src/capture/adapter.ts: the JSONL
 * format stops here (CLAUDE.md hard rule #1).
 */

export { startCapture, onCaptureUpdate, listDiskSessions, importTranscripts, ingestBehind } from './watcher';

/** Queue text Claude Code put there itself: a notification, another session's message. */
export { isInjectedQueueText } from './adapter';
export type { CaptureHandle, CaptureUpdate, DiskSession } from './watcher';

export { deriveStatus } from './status';

/** An API error line Claude Code wrote (#338); which one a turn stopped on is status.ts's. */
export { apiErrorOf } from './adapter';
export type { ApiErrorLine } from './adapter';

/** Attached images, recovered from a placeholder row's raw line. */
export { imageAt, imagesIn, SEQ_STRIDE } from './adapter';

/** A row's body without the storage cut (`fullBodyOf`). */
export { fullBodyOf } from './adapter';
export type { TranscriptImage } from './adapter';

/** A compaction's boundary and summary, and the notices Claude Code writes. */
export { compactBoundaryOf, compactSummaryOf, isNoticeLine } from './adapter';

/** Turn edges and output tokens, for the transcript's working line. */
export { turnEdgeOf, outputTokensOf } from './adapter';

/** A prompt a person wrote, not one Claude Code or another session put there (#504). */
export { isTypedPrompt } from './adapter';

/** A slash command Claude Code ran itself, recorded as a `system` line. */
export { endsLocalCommand, isLocalCommandLine, isLocalCommandStderr } from './adapter';

/** Input Claude Code wrote itself: a /loop wake-up, its prompt, a harness note (#138). */
export { harnessInputOf } from './adapter';
export type { HarnessInput } from './adapter';

/** A failed tool's error without Claude Code's `<tool_use_error>` wrapper (#387). */
export { toolErrorTextOf } from './adapter';

/** A skill's text, written after the Skill call that loaded it (#150). */
export { skillSourceToolUseIdOf } from './adapter';

/** The claude.ai link a "Remote Control is active" line carries. */
export { remoteControlUrlOf } from './adapter';

/** Work running in the background: shells, agents, monitors, wake-ups, timers. */
export { runningInBackground, nextChangeAt } from './background';
export { isBackgroundNotice } from './adapter';
export type { BackgroundItem, BackgroundKind } from './background';

/** Which task sent a message from another session (`peers.ts`). */
export { peerMessageIdOf } from './adapter';
export { senderTaskOf } from './peers';
export type { CompactBoundary, CompactSummary } from './adapter';

/** Per-session context-window occupancy, for the task list and header. */
export { contextUsage, contextUsageForSessions, contextBands } from './context';
export type { ContextUsage, ContextBands } from './context';

/**
 * Rolling-window token totals across all sessions (usage.ts).
 */
export { windowUsage } from './usage';
export type { WindowUsage } from './usage';

// --- For the shell's startup indicator ------------------------------------
// What is waiting in Claude Code's input queue, per session (in memory).
export { queuedFor, queueSettlesAt, onQueueChange } from './queue';
export type { QueuedEntry } from './queue';

// The permission mode each session was last seen in (in memory).
export { permissionModeFor, loadPermissionMode, onPermissionModeChange } from './permissionMode';
export type { PermissionMode } from './adapter';

// The skills each session can run, for the composer's `/` list (in memory, #349).
export { skillsFor, loadSkills, onSkillsChange } from './skills';
export type { Skill } from './skills';

export { onCaptureProgress } from './watcher';
export type { CaptureProgress } from './watcher';

// Named constants other workstreams may want to display or reason about.
export { RUNNING_WINDOW_MS } from './status';
export { USAGE_WINDOW_MS, WEEK_WINDOW_MS } from './usage';
export type { UsageBreakdown } from './usage';

// The tier table is exported so the shell can label an 'inferred' limit
// honestly rather than presenting a guess as fact.
export { CONTEXT_WINDOW_TIERS, CHARS_PER_TOKEN } from './context';
