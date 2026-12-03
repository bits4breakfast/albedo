/**
 * Shared contracts for Albedo.
 *
 * Every module in the app codes against this file. Nothing here may be changed
 * unilaterally by a single feature module -- it is the integration surface
 * between the capture pipeline, the shell, the worktree service and the
 * transcript renderer.
 */

// ---------------------------------------------------------------------------
// Projects
// ---------------------------------------------------------------------------

/**
 * A repository the user works in, and where its worktrees live.
 *
 * Exists so the worktree location is the user's choice rather than a hardcoded
 * `~/agents/<repo>/<slug>` -- an existing layout stays usable instead of having
 * to be migrated to suit the app.
 */
export interface Project {
  id: number;
  /** Display name. Defaults to the repo folder's basename. */
  name: string;
  /** Root folder of the project -- the git repository itself. */
  repoPath: string;
  /** Directory under which this project's worktrees are created. */
  worktreeRoot: string;
  /** Offered as the default base in the new-task dialog. Null = repo HEAD. */
  defaultBaseBranch: string | null;
  /**
   * Prompt handed to `claude` as argv on a task's FIRST spawn, with `{key}`,
   * `{title}` and `{branch}` substituted. Null means no initial prompt, which
   * is the default: prompting an agent the user has just launched is a side
   * effect they did not ask for. Empty string is normalised to null on write,
   * so "unset" has exactly one representation.
   */
  taskPromptTemplate: string | null;
  /**
   * What a queued CI failure carries (#280): `link` (name and link only, the
   * default), `actions` (the failing step and log tail, from GitHub Actions)
   * or `command` (what `ciDetailsCommand` prints).
   */
  ciDetails: CiDetailsMode;
  /**
   * The command the `command` mode runs, through `/bin/sh -c`, in the task's
   * folder. Kept whatever the mode, so switching back loses nothing. The only
   * source of a command run this way (CLAUDE.md, the `ci-details-sh` scope).
   */
  ciDetailsCommand: string | null;
  /**
   * The Review Guide's defaults (#295): glob patterns of files it sets aside,
   * and of files it marks "review carefully" (src/guide/focus.ts). Null is
   * Albedo's starting set; [] is none. A list equal to the starting set is
   * stored as null, so the default has one representation.
   */
  guideSetAside: string[] | null;
  guideCareful: string[] | null;
  createdAt: number;
  archivedAt: number | null;
}

/** See `Project.ciDetails`. Stored as NULL, 'actions' or 'command'. */
export type CiDetailsMode = 'link' | 'actions' | 'command';

/**
 * Write shape for a project.
 *
 * `taskPromptTemplate` is OPTIONAL here while it is required on `Project`:
 * a row always has the column, so a reader must handle the null; but creating
 * a project without an initial prompt is the default and the common case, and
 * making every call site pass an explicit null is ceremony that buys nothing.
 *
 * This is deliberately the opposite of `WindowUsage.cacheReadTokens`, which is
 * required. The rule is: REQUIRED WHERE FORGETTING IS DANGEROUS, OPTIONAL
 * WHERE FORGETTING IS CORRECT. Omitting `cacheReadTokens` silently
 * reintroduces a 38x usage error, so the compiler must insist. Omitting a
 * prompt template does exactly what the user wants, which is nothing.
 */
export type NewProject = Omit<
  Project,
  'id' | 'createdAt' | 'archivedAt' | 'taskPromptTemplate' | 'ciDetails' | 'ciDetailsCommand' | 'guideSetAside' | 'guideCareful'
> & {
  /** Omit, or pass null/'' , for no initial prompt. Normalised on write. */
  taskPromptTemplate?: string | null;
  /** Omit for name and link only (#280). */
  ciDetails?: CiDetailsMode;
  /** Omit, or pass null/'', for none. Normalised on write. */
  ciDetailsCommand?: string | null;
  /** Omit, or pass null, for Albedo's starting set (#295). */
  guideSetAside?: string[] | null;
  guideCareful?: string[] | null;
};

// ---------------------------------------------------------------------------
// Tasks
// ---------------------------------------------------------------------------

/** Lifecycle of a task. Derived from the transcript, never from the pty. */
export type TaskStatus = 'idle' | 'running' | 'blocked' | 'done' | 'archived';

/**
 * What a task is (migration v8).
 *
 *  - `work` -- work on a branch, in a worktree Albedo cut or in the main
 *    checkout switched to that branch. Every task before v8.
 *  - `chat` -- a conversation about the code. Runs in the project's main
 *    checkout exactly as it is: nothing is created, switched or checked out,
 *    and `branch` / `baseBranch` are empty strings. Every spawn tells Claude
 *    not to change the folder (CHAT_SYSTEM_PROMPT in ui/sessionSpawn.ts).
 */
export type TaskKind = 'work' | 'chat';

/**
 * Which API error a session's last turn stopped on (migration v16, #338),
 * sorted from what Claude Code records on the error line
 * (`capture/adapter.ts` `apiErrorOf` is the only code that reads it):
 *
 *  - `stopped`      the response stopped arriving (a stream idle timeout)
 *  - `slept`        the computer went to sleep mid-response
 *  - `offline`      the API server could not be reached
 *  - `overloaded`   the API was overloaded
 *  - `rate-limited` a rate or usage limit was hit
 *  - `signed-out`   the login expired or failed
 *  - `other`        anything else, and any value this build does not know
 */
export type ApiErrorKind = 'stopped' | 'slept' | 'offline' | 'overloaded' | 'rate-limited' | 'signed-out' | 'other';

export interface Task {
  id: number;
  title: string;
  /**
   * Owning project. Nullable for rows created before projects existed and
   * backfilled by migration v2; new tasks always carry one.
   */
  projectId: number | null;
  /** Absolute path to the origin repository (not the worktree). */
  repoPath: string;
  /** Branch the worktree was cut from. Empty for a chat. */
  baseBranch: string;
  /** Branch checked out in the worktree. Empty for a chat. */
  branch: string;
  /** Absolute path to the git worktree this task runs in. */
  worktreePath: string;
  /** Claude Code session id, once a transcript has been matched to the task. */
  sessionId: string | null;
  /**
   * True when ALBEDO created `worktreePath` and may therefore remove it.
   *
   * False for a resumed session, which runs in whatever cwd it originally
   * used -- frequently the user's main checkout. The archive flow cannot tell
   * the two apart from the path alone, and offering `git worktree remove` on
   * the real repo would look entirely reasonable on the way past. So this is
   * required on NewTask rather than defaulted: forgetting it is the dangerous
   * direction, and the caller always knows which kind of task it is creating.
   */
  ownsWorktree: boolean;
  /**
   * True when Albedo cut `branch` for this task (`worktree add -b`), false
   * when the branch already existed (checked out, or a resumed session), null
   * for a task recorded before this was stored. Archive offers to delete the
   * branch only when true; null falls back to the branch's reflog.
   */
  createdBranch: boolean | null;
  /**
   * Work on a branch, or a chat with no branch. Required on NewTask, like
   * `ownsWorktree`: the caller always knows which it is creating.
   */
  kind: TaskKind;
  status: TaskStatus;
  createdAt: number;
  lastActivityAt: number | null;
  /**
   * When the user last had the task open (epoch ms, migration v9). A turn that
   * ended after it is a finish they have not seen, which is what lifts a task
   * with work on it into Ready to Review. Null for a task never opened; every
   * task that existed before v9 counts as seen at the moment it applied.
   */
  seenAt: number | null;
  /**
   * One line on what the task is about, shown beside its title (migration
   * v11, #262). Set by the task's own session through Albedo's MCP server
   * (`set_task_summary`) or by the user in the rename field; the last write
   * wins. One line, trimmed, at most 120 characters. Null: none.
   */
  summary: string | null;
  /**
   * A review task's pull request (migration v13, #287): its URL,
   * `https://github.com/<owner>/<repo>/pull/<number>`. The worktree is on
   * Albedo's local `review/<number>`, cut from the PR's head; the PR is found
   * by this, never by the branch. Null: your own task.
   */
  reviewUrl: string | null;
  /**
   * The session's last main-thread turn stopped on an API error (migration
   * v16, #338): which kind, or null when it did not. Derived from the
   * transcript like `status` (`capture/status.ts` `lastApiError`), and kept
   * only while the task is idle: a new prompt, from anywhere, clears it, and
   * so do Mark as Done and Archive. Puts the task in Stopped on an Error.
   */
  apiError: ApiErrorKind | null;
  /**
   * Claude Code's own text for that error ("API Error: The response stopped
   * arriving. …"), shown in the row's tooltip. Null exactly when `apiError` is.
   * Two flat fields, not one object: a Task is compared field by field on
   * every reload (useTasks `shallowEqual`), and an object read fresh each time
   * would make the row look changed on every transcript append.
   */
  apiErrorText: string | null;
  /**
   * The task this one was spun out of (migration v17, #332): set once, when
   * it was created from a session's approved `request_session` or from Fork
   * Conversation… on that task, and never changed. The source may since be
   * archived or deleted. Null: not spun out.
   */
  spunFromTaskId: number | null;
  /**
   * Pinned to keep it in view (migration v21, #469): its place in the task
   * list's Pinned group, lowest first, or null when it is not pinned. A
   * fraction, so a move writes this one row (`ui/pinned.ts`). Set and moved
   * only by the user; cleared by Mark as Done and Archive.
   */
  pinnedPosition: number | null;
}

export type NewTask = Omit<
  Task,
  | 'id'
  | 'sessionId'
  | 'status'
  | 'createdAt'
  | 'lastActivityAt'
  | 'seenAt'
  | 'summary'
  | 'reviewUrl'
  | 'apiError'
  | 'apiErrorText'
  | 'spunFromTaskId'
  | 'pinnedPosition'
> & {
  /** Set only by opening a pull request for review (#287); absent is your own task. */
  reviewUrl?: string | null;
  /** Set only by a spin-out (#332): an approved request, or Fork Conversation…. */
  spunFromTaskId?: number | null;
};

// ---------------------------------------------------------------------------
// Messages
// ---------------------------------------------------------------------------

/**
 * Role as stored in SQLite. Note this is *not* the raw JSONL `type`: tool calls
 * and tool results are lifted out of assistant/user content blocks into their
 * own rows so that they are individually searchable and renderable.
 */
export type MessageRole = 'user' | 'assistant' | 'system' | 'tool_use' | 'tool_result';

export interface Message {
  id: number;
  /**
   * Null for sessions captured from a plain terminal that no task claims yet.
   * Capture runs regardless of whether the app launched the session, so this is
   * genuinely nullable -- do not substitute a sentinel 0, it collides with a
   * real task id in filters. Backfilled by the watcher on adoption.
   */
  taskId: number | null;
  sessionId: string;
  /**
   * Ordering key. `lineIndex * 100 + blockIndex` WITHIN ONE TRANSCRIPT FILE.
   *
   * FILE-LOCAL, and everything else is not. A resume or a fork starts a new
   * file, so `seq` RESTARTS: one task can contain two runs of seq values that
   * overlap, and a later message can have a LOWER seq than an earlier one.
   *
   * Consequences, both of which have already caused bugs:
   *  - ordering a task-scoped read by `seq` interleaves a resumed session with
   *    the one it resumed (`getMessages` orders task scope by `ts` instead);
   *  - `afterSeq` is only meaningful WITHIN one session. Used task-scoped
   *    after a fork it filters against the old session's numbering and
   *    silently returns pre-fork rows.
   *
   * See src/db/paging.test.ts, which pins both.
   */
  seq: number;
  role: MessageRole;
  /** Set on tool_use / tool_result rows, e.g. "Edit", "Bash". */
  toolName: string | null;
  /** File the tool acted on, when one can be determined. */
  targetPath: string | null;
  /** Plain-text projection used for display and FTS. May be null. */
  body: string | null;
  /** The original JSONL object, verbatim. Never drop this. */
  rawJson: string;
  /**
   * The subagent that produced this row, or null for the main session.
   *
   * Part of a row's identity, not decoration. Claude Code writes a subagent's
   * transcript under the PARENT's `sessionId`, and `seq` is file-local, so
   * (session_id, seq) alone collides between a parent and every subagent it
   * spawned -- and between sibling subagents, which all restart seq at 0. That
   * collision silently discarded 89% of subagent rows until migration 5 made
   * agent_id the third part of the unique key.
   *
   * Same id that `<agent-message from="...">` quotes in the parent transcript,
   * so a handback joins to the transcript it came from.
   */
  agentId: string | null;
  ts: number;
}

/** A row as produced by the adapter, before it has a database id. */
export type ParsedMessage = Omit<Message, 'id' | 'taskId'>;

// ---------------------------------------------------------------------------
// Raw transcript JSONL
// ---------------------------------------------------------------------------

/**
 * The shapes below describe Claude Code's on-disk transcript format as observed
 * on v2.1.x. This is an INTERNAL format with no compatibility contract -- see
 * src/capture/adapter.ts, which is the only module permitted to know about it.
 */
export interface RawLine {
  type: string;
  uuid?: string;
  parentUuid?: string | null;
  sessionId?: string;
  timestamp?: string;
  cwd?: string;
  version?: string;
  gitBranch?: string;
  isSidechain?: boolean;
  message?: RawMessage;
  toolUseResult?: unknown;
  [k: string]: unknown;
}

export interface RawMessage {
  role: 'user' | 'assistant';
  model?: string;
  content: string | RawContentBlock[];
  usage?: RawUsage;
  stop_reason?: string | null;
}

export type RawContentBlock =
  | { type: 'text'; text: string }
  | { type: 'thinking'; thinking: string; signature?: string }
  | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  | { type: 'tool_result'; tool_use_id: string; content: unknown; is_error?: boolean };

export interface RawUsage {
  input_tokens: number;
  output_tokens: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
}

// ---------------------------------------------------------------------------
// Diffs
// ---------------------------------------------------------------------------

export type DiffLineKind = 'add' | 'del' | 'context' | 'meta';

export interface DiffSegment {
  text: string;
  changed: boolean;
}

export interface DiffLine {
  kind: DiffLineKind;
  oldNumber: number | null;
  newNumber: number | null;
  content: string;
  /** Word-level breakdown, present on add/del lines that were paired up. */
  segments?: DiffSegment[];
}

export interface DiffHunk {
  header: string;
  lines: DiffLine[];
}

export interface FileDiff {
  /** Path shown in the header. */
  path: string;
  /** Language id for Shiki, resolved from the file extension. */
  lang: string;
  hunks: DiffHunk[];
}

// ---------------------------------------------------------------------------
// pty bridge
// ---------------------------------------------------------------------------

export interface PtySpawnOptions {
  cwd: string;
  command: string;
  args: string[];
  cols: number;
  rows: number;
  /** Extra environment. ANTHROPIC_API_KEY is always stripped, see pty.rs. */
  env?: Record<string, string>;
}

// ---------------------------------------------------------------------------
// Touched files (M4)
// ---------------------------------------------------------------------------

/** Where the knowledge that a file changed came from. */
export type TouchedSource = 'transcript' | 'git' | 'both';

export interface TouchedFile {
  /** Worktree-relative path. Always relative -- see resolveInWorktree(). */
  path: string;
  /** Number of tool calls in the transcript that targeted this file. */
  editCount: number;
  /** Last time the transcript or git saw this file change. */
  lastTouchedAt: number | null;
  /**
   * The agent can change files outside its edit tool (a Bash `sed`, a
   * generator), so the transcript alone under-reports. `git` means git sees a
   * change the transcript never mentioned.
   */
  source: TouchedSource;
  /** Porcelain status code from `git status`, when git knows about it. */
  gitStatus: string | null;
  /** True once the user saved this file by hand in the built-in editor. */
  handEdited: boolean;
}

// ---------------------------------------------------------------------------
// Opening files (M4)
// ---------------------------------------------------------------------------

export interface OpenFileRequest {
  /** Path as it appeared in the transcript. May be absolute or relative. */
  path: string;
  /** 1-based line to reveal, when the source had one. */
  line?: number | null;
}

// ---------------------------------------------------------------------------
// Reminders (migration v10, issue #156)
// ---------------------------------------------------------------------------

/**
 * Where a reminder is. `pending` and `snoozed` wait for `dueAt`; `fired`
 * shows its card; `sent` and `dismissed` are done.
 */
export type ReminderState = 'pending' | 'snoozed' | 'fired' | 'sent' | 'dismissed';

/** Who set it: the person, or a session through Albedo's MCP (#157). */
export type ReminderAuthor = 'user' | 'session';

/** A note on a task that comes back at its time as a card. Columns: 0010_reminders.sql. */
export interface Reminder {
  id: number;
  /** The task it was set on. May no longer exist. */
  taskId: number;
  projectId: number | null;
  text: string;
  dueAt: number;
  createdAt: number;
  updatedAt: number;
  createdBy: ReminderAuthor;
  /** The task's session and transcript file when it was set. */
  sessionId: string | null;
  transcriptPath: string | null;
  repoPath: string;
  worktreePath: string;
  /** '' for a chat; null on a detached HEAD or when git could not say. */
  branch: string | null;
  headSha: string | null;
  /** The session's own summary, when a session set it. */
  brief: string | null;
  state: ReminderState;
  firedAt: number | null;
  /** The task whose card shows it, once fired. */
  cardTaskId: number | null;
}

// ---------------------------------------------------------------------------
// Previews (migration v18, issue #348)
// ---------------------------------------------------------------------------

/**
 * Where one version stands. `pending` while the session's `show_preview`
 * call waits for the user; then `approved`, `changes` (changes requested),
 * or `cancelled` (Esc in the terminal, Claude Code's timeout, or the session
 * ending before an answer).
 */
export type PreviewOutcome = 'pending' | 'approved' | 'changes' | 'cancelled';

/**
 * One version of an HTML mockup a session showed for approval: a copy taken
 * when the call was made, so it never changes. Columns: 0018_previews.sql.
 */
export interface Preview {
  id: number;
  taskId: number;
  /** The MCP server's id for the call; names its answer file. */
  requestId: string;
  /** Claude Code's id for the call in the transcript, when it gave one. */
  toolUseId: string | null;
  title: string;
  /** 1, 2, ... per task and title. */
  version: number;
  /** The page as it was when the call was made. Model-written: shown sandboxed only. */
  html: string;
  question: string | null;
  /** The session's own one line on what changed since the last version. */
  note: string | null;
  createdAt: number;
  outcome: PreviewOutcome;
  /** The text sent back as the call's result, once answered. */
  answer: string | null;
  answeredAt: number | null;
}
