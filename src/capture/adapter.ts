/**
 * src/capture/adapter.ts
 *
 * THE ONLY module in Albedo allowed to know the Claude Code transcript JSONL
 * format (CLAUDE.md hard rule #1). Everything downstream consumes `Message`
 * from src/types.ts. A format change must be a one-file fix, here.
 *
 * Format reference: docs/TRANSCRIPT-FORMAT.md (observed on Claude Code v2.1.x).
 *
 * Invariants this module guarantees to the rest of the app:
 *
 *  - It NEVER throws. Transcripts are read while Claude Code is mid-append, so
 *    a truncated tail line is normal, not exceptional. Bad input yields `[]`.
 *  - `rawJson` is the verbatim original line, on every row produced from it.
 *    It is never re-serialised, because history is reprocessable only if the
 *    original bytes survive (CLAUDE.md hard rule #2).
 *  - `seq = lineIndex * SEQ_STRIDE + blockIndex`, so one JSONL line can expand
 *    into several rows without renumbering anything that came before.
 */

import type { ApiErrorKind, Message, MessageRole, ParsedMessage } from '../types';

// ---------------------------------------------------------------------------
// Tunables
// ---------------------------------------------------------------------------

/**
 * Seq stride per JSONL line. A line expanding into >= SEQ_STRIDE blocks would
 * spill into the next line's range; in practice assistant lines carry fewer
 * than a dozen blocks. A spilled row simply loses the race against the
 * messages_session_seq unique index (INSERT OR IGNORE), it never corrupts
 * ordering of the rows that did land.
 */
export const SEQ_STRIDE = 100;

/**
 * `body` is the FTS / display projection. Tool results can be megabytes (a
 * whole file Read, a huge grep). Truncate the projection; `rawJson` keeps
 * everything, so nothing is actually lost.
 */
export const BODY_MAX_CHARS = 20_000;

const TRUNCATION_MARKER = '\n… [truncated by Albedo; full payload in raw_json]';

/**
 * JSONL line types that become `messages` rows. This is an ALLOWLIST on
 * purpose: Claude Code adds new bookkeeping line types regularly (observed on
 * this machine, beyond what docs/TRANSCRIPT-FORMAT.md lists: `pr-link`,
 * `custom-title`, `agent-name`, `worktree-state`, `relocated`, `cost-state`,
 * `file-history-delta`, `frame-link`, `artifact-autoreact-ledger`,
 * `artifact-comment-monitor`). An allowlist means a new bookkeeping type is
 * ignored by default rather than polluting history.
 *
 * Every type known to be left out, so "why is X missing?" has an answer here:
 * `mode`, `permission-mode`, `atis-latch`, `ai-title`, `custom-title`,
 * `last-prompt`, `bridge-session`, `queue-operation`, `file-history-snapshot`,
 * `file-history-delta`, `agent-name`, `pr-link`, `frame-link`,
 * `worktree-state`, `relocated`, `cost-state`, `artifact-autoreact-ledger`,
 * `artifact-comment-monitor`, `attachment`, `summary`.
 */
const PERSISTED_LINE_TYPES = new Set(['user', 'assistant', 'system']);

/** Input keys that name the file a tool acted on, in priority order. */
const PATH_INPUT_KEYS = ['file_path', 'path', 'notebook_path'] as const;

/** Input keys worth putting on the first line of a tool_use `body`. */
const PRIMARY_INPUT_KEYS = [
  'command',
  'file_path',
  'path',
  'notebook_path',
  'pattern',
  'query',
  'url',
  'skill',
  'description',
] as const;

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Parse one JSONL line into 0..n rows.
 *
 * Standalone use cannot pair a `tool_result` back to its `tool_use` (the call
 * lives on an earlier line), so `toolName` is null on tool_result rows. Use
 * `parseTranscript` for a stream, which carries the pairing map across lines.
 */
export function parseLine(raw: string, lineIndex: number): ParsedMessage[] {
  return parseLineWithContext(raw, lineIndex, new Map());
}

/**
 * A row's whole body: its stored `body` when that is complete, otherwise the
 * same text read again from `raw_json` without the cut. A body longer than
 * BODY_MAX_CHARS is stored cut, which drops the end of anything that has one
 * -- a 38,000-character subagent report lost its closing `</agent-message>`
 * and printed as raw tags under "You" (#126). Anything that parses a body's
 * structure renders from this. Null when the row has no body.
 */
export function fullBodyOf(row: Pick<ParsedMessage, 'body' | 'rawJson' | 'seq'>): string | null {
  if (row.body === null || !row.body.endsWith(TRUNCATION_MARKER)) return row.body;
  const again = parseLineWithContext(row.rawJson, Math.floor(row.seq / SEQ_STRIDE), new Map(), false);
  return again.find((r) => r.seq === row.seq)?.body ?? row.body;
}

/**
 * Parse a chunk of JSONL. `fromLineIndex` is the line index of the FIRST line
 * of `text` within its file, so the watcher can tail from a byte offset and
 * still produce seq values that continue where the previous chunk stopped.
 *
 * `text` must contain only complete lines; the watcher holds back a partial
 * trailing line until the newline arrives. If one slips through anyway it
 * fails to parse and is dropped, which is the correct outcome either way.
 *
 * `file` names the transcript the chunk was read from, when the caller tails
 * one chunk at a time. A tool's result is written once the tool has run,
 * nearly always in a later file event than its call, and pairing within one
 * chunk left most live results with no tool name (#362). With `file`, what
 * the calls said is kept per file across chunks ({@link FILE_PAIRING_MAX_FILES}
 * files, {@link FILE_PAIRING_MAX_CALLS} calls each, least recent out first),
 * and a chunk from line 0 -- a new or rewritten file -- starts it afresh.
 * Without `file`, the text is the whole story and pairs only within itself.
 */
export function parseTranscript(text: string, fromLineIndex = 0, file?: string): ParsedMessage[] {
  const out: ParsedMessage[] = [];
  const pairing: ToolUsePairing = file === undefined ? new Map() : filePairing(file, fromLineIndex === 0);
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line === undefined || line.length === 0) continue;
    const rows = parseLineWithContext(line, fromLineIndex + i, pairing);
    for (const r of rows) out.push(r);
  }
  if (file !== undefined) trimPairing(pairing);
  return out;
}

/** Transcripts whose calls are remembered across chunks. */
export const FILE_PAIRING_MAX_FILES = 64;
/** Calls remembered per transcript, newest kept. */
export const FILE_PAIRING_MAX_CALLS = 2000;
const filePairings = new Map<string, ToolUsePairing>();

function filePairing(file: string, fresh: boolean): ToolUsePairing {
  let pairing = filePairings.get(file);
  filePairings.delete(file);
  if (pairing === undefined || fresh) pairing = new Map();
  filePairings.set(file, pairing);
  while (filePairings.size > FILE_PAIRING_MAX_FILES) {
    const oldest = filePairings.keys().next();
    if (oldest.done === true) break;
    filePairings.delete(oldest.value);
  }
  return pairing;
}

function trimPairing(pairing: ToolUsePairing): void {
  for (const id of pairing.keys()) {
    if (pairing.size <= FILE_PAIRING_MAX_CALLS) return;
    pairing.delete(id);
  }
}

/** For tests: forget every file's calls, as a restart does. */
export function __resetFilePairings(): void {
  filePairings.clear();
}

/**
 * Number of line slots `parseTranscript` consumed from `text`, so the watcher
 * knows which line index the NEXT chunk starts at. A trailing newline does not
 * open a new line; an unterminated final line does count (the watcher never
 * feeds one, but the arithmetic stays correct if it ever does).
 */
export function countLines(text: string): number {
  if (text.length === 0) return 0;
  const parts = text.split('\n');
  const last = parts[parts.length - 1];
  return last === undefined || last.length === 0 ? parts.length - 1 : parts.length;
}

/**
 * Format-aware accessors used by status.ts / usage.ts so that THEY never have
 * to touch the JSONL shape. Not part of the
 * public capture surface re-exported by src/capture/index.ts.
 */

/**
 * The tool-call id a row participates in: `message.content[].id` for a
 * `tool_use` row, `message.content[].tool_use_id` for a `tool_result` row.
 * Null for every other role, and for rows whose raw_json will not parse.
 *
 * A raw line can carry several blocks, so the block is located by seq offset
 * (seq % SEQ_STRIDE is the block index it came from).
 */
export function toolCallIdOf(m: Pick<ParsedMessage, 'role' | 'seq' | 'rawJson'>): string | null {
  if (m.role !== 'tool_use' && m.role !== 'tool_result') return null;
  const line = rowLine(m.rawJson);
  if (!line) return null;
  const blocks = contentBlocksOf(line);
  if (!blocks) return null;
  const block = blocks[m.seq % SEQ_STRIDE];
  if (!isRecord(block)) return null;
  const key = m.role === 'tool_use' ? 'id' : 'tool_use_id';
  const v = block[key];
  return typeof v === 'string' ? v : null;
}

export interface LineUsage {
  inputTokens: number;
  outputTokens: number;
  cacheCreationInputTokens: number;
  cacheReadInputTokens: number;
}

/**
 * `message.usage` off an assistant line. Usage is a property of the LINE, not
 * of the individual block rows it expanded into, so callers must de-duplicate
 * by (sessionId, line index) before summing — see usage.ts.
 *
 * Read defensively: the field set drifts between Claude Code releases.
 */
export function extractUsage(rawJson: string): LineUsage | null {
  // Uncached: the in-memory usage fallbacks scan thousands of rows at once,
  // which would push the visible pane's parses out of the row cache.
  const line = safeParse(rawJson);
  if (!line || line['type'] !== 'assistant') return null;
  const message = line['message'];
  if (!isRecord(message)) return null;
  const usage = message['usage'];
  if (!isRecord(usage)) return null;
  const input = num(usage['input_tokens']);
  const output = num(usage['output_tokens']);
  const cacheCreate = num(usage['cache_creation_input_tokens']);
  const cacheRead = num(usage['cache_read_input_tokens']);
  if (input === 0 && output === 0 && cacheCreate === 0 && cacheRead === 0) return null;
  return {
    inputTokens: input,
    outputTokens: output,
    cacheCreationInputTokens: cacheCreate,
    cacheReadInputTokens: cacheRead,
  };
}

/**
 * JSON paths to the token counters that together make up the tokens occupying
 * the context window on a turn.
 *
 * All three, not just `input_tokens`. Under prompt caching `input_tokens` is
 * typically a handful of tokens -- a real sample from a session holding ~198k
 * of context read `{input_tokens: 2, cache_read_input_tokens: 186919,
 * cache_creation_input_tokens: 10889}`. Using `input_tokens` alone would
 * report an essentially empty context on a nearly full session, which is the
 * obvious wrong implementation of this metric.
 */
export const USAGE_JSON_PATHS = {
  inputTokens: '$.message.usage.input_tokens',
  cacheReadInputTokens: '$.message.usage.cache_read_input_tokens',
  cacheCreationInputTokens: '$.message.usage.cache_creation_input_tokens',
  outputTokens: '$.message.usage.output_tokens',
} as const;

export type UsageField = keyof typeof USAGE_JSON_PATHS;

/** The three counters that together occupy the context window. */
export const CONTEXT_USAGE_FIELDS: readonly UsageField[] = [
  'inputTokens',
  'cacheReadInputTokens',
  'cacheCreationInputTokens',
];

export const CONTEXT_USAGE_JSON_PATHS: readonly string[] = CONTEXT_USAGE_FIELDS.map(
  (f) => USAGE_JSON_PATHS[f],
);

/**
 * SQLite expression reading one usage counter out of a raw_json column, 0 when
 * absent. Single source of truth with extractUsage(): both read
 * USAGE_JSON_PATHS, so a transcript change moves them together.
 */
export function usageSqlExpr(field: UsageField, column = 'raw_json'): string {
  return `COALESCE(json_extract(${column}, '${USAGE_JSON_PATHS[field]}'), 0)`;
}

/** JSON path that exists on exactly the lines carrying a usage record. */
export const USAGE_PRESENCE_JSON_PATH = '$.message.usage';

/**
 * SQLite expression summing CONTEXT_USAGE_JSON_PATHS out of a raw_json column.
 *
 * It exists so an aggregate like "peak context across a session" runs in the
 * database instead of shipping every raw line over the IPC bridge to be
 * parsed. It encodes the same fields `extractUsage()` reads, and lives here
 * for the same reason everything else format-shaped does: when the transcript
 * changes, this file is the only one that has to.
 */
export function contextUsedSqlExpr(column = 'raw_json'): string {
  return CONTEXT_USAGE_FIELDS.map((field) => usageSqlExpr(field, column)).join(' + ');
}

/**
 * Tokens occupying the context window on the turn this usage record describes.
 *
 * OCCUPANCY, not consumption. Valid for a SINGLE turn, where the three
 * counters are disjoint parts of one prompt. Summing this across many turns
 * double-counts cached context once per turn -- see the header of
 * src/capture/usage.ts, which computes window totals a different way on
 * purpose.
 */
export function contextUsedFrom(usage: LineUsage): number {
  return usage.inputTokens + usage.cacheReadInputTokens + usage.cacheCreationInputTokens;
}

/** `message.model` off an assistant line, or null. */
export function modelOf(rawJson: string): string | null {
  const line = rowLine(rawJson);
  if (!line || line['type'] !== 'assistant') return null;
  const message = line['message'];
  if (!isRecord(message)) return null;
  const model = message['model'];
  return typeof model === 'string' && model.length > 0 ? model : null;
}

/** An image a user attached, ready for an `<img src>`. */
export interface TranscriptImage {
  /** `data:` URL, built from the block's base64 payload. */
  src: string;
  mediaType: string;
}

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);

/**
 * The image a row stands for, or null.
 *
 * An image block becomes a `[image]` placeholder row (see blockToRow), and the
 * row keeps the whole line in raw_json -- base64 payload included -- so the
 * picture is recovered here, by the block index encoded in `seq`. Only inline
 * base64 sources of the four web image types are returned: anything else (a
 * URL source, an unknown type) stays a placeholder rather than becoming a
 * request the app never meant to make.
 */
export function imageAt(rawJson: string, seq: number): TranscriptImage | null {
  const line = rowLine(rawJson);
  const message = line?.['message'];
  if (!isRecord(message) || !Array.isArray(message['content'])) return null;
  return imageOf((message['content'] as unknown[])[seq % SEQ_STRIDE]);
}

/**
 * Every image a line carries, in order. A message sent while a turn ran is a
 * `queued_command` attachment, whose images sit in `attachment.prompt` rather
 * than `message.content`, and whose row holds the whole prompt as one body
 * with an `[image]` line per picture -- this is how those are recovered.
 */
export function imagesIn(rawJson: string): TranscriptImage[] {
  const line = rowLine(rawJson);
  if (!line) return [];
  const message = line['message'];
  const att = line['attachment'];
  const blocks = isRecord(message) && Array.isArray(message['content'])
    ? (message['content'] as unknown[])
    : isRecord(att) && Array.isArray(att['prompt'])
      ? (att['prompt'] as unknown[])
      : [];
  const out: TranscriptImage[] = [];
  for (const b of blocks) {
    const img = imageOf(b);
    if (img) out.push(img);
  }
  return out;
}

/** An inline base64 image block of a web type, or null. See {@link imageAt}. */
function imageOf(block: unknown): TranscriptImage | null {
  if (!isRecord(block) || block['type'] !== 'image') return null;
  const source = block['source'];
  if (!isRecord(source) || source['type'] !== 'base64') return null;
  const mediaType = source['media_type'];
  const data = source['data'];
  if (typeof mediaType !== 'string' || !IMAGE_TYPES.has(mediaType)) return null;
  if (typeof data !== 'string' || data.length === 0 || !/^[A-Za-z0-9+/=\s]+$/.test(data.slice(0, 256))) return null;
  return { src: `data:${mediaType};base64,${data}`, mediaType };
}

/**
 * `message.stop_reason` off an assistant line, or null.
 *
 * This is how the transcript says the model HANDED CONTROL BACK rather than
 * merely paused: 'end_turn' / 'stop_sequence' mean the turn is finished,
 * 'tool_use' means it is waiting on a tool. status.ts uses it so a finished
 * task reads `idle` instantly instead of pretending to run for 90 more
 * seconds. Null for anything that is not an assistant line, and for lines
 * where the field is absent (older Claude Code builds, API error lines) --
 * callers must fall back rather than assume 'finished'.
 */
export function stopReasonOf(rawJson: string): string | null {
  return stopReasonIn(rowLine(rawJson));
}

/** {@link stopReasonOf} on a line already parsed (ingest parses its own). */
function stopReasonIn(line: Record<string, unknown> | null): string | null {
  if (!line || line['type'] !== 'assistant') return null;
  const message = line['message'];
  if (!isRecord(message)) return null;
  const reason = message['stop_reason'];
  return typeof reason === 'string' && reason.length > 0 ? reason : null;
}

/**
 * stop_reason values meaning the model finished its turn and is waiting on
 * the human. Anything else (notably 'tool_use', 'max_tokens', or absent)
 * leaves the decision to the recency window.
 */
export const TURN_ENDING_STOP_REASONS: ReadonlySet<string> = new Set([
  'end_turn',
  'stop_sequence',
]);

/** An API error line, as {@link apiErrorOf} reads it. */
export interface ApiErrorLine {
  kind: ApiErrorKind;
  /** Claude Code's own text ("API Error: The response stopped arriving. …"). */
  text: string;
}

/**
 * The API error an assistant line records, or null for any other line (#338).
 *
 * Claude Code writes a failed request into the transcript as an assistant
 * line of its own: `isApiErrorMessage: true`, model `<synthetic>`, one text
 * block with what it shows in the terminal, `error` (the class:
 * `server_error`, `rate_limit`, `authentication_failed`, `invalid_request`,
 * …) and, on newer builds, `apiError` (the cause: `stream_idle_timeout`,
 * `computer_slept`, `connection_failed`). Measured across this machine's
 * transcripts (2.1.30x-2.1.322), main thread and subagents:
 *
 *   apiError             error                  text
 *   stream_idle_timeout  server_error           API Error: The response stopped arriving. …
 *   computer_slept       server_error           API Error: Your computer went to sleep mid-response. …
 *   connection_failed    server_error           API Error: Can't reach the API server — … (ENOTFOUND)
 *   (none)               server_error           the same two, on older builds
 *   (none)               server_error           API Error: Connection lost while your computer was asleep
 *   (none)               authentication_failed  Login expired · Please run /login
 *   (none)               invalid_request        API Error: … safeguards flagged this message …
 *
 * Overloaded and rate-limit errors did not occur here; they are read from
 * `error: rate_limit` and from the words, which is all there is to go on.
 * Anything not recognised is `other`, never dropped: the row still says the
 * turn stopped on an error.
 */
export function apiErrorOf(rawJson: string): ApiErrorLine | null {
  if (!rawJson.includes('isApiErrorMessage')) return null;
  const line = rowLine(rawJson);
  if (!line || line['type'] !== 'assistant' || line['isApiErrorMessage'] !== true) return null;
  const blocks = contentBlocksOf(line);
  const message = line['message'];
  const text = (
    blocks
      ? blocks.flatMap((b) => (isRecord(b) && b['type'] === 'text' && typeof b['text'] === 'string' ? [b['text']] : [])).join('\n')
      : isRecord(message) && typeof message['content'] === 'string'
        ? message['content']
        : ''
  ).trim();
  return { kind: apiErrorKindOf(stringOr(line['apiError'], ''), stringOr(line['error'], ''), text), text };
}

function apiErrorKindOf(cause: string, error: string, text: string): ApiErrorKind {
  if (cause === 'stream_idle_timeout' || /response stopped arriving/i.test(text)) return 'stopped';
  if (cause === 'computer_slept' || /computer (?:went to sleep|was asleep)/i.test(text)) return 'slept';
  if (cause === 'connection_failed' || /reach the API server/i.test(text)) return 'offline';
  if (error === 'authentication_failed' || /\/login\b/.test(text)) return 'signed-out';
  if (error === 'rate_limit' || /rate.?limit|usage limit/i.test(text)) return 'rate-limited';
  if (cause === 'overloaded' || /overloaded|\b529\b/i.test(text)) return 'overloaded';
  return 'other';
}

/**
 * True for the line that closes a slash command Claude Code ran itself, with
 * no model turn -- `/clear`, `/model`. Without it the command's envelope, a
 * `user` row, reads as a prompt in flight and the task as `running` for the
 * whole recency window.
 *
 * Two shapes, both written by Claude Code 2.1.302: a `system` line with
 * subtype 'local_command' (`/clear`), and a `user` line whose content opens
 * with `<local-command-stdout>` (`/model`).
 */
export function endsLocalCommand(rawJson: string): boolean {
  const line = rowLine(rawJson);
  if (!line) return false;
  if (line['type'] === 'system') return line['subtype'] === 'local_command';
  if (line['type'] !== 'user') return false;
  const message = line['message'];
  if (!isRecord(message)) return false;
  const content = message['content'];
  return typeof content === 'string' && content.trimStart().startsWith('<local-command-stdout>');
}

/**
 * True for a stored `user` row carrying what a local command printed to
 * stderr: how a `/compact` that throws ends ("No messages to compact",
 * "Error during compaction"; Claude Code 2.1.323). Kept apart from
 * `endsLocalCommand`, which the turn and queue rules read: only the echo of
 * a command Albedo sent (ui/transcript/commandEcho.ts) uses this.
 */
export function isLocalCommandStderr(m: { role: string; body: string | null }): boolean {
  return m.role === 'user' && (m.body ?? '').trimStart().startsWith('<local-command-stderr>');
}

/**
 * True for a `system` line recording a slash command Claude Code ran itself:
 * the command's envelope (`<command-name>/remote-control</command-name>…`),
 * or its `<local-command-stdout>` (empty for most). Both are stored as
 * `system` rows, so without this the pane printed the envelope under "Sys",
 * and the "sending" echo of the command never cleared: no `user` row follows.
 *
 * Measured on Claude Code 2.1.288-2.1.312 for `/remote-control` (`/rc`),
 * `/rename`, `/resume`, `/context` and `/login`: two lines with the same
 * timestamp, command first. `/clear`, `/model`, `/compact` and `/mcp` were
 * seen only as `user` lines (as was one `/remote-control`), which the pane
 * reads as user rows already. The content is the same envelope either way.
 */
export function isLocalCommandLine(rawJson: string): boolean {
  const line = rowLine(rawJson);
  return line !== null && line['type'] === 'system' && line['subtype'] === 'local_command';
}

/**
 * Messages between sessions, and how the two ends find each other.
 *
 * The receiving line carries `origin: { kind: "peer", msg_id, name, ... }`.
 * The sender's transcript has a `SendMessage` tool_result whose text is JSON
 * holding the same `msg_id` (measured on Claude Code 2.1.3xx). That pair is
 * what says which session sent a message; the sender's name is only a label
 * and can be renamed or shared.
 */
export const SEND_MESSAGE_TOOL = 'SendMessage';

/** `origin.msg_id` of a line another session sent. Null for anything else. */
export function peerMessageIdOf(rawJson: string): string | null {
  const origin = rowLine(rawJson)?.['origin'];
  if (!isRecord(origin) || origin['kind'] !== 'peer') return null;
  const id = origin['msg_id'];
  return typeof id === 'string' && id.length > 0 ? id : null;
}

/** The `msg_id` a `SendMessage` tool_result reports as delivered. */
export function sentMessageIdOf(rawJson: string): string | null {
  const message = rowLine(rawJson)?.['message'];
  const content = isRecord(message) ? message['content'] : null;
  if (!Array.isArray(content)) return null;
  for (const block of content) {
    if (!isRecord(block) || block['type'] !== 'tool_result') continue;
    const inner = block['content'];
    const texts =
      typeof inner === 'string'
        ? [inner]
        : Array.isArray(inner)
          ? inner.flatMap((b) => (isRecord(b) && typeof b['text'] === 'string' ? [b['text']] : []))
          : [];
    for (const text of texts) {
      const id = safeParse(text)?.['msg_id'];
      if (typeof id === 'string' && id.length > 0) return id;
    }
  }
  return null;
}

/**
 * `isMeta` -- a line Claude Code adds beside a command or a prompt (the
 * "run directly in Claude Code" caveat), never something anyone typed.
 */
export function isMetaLine(rawJson: string): boolean {
  return rowLine(rawJson)?.['isMeta'] === true;
}

/**
 * SQLite predicate: the row's raw line is not an `isMeta` line. Claude Code
 * writes compact JSON, and a `"isMeta":true` inside a string is escaped, so
 * the substring occurs only as the key.
 */
export function notMetaSqlPredicate(column = 'raw_json'): string {
  return `instr(${column}, '"isMeta":true') = 0`;
}

/**
 * Input Claude Code wrote itself, for the model, that is nobody's message
 * (#138). The `user` lines stay `user` rows, so status, the queue and the
 * turn edges read them as they always have; this only says who wrote them.
 *
 *  - `wakeup`: the `system` line `subtype: "scheduled_task_fire"` ("Claude
 *    resuming /loop wakeup (…) · N no-op ticks since …"), written as a
 *    `/loop` wake-up fires.
 *  - `scheduled-prompt`: the loop's stored prompt, re-sent in full on every
 *    wake-up: `isMeta`, `promptSource: "system"`, `turnOrigin: "scheduled"`.
 *  - `note`: an `isMeta` `user` line with no `origin`, string content, and no
 *    `promptSource` other than `"system"` -- a note the harness gives the
 *    model: "[2 prior /loop wakeups found nothing actionable; loop is
 *    healthy.]" between a wake-up and its prompt, "[handback-send-enforce]
 *    Your report has not been delivered…" in a subagent, "[Your previous
 *    response had no visible output…]", "Skill /review is already loaded
 *    above…", "[Cross-session idle notice] …". Not an envelope (`<…`, which
 *    the envelope parser already draws as the harness's), and not an
 *    image's `[Image…` note, which belongs with the picture.
 *
 * By shape, not text, so a reworded note is still caught. Unchanged: a
 * skill's body (content is an array of blocks; `skillSourceToolUseIdOf`
 * links it to its Skill call), a message from another
 * session or a coordinator, and a task notification (each has `origin`).
 *
 * Measured over the transcripts on this machine, Claude Code 2.1.27x-2.1.31x:
 * 17 scheduled prompts, all with `promptSource: "system"`; 5 loop notes, each
 * the child of a `scheduled_task_fire` line; 14 hand-back reminders, all in
 * subagent transcripts.
 */
export type HarnessInput = 'wakeup' | 'scheduled-prompt' | 'note';

export function harnessInputOf(rawJson: string): HarnessInput | null {
  // Cheap pre-filter: nearly every row is neither.
  if (!rawJson.includes('isMeta') && !rawJson.includes('scheduled_task_fire')) return null;
  const line = rowLine(rawJson);
  if (!line) return null;
  if (line['type'] === 'system') return line['subtype'] === 'scheduled_task_fire' ? 'wakeup' : null;
  if (line['type'] !== 'user' || line['isMeta'] !== true || line['origin'] !== undefined) return null;
  const source = line['promptSource'];
  if (source !== undefined && source !== 'system') return null;
  const message = line['message'];
  const content = isRecord(message) ? message['content'] : null;
  if (typeof content !== 'string') return null;
  if (line['turnOrigin'] === 'scheduled') return 'scheduled-prompt';
  const text = content.trimStart();
  if (text === '' || text.startsWith('<') || text.startsWith('[Image')) return null;
  // Another session's message always carried `origin` here; its frame is
  // checked too, so one without it never loses its sender.
  if (/<(agent-message|cross-session-message)\b/.test(text)) return null;
  return 'note';
}

/**
 * The `Skill` tool call whose instructions this line carries, or null (#150).
 *
 * When Claude calls the Skill tool, Claude Code answers "Launching skill:
 * <name>" as the tool's result, then writes the skill's text as a `user` line
 * of its own: `isMeta: true`, `sourceToolUseID: <the tool_use id>`, and
 * `message.content` an array of `text` blocks. A plugin or user skill's text
 * begins "Base directory for this skill: <dir>"; a built-in one's does not,
 * and was drawn as a message from "You".
 *
 * By shape only: the id links the text to its call. A string body with a
 * `sourceToolUseID` ("Skill /x is already loaded above…") is a harness note
 * (`harnessInputOf`), not a skill's text, and a skill the user typed as
 * `/name` writes its text without `sourceToolUseID`.
 *
 * Measured over the transcripts on this machine, Claude Code 2.1.27x-2.1.31x:
 * 83 such lines, every one a single `text` block, 1 in a subagent.
 */
export function skillSourceToolUseIdOf(rawJson: string): string | null {
  // Cheap pre-filter: nearly every row is not one.
  if (!rawJson.includes('sourceToolUseID')) return null;
  const line = rowLine(rawJson);
  if (!line || line['type'] !== 'user' || line['isMeta'] !== true || line['origin'] !== undefined) return null;
  const id = line['sourceToolUseID'];
  if (typeof id !== 'string' || id === '') return null;
  const message = line['message'];
  const content = isRecord(message) ? message['content'] : null;
  if (!Array.isArray(content) || content.length === 0) return null;
  if (!content.every((b) => isRecord(b) && b['type'] === 'text')) return null;
  return id;
}

/**
 * What a compaction's boundary line records about it. Null fields were absent
 * or of a shape this build does not know, and are shown as nothing.
 */
export interface CompactBoundary {
  /** The line's `uuid`; the summary's `parentUuid` names it. */
  uuid: string | null;
  /** `auto` when Claude Code compacted on its own, `manual` for `/compact`. */
  trigger: 'auto' | 'manual' | null;
  /** Tokens in the context when it was compacted. */
  preTokens: number | null;
  /** How long writing the summary took. */
  durationMs: number | null;
}

/**
 * The boundary Claude Code writes when it compacts a session, or null for any
 * other line: `{type: "system", subtype: "compact_boundary", uuid,
 * compactMetadata: {trigger, preTokens, durationMs, …}}`.
 *
 * Measured on Claude Code 2.1.309-2.1.310, across 16 compactions in 13
 * transcripts: the summary line (`compactSummaryOf`) is always the very next
 * line, its `parentUuid` is this line's `uuid`, and its `timestamp` is ~8 ms
 * EARLIER than this one's -- so a read ordered by `ts` puts it first. Every
 * one was `auto`; `manual` is what Claude Code's own `/compact` records.
 */
export function compactBoundaryOf(rawJson: string): CompactBoundary | null {
  if (!rawJson.includes('compact_boundary')) return null;
  const line = rowLine(rawJson);
  if (!line || line['type'] !== 'system' || line['subtype'] !== 'compact_boundary') return null;
  const meta = isRecord(line['compactMetadata']) ? line['compactMetadata'] : {};
  const trigger = meta['trigger'];
  const count = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null);
  return {
    uuid: typeof line['uuid'] === 'string' ? line['uuid'] : null,
    trigger: trigger === 'auto' || trigger === 'manual' ? trigger : null,
    preTokens: count(meta['preTokens']),
    durationMs: count(meta['durationMs']),
  };
}

/** A compaction's summary: the text Claude Code continues from. */
export interface CompactSummary {
  /** The boundary line it follows, by that line's `uuid`. */
  parentUuid: string | null;
  /** The whole summary, read from the line rather than the (truncated) body. */
  text: string;
}

/**
 * The summary written after a compaction boundary, or null for any other
 * line: a `user` line with `isCompactSummary: true` (and
 * `isVisibleInTranscriptOnly`), whose content opens "This session is being
 * continued from a previous conversation…". Nobody typed it, so nothing may
 * treat it as a prompt; `queueFactsIn` already skips it.
 */
export function compactSummaryOf(rawJson: string): CompactSummary | null {
  if (!rawJson.includes('isCompactSummary')) return null;
  const line = rowLine(rawJson);
  if (!line || line['type'] !== 'user' || line['isCompactSummary'] !== true) return null;
  const message = line['message'];
  const text = isRecord(message) ? textOfUnknown(message['content']) : null;
  return {
    parentUuid: typeof line['parentUuid'] === 'string' ? line['parentUuid'] : null,
    text: text ?? '',
  };
}

/**
 * A notice Claude Code writes into the session for the reader, not the model:
 * `{type: "system", subtype: "informational", level, content}`. Not specific
 * to compaction -- across 21 such lines here, 16 sat after a boundary (the
 * "compacted while idle" note, ~450 ms later, with only `attachment` lines
 * between), the rest elsewhere. So it says nothing on its own about what it
 * is: where it sits is the only structural fact, and the caller decides.
 */
export function isNoticeLine(rawJson: string): boolean {
  if (!rawJson.includes('informational')) return false;
  const line = rowLine(rawJson);
  return line?.['type'] === 'system' && line['subtype'] === 'informational';
}

/**
 * Remote Control turning on: `{type: "system", subtype: "bridge_status",
 * content: "/remote-control is active · Continue here, on your phone, or at
 * https://claude.ai/code/session_…", url: "https://claude.ai/code/session_…"}`.
 * Stored as a `system` row; the `bridge-session` lines that follow are
 * bookkeeping and are not.
 *
 * Measured on Claude Code 2.1.282-2.1.316: 10 such lines, all "is active", all
 * with `url`; none on 2.1.317 or later here, where no `/remote-control`
 * was recorded at all (no command envelope either). It says only that it came on in this process, and when (the row's `ts`). A
 * process that comes back with Remote Control already on (a resume) writes no
 * such line: see {@link RemoteSessionFact}.
 */
export const REMOTE_CONTROL_SUBTYPE = 'bridge_status';

/** The session's claude.ai link from a "Remote Control is active" line, else null. */
export function remoteControlUrlOf(rawJson: string): string | null {
  if (!rawJson.includes(REMOTE_CONTROL_SUBTYPE)) return null;
  const line = rowLine(rawJson);
  if (!line || line['type'] !== 'system' || line['subtype'] !== REMOTE_CONTROL_SUBTYPE) return null;
  if (line['isSidechain'] === true) return null;
  const content = typeof line['content'] === 'string' ? line['content'] : '';
  if (!content.includes('is active')) return null;
  const url = line['url'];
  if (typeof url === 'string' && url.trim() !== '') return url.trim();
  // A build that carries the link only in the text.
  return /https?:\/\/\S+/.exec(content)?.[0] ?? null;
}

/**
 * Which claude.ai link the session is reachable at, as Claude Code tells the
 * model: `{type: "attachment", attachment: {type: "remote_session_change",
 * url: "https://claude.ai/code/session_…" | null, commit, pr, …}}`. `url` is
 * the Remote Control link while Remote Control is on, null while it is off.
 *
 * Measured across the transcripts on this machine, Claude Code 2.1.282-2.1.322
 * (201 such lines, 12 sessions with a link): it is written with the first
 * prompt of every `claude` process -- null, or the link when the process came
 * back with Remote Control already on -- and again with the first prompt after
 * the link changes. A session resumed after `/remote-control` was used in it
 * comes back on: every later process in those sessions wrote the link at its
 * first prompt, with no "is active" line and no `/remote-control` anywhere
 * after. Every link matched the session's own "is active" line where there was
 * one. It is an attachment, a bookkeeping line: never stored as a row (a new
 * kind of row is read as the session's last word -- see REGRESSIONS.md), only
 * read as it is ingested (capture/remoteSession.ts).
 */
export interface RemoteSessionFact {
  sessionId: string;
  /** The link while Remote Control is on; null while it is off. */
  url: string | null;
  ts: number;
}

const REMOTE_SESSION_ATTACHMENT = 'remote_session_change';

/** The {@link RemoteSessionFact} a raw line carries, or null. Main thread only. */
export function remoteSessionFactOf(rawLine: string): RemoteSessionFact | null {
  if (!rawLine.includes(`"${REMOTE_SESSION_ATTACHMENT}"`)) return null;
  const line = safeParse(rawLine);
  if (!line || line['type'] !== 'attachment' || line['isSidechain'] === true) return null;
  const att = line['attachment'];
  if (!isRecord(att) || att['type'] !== REMOTE_SESSION_ATTACHMENT) return null;
  const sessionId = stringOr(line['sessionId'], '');
  if (sessionId === '') return null;
  const url = typeof att['url'] === 'string' && att['url'].trim() !== '' ? att['url'].trim() : null;
  return { sessionId, url, ts: parseTs(line['timestamp']) };
}

/** Every {@link RemoteSessionFact} in a chunk, in file order. */
export function remoteSessionFactsIn(text: string): RemoteSessionFact[] {
  const out: RemoteSessionFact[] = [];
  if (!text.includes(`"${REMOTE_SESSION_ATTACHMENT}"`)) return out;
  for (const line of text.split('\n')) {
    const fact = line.length === 0 ? null : remoteSessionFactOf(line);
    if (fact) out.push(fact);
  }
  return out;
}

// ---------------------------------------------------------------------------
// The skills a session can run (#349)
// ---------------------------------------------------------------------------

/**
 * The skills Claude Code tells the model about, as it tells it:
 * `{type: "attachment", attachment: {type: "skill_listing", content, names,
 * skillCount, isInitial, digests}}`.
 *
 *  - `names` is the skills' names, in the listing's order; a plugin's carry
 *    its prefix (`plugin:skill`).
 *  - `content` is one item per skill, `- name: description`, and
 *    `- name (alias): description` for a plugin skill also known by another
 *    name. A description may be missing (`- name`), may hold ": " and " - ",
 *    and may run over several lines. So an item is found by its name from
 *    `names`, never by splitting on ": ".
 *  - `isInitial: true` is the whole list. `false` is a delta: only the skills
 *    added or changed since, never the rest.
 *
 * Measured on this machine, Claude Code 2.1.291-2.1.322 (240 listings in 135
 * main transcripts, none on a sidechain; subagent files carry their own,
 * `isSidechain: true`): every `isInitial: true` listing is complete --
 * `skillCount` equals `names`, and a later one in the same file restates
 * every skill still there (54, then 42 after a resume: the dropped twelve
 * are gone). Every `isInitial: false` one is small (1 to 18 skills) and
 * follows a full one of 30-65; 16 of 45 share no name with what came before
 * (new skills: a plugin installed mid-session), and of the names a delta
 * repeats, 55 come with a changed description and 32 unchanged. Nothing
 * says a skill was removed short of the next full listing. A full listing is
 * written with the first prompt of each `claude` process (and after a
 * compaction), so a session that has sent nothing has none yet.
 *
 * An attachment, a bookkeeping line: never stored as a row, only read as it
 * is ingested, or from the file on demand (capture/skills.ts).
 */
export interface SkillListing {
  sessionId: string;
  /** The line's own id, so the same line read twice is applied once. */
  uuid: string;
  ts: number;
  /** The whole list; false for a delta of added or changed skills. */
  initial: boolean;
  skills: { name: string; description: string }[];
}

const SKILL_LISTING_ATTACHMENT = 'skill_listing';

/** The {@link SkillListing} a raw line carries, or null. Main-session lines only. */
export function skillListingOf(rawLine: string): SkillListing | null {
  if (!rawLine.includes(`"${SKILL_LISTING_ATTACHMENT}"`)) return null;
  const line = safeParse(rawLine);
  if (!line || line['type'] !== 'attachment' || line['isSidechain'] === true) return null;
  const att = line['attachment'];
  if (!isRecord(att) || att['type'] !== SKILL_LISTING_ATTACHMENT) return null;
  const sessionId = stringOr(line['sessionId'], '');
  if (sessionId === '') return null;
  const names = Array.isArray(att['names'])
    ? att['names'].filter((n): n is string => typeof n === 'string' && n.trim() !== '')
    : [];
  const content = typeof att['content'] === 'string' ? att['content'] : '';
  const ts = parseTs(line['timestamp']);
  return {
    sessionId,
    uuid: stringOr(line['uuid'], '') || `${sessionId}@${ts}`,
    ts,
    initial: att['isInitial'] !== false,
    skills: skillItemsOf(content, names),
  };
}

/** Every {@link SkillListing} in a chunk, in file order. */
export function skillListingsIn(text: string): SkillListing[] {
  const out: SkillListing[] = [];
  if (!text.includes(`"${SKILL_LISTING_ATTACHMENT}"`)) return out;
  for (const line of text.split('\n')) {
    const listing = line.length === 0 ? null : skillListingOf(line);
    if (listing) out.push(listing);
  }
  return out;
}

/**
 * Pair each name with its item in `content`. An item starts a line with
 * "- " and a name, followed by ":", " (" or the line's end; the longest
 * name wins, so `review` never claims `review-pr`'s line. Every other line
 * continues the item above it.
 */
function skillItemsOf(content: string, names: readonly string[]): { name: string; description: string }[] {
  const unique = [...new Set(names)];
  const byLength = [...unique].sort((a, b) => b.length - a.length);
  const found = new Map<string, string[]>();
  let current: string[] | null = null;
  for (const raw of content.split('\n')) {
    const name = raw.startsWith('- ') ? byLength.find((n) => !found.has(n) && itemStartsWith(raw, n)) : undefined;
    if (name !== undefined) {
      let rest = raw.slice(2 + name.length);
      if (rest.startsWith(' (')) {
        const close = rest.indexOf(')');
        rest = close < 0 ? '' : rest.slice(close + 1);
      }
      if (rest.startsWith(':')) rest = rest.slice(1);
      current = [rest.trim()];
      found.set(name, current);
    } else if (current) {
      current.push(raw.trim());
    }
  }
  return unique.map((name) => ({
    name,
    description: (found.get(name) ?? [])
      .filter((part) => part !== '')
      .join('\n')
      .trim(),
  }));
}

function itemStartsWith(line: string, name: string): boolean {
  if (!line.startsWith(name, 2)) return false;
  const next = line.slice(2 + name.length, 4 + name.length);
  return next === '' || next.startsWith(':') || next === ' (';
}

/**
 * SQLite predicate preselecting rows that may be a Remote Control line, so a
 * lookup parses a handful of rows instead of a session. `instr`, not LIKE: the
 * needle's `_` would be a wildcard. Confirm each hit with `remoteControlUrlOf`.
 */
export function remoteControlSqlPredicate(column = 'raw_json'): string {
  return `instr(${column}, '"subtype":"${REMOTE_CONTROL_SUBTYPE}"') > 0`;
}

// ---------------------------------------------------------------------------
// Work running in the background (#122)
// ---------------------------------------------------------------------------

/**
 * What runs outside the turn, as the transcript shows it. Measured across the
 * transcripts on this machine, Claude Code 2.1.278-2.1.312 (2.1.312
 * installed):
 *
 *  - **Start.** A call, then its result, which is what says it went to the
 *    background:
 *    - `Bash`: the result's `toolUseResult.backgroundTaskId` -- 86 with
 *      `run_in_background: true`, and 7 more moved there by their timeout,
 *      with no flag on the call.
 *    - `Agent` (`Task` before): `toolUseResult.isAsync: true`, task id
 *      `agentId` -- 63 with `run_in_background`, 334 async by default.
 *    - `Monitor`: `toolUseResult.taskId` and `timeoutMs` (6, all 30 min).
 *    - `ScheduleWakeup`: `toolUseResult.scheduledFor`, epoch ms (23).
 *    - `CronCreate` (#443, 3 calls in 2 transcripts, Claude Code 2.1.325-2.1.327):
 *      input `{ cron: "13,43 * * * *", recurring, prompt }`, the cron 5-field
 *      in LOCAL time; result `{ id, humanSchedule, recurring, durable: false,
 *      nextFireAt }`, `nextFireAt` epoch ms, fractional. Its text: "Scheduled
 *      recurring job 4e553b62 (13,43 * * * *). Next run: Nov 18 11:18am.
 *      Session-only (not written to disk, dies when Claude exits).
 *      Auto-expires after 7 days. Use CronDelete to cancel sooner."
 *      `nextFireAt` is NOT on the cron's minute. When each run comes --
 *      measured on 2.1.327 (the runs above, and its scheduler read by a
 *      reviewer), and Claude Code may change it -- is computed from `from`,
 *      the job's creation for the first run and the actual time of the run
 *      before for every later one:
 *        - `a` the cron's next slot after `from`, `r` the gap from `a` to the
 *          slot after it;
 *        - a `*\/N * * * *` cron whose `r` is 5 minutes (`/loop 5m`): `from
 *          + r - 15 s`, off the slot grid, so it drifts with each run;
 *        - any other: `a` plus `min(k * r, 30 min)`, `k` a fraction fixed
 *          per job (from its id, 0 to 0.5).
 *      So the offset after the slot is the same on every run only when the
 *      slots are evenly spaced: `13,43` ran at :17:35 and :47:35 five times
 *      running (+4m35s), `3-59/10` at :57:16, :07:16, … (+4m16s) and,
 *      created again, at :03:30 (+29s); `0 9,13,17 * * 1-5` waits longer
 *      after 17:00 (a 16 h gap) than after 09:00. capture/background.ts
 *      infers `k` from the first run, never from the id.
 *      A one-shot (`recurring: false`, `8 18 17 11 *`) had `nextFireAt`
 *      exactly on its minute, and deletes itself once it fires (tool
 *      description). A recurring one runs until `CronDelete`, or ages out
 *      after 7 days -- deleted only after one last run at or past the mark.
 *      Each run writes a `system` line, subtype `scheduled_task_fire`, with
 *      the job's id as `taskId` and its `cron`, and the prompt as an `isMeta`
 *      user line, within a second of its time -- while the Mac is awake;
 *      none came for the hours it slept. A `/loop` wake-up writes the same
 *      subtype, with a `taskId` too, and `taskKind: "loop"` (11 here,
 *      2.1.309): no CronCreate job, and not read as one.
 *  - **End.** A `<task-notification>` naming the start's `<tool-use-id>` with
 *    a `<status>`: completed, failed, killed or stopped. Of 662, 415 came ONLY
 *    as a `queued_command` attachment (`commandMode: "task-notification"`),
 *    delivered into a running turn with no `user` line; 244 as a `user` line.
 *    The attachments are kept as rows for this (`isBackgroundNoticeLine`).
 *  - **Monitor events are not ends.** Its events carry `<task-id>` and
 *    `<event>`, with no `<status>` and no `<tool-use-id>` (18). It ends with a
 *    status once its script exits (3: `Monitor "…" stream ended`), or at its
 *    timeout, which writes only one more event (2, at 1800 s), so its
 *    deadline is the start plus `timeoutMs`.
 *  - **TaskStop** names the task id (`toolUseResult.task_id`). Stopping a
 *    shell wrote no notification (4 of 4); stopping an agent wrote `killed`.
 *  - **A wake-up** is replaced by the next `ScheduleWakeup` (5 were, before
 *    their time, and none of them fired), and cancelled by one with
 *    `stop: true` (result `stopped: true`). One that fires writes a queue
 *    entry and an `isMeta` user line with its prompt within 5 s of
 *    `scheduledFor` (11 of 23); 7 left nothing near their time, 2 of them
 *    during a running turn. So a wake-up is pending until `scheduledFor` and
 *    gone after it, fired or not.
 *  - **It all dies with the process.** A resumed session reports the old
 *    process's leftovers as `stopped`, by `<task-id>` with no tool-use id
 *    ("didn't finish before the previous session ended").
 *  - **`/clear`** keeps the process, and its work: 3 ends arrived in the NEW
 *    session's transcript, their starts in the old one. `/resume` inside a
 *    running session was never seen with work running: not measured.
 */
export type BackgroundKind = 'shell' | 'agent' | 'monitor' | 'wakeup' | 'timer';

/** What one row says about background work. See {@link backgroundFactsOf}. */
export type BackgroundFact =
  /**
   * A call that may start background work; its result decides whether it
   * did. `schedule` is a timer's: its cron expression (null when the call
   * has none) and whether it runs once.
   */
  | {
      fact: 'call';
      toolUseId: string;
      kind: BackgroundKind;
      description: string;
      schedule: { cron: string | null; once: boolean } | null;
    }
  /**
   * A call's result. `taskId` is set only by a result that went to the
   * background (shell, async agent, monitor); `scheduledFor` by a wake-up.
   */
  | {
      fact: 'result';
      toolUseId: string;
      ok: boolean;
      taskId: string | null;
      scheduledFor: number | null;
      /** A monitor's lifetime, when the result says. */
      timeoutMs: number | null;
      persistent: boolean;
      /** CronCreate's job id (`id`). */
      jobId: string | null;
      /** CronCreate's first run (`nextFireAt`, epoch ms), when the result says. */
      nextFireAt: number | null;
    }
  /** A `<task-notification>` with a status: these are over. */
  | { fact: 'end'; toolUseIds: string[]; taskIds: string[] }
  /** TaskStop's result. */
  | { fact: 'stop'; taskId: string }
  /** `ScheduleWakeup` with `stop: true`: no wake-up is pending any more. */
  | { fact: 'wakeups-stopped' }
  /** A `CronDelete` call; `id` null when its input names none this knows. */
  | { fact: 'timer-deleted'; id: string | null }
  /** A timer's job ran (`scheduled_task_fire` with its `taskId`), at the row's time. */
  | { fact: 'timer-fired'; jobId: string };

/** The tools a background start can come from, by the kind it would be. */
const BACKGROUND_CALL_KINDS: Readonly<Record<string, BackgroundKind>> = {
  Bash: 'shell',
  Agent: 'agent',
  Task: 'agent',
  Monitor: 'monitor',
  ScheduleWakeup: 'wakeup',
  CronCreate: 'timer',
};

/** Longest description kept; the band shows one line of it anyway. */
const BACKGROUND_DESCRIPTION_MAX = 300;

/**
 * Whether a raw line is a `<task-notification>` Claude Code delivered into a
 * running turn as a `queued_command` attachment. Kept as a `system` row with
 * no body, so the transcript draws nothing for it, while the background fold
 * sees the end it carries. Status counts it as activity (status.ts): the
 * turn it came into goes on. Main thread only: a
 * subagent's own notifications end its own work, which is not counted.
 */
export function isBackgroundNoticeLine(line: Record<string, unknown>): boolean {
  if (line['type'] !== 'attachment' || line['isSidechain'] === true) return false;
  const att = line['attachment'];
  if (!isRecord(att) || att['type'] !== 'queued_command') return false;
  const origin = att['origin'];
  const notice = att['commandMode'] === 'task-notification' || (isRecord(origin) && origin['kind'] === 'task-notification');
  return notice && typeof att['prompt'] === 'string' && /^<task-notification>/.test(att['prompt'].trimStart());
}

/** {@link isBackgroundNoticeLine} for a stored row's raw line. */
export function isBackgroundNotice(rawJson: string): boolean {
  if (!rawJson.includes('"queued_command"')) return false;
  const line = rowLine(rawJson);
  return line !== null && isBackgroundNoticeLine(line);
}

/**
 * The background facts a stored row carries: a call, a result, a
 * notification or a stop. Empty for every other row, which is nearly all of
 * them. Which rows count (main thread, since when) is the caller's choice.
 */
export function backgroundFactsOf(m: Pick<Message, 'role' | 'seq' | 'rawJson' | 'toolName'>): BackgroundFact[] {
  if (m.role === 'tool_use') return backgroundCallFacts(m);
  if (m.role === 'tool_result') return backgroundResultFacts(m);
  const fired = timerFiredOf(m);
  if (fired !== null) return [{ fact: 'timer-fired', jobId: fired }];
  const text = notificationTextOf(m);
  if (text === null) return [];
  const out: BackgroundFact[] = [];
  for (const block of text.matchAll(/<task-notification>([\s\S]*?)<\/task-notification>/g)) {
    const body = block[1] ?? '';
    // An event (a monitor's line of output) has no status: it ends nothing.
    if (tagValues(body, 'status').length === 0) continue;
    out.push({ fact: 'end', toolUseIds: tagValues(body, 'tool-use-id'), taskIds: tagValues(body, 'task-id') });
  }
  return out;
}

/**
 * The text of a row that is a `<task-notification>`: a `user` line, or a
 * notification delivered into a running turn ({@link isBackgroundNoticeLine}).
 * Null for every other row, including a prompt that only quotes one.
 */
function notificationTextOf(m: Pick<Message, 'role' | 'rawJson'>): string | null {
  if (m.role !== 'user' && m.role !== 'system') return null;
  if (!m.rawJson.includes('<task-notification>')) return null;
  const line = rowLine(m.rawJson);
  if (!line) return null;
  let text = '';
  if (line['type'] === 'user') text = userTextOf(line);
  else if (isBackgroundNoticeLine(line)) text = String((line['attachment'] as Record<string, unknown>)['prompt']);
  return /^<task-notification>/.test(text.trimStart()) ? text : null;
}

function backgroundCallFacts(m: Pick<Message, 'seq' | 'rawJson' | 'toolName'>): BackgroundFact[] {
  const name = m.toolName ?? '';
  const input = toolInputOf(m);
  if (name === 'CronDelete') {
    const id = [input['id'], input['job_id'], input['jobId']].find((v): v is string => typeof v === 'string' && v !== '');
    return [{ fact: 'timer-deleted', id: id ?? null }];
  }
  const kind = BACKGROUND_CALL_KINDS[name];
  if (kind === undefined) return [];
  const toolUseId = textOf(blockFor(m, 'tool_use')?.['id']);
  if (toolUseId === null) return [];
  // Stopping the loop is no wake-up; its result says what it cancelled.
  if (kind === 'wakeup' && input['stop'] === true) return [];
  const keys = kind === 'wakeup' ? ['reason'] : kind === 'timer' ? ['prompt'] : kind === 'agent' ? ['description'] : ['description', 'command'];
  const raw = keys.map((k) => input[k]).find((v): v is string => typeof v === 'string' && v.trim() !== '') ?? '';
  const description = (raw.trim().split('\n')[0] ?? '').replace(/\s+/g, ' ').slice(0, BACKGROUND_DESCRIPTION_MAX);
  // A timer's schedule. `recurring` left out is the tool's default, recurring.
  const cron = typeof input['cron'] === 'string' && input['cron'].trim() !== '' ? input['cron'].trim() : null;
  const schedule = kind === 'timer' ? { cron, once: input['recurring'] === false } : null;
  return [{ fact: 'call', toolUseId, kind, description, schedule }];
}

function backgroundResultFacts(m: Pick<Message, 'seq' | 'rawJson' | 'toolName'>): BackgroundFact[] {
  const line = rowLine(m.rawJson);
  if (!line) return [];
  const toolUseId = textOf(blockFor(m, 'tool_result')?.['tool_use_id']);
  if (toolUseId === null) return [];
  const ok = !toolResultIsErrorOf(m);
  // TaskStop on a task that is gone fails, and that failure is the proof it
  // is not running (#350): a shell can end before the result that started it
  // is written, or end with a notice this never paired.
  if (!ok) {
    const gone = NO_TASK_FOUND.exec(flattenContent(blockFor(m, 'tool_result')?.['content']).trim());
    if (gone?.[1]) return [{ fact: 'stop', taskId: gone[1] }];
  }
  const r = isRecord(line['toolUseResult']) ? line['toolUseResult'] : {};
  const str = (v: unknown) => (typeof v === 'string' && v !== '' ? v : null);
  const positive = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);
  if (ok && r['stopped'] === true && 'cancelledWakeups' in r) return [{ fact: 'wakeups-stopped' }];
  const stopped = str(r['task_id']);
  if (ok && stopped !== null && 'task_type' in r) return [{ fact: 'stop', taskId: stopped }];
  return [
    {
      fact: 'result',
      toolUseId,
      ok,
      taskId: str(r['backgroundTaskId']) ?? (r['isAsync'] === true ? str(r['agentId']) : null) ?? str(r['taskId']),
      scheduledFor: positive(r['scheduledFor']),
      timeoutMs: positive(r['timeoutMs']),
      persistent: r['persistent'] === true,
      jobId: str(r['id']),
      nextFireAt: positive(r['nextFireAt']),
    },
  ];
}

/**
 * TaskStop's error for a task id that does not exist (any more), measured on
 * 2.1.322: `<tool_use_error>No task found with ID: b6anvlma8</tool_use_error>`.
 */
const NO_TASK_FOUND = /^(?:<tool_use_error>)?No task found with ID: ([A-Za-z0-9_-]+)(?:<\/tool_use_error>)?$/;

/** The trimmed, non-empty values of every `<tag>…</tag>` in an envelope. */
function tagValues(body: string, tag: string): string[] {
  const out: string[] = [];
  for (const m of body.matchAll(new RegExp(`<${tag}>([^<]*)</${tag}>`, 'g'))) {
    const v = (m[1] ?? '').trim();
    if (v !== '') out.push(v);
  }
  return out;
}

const TIMER_FIRE_SUBTYPE = 'scheduled_task_fire';

/**
 * The job id a timer's run line names, or null for every other row. A
 * `/loop` wake-up's line carries a `taskId` too, with `taskKind: "loop"`: it
 * is not a CronCreate job's.
 */
function timerFiredOf(m: Pick<Message, 'role' | 'rawJson'>): string | null {
  if (m.role !== 'system' || !m.rawJson.includes(TIMER_FIRE_SUBTYPE)) return null;
  const line = rowLine(m.rawJson);
  if (!line || line['type'] !== 'system' || line['subtype'] !== TIMER_FIRE_SUBTYPE || line['isSidechain'] === true) return null;
  if (line['taskKind'] === 'loop') return null;
  const id = line['taskId'];
  return typeof id === 'string' && id !== '' ? id : null;
}

/**
 * SQLite predicate for the run lines of timers, over the columns `role` and
 * `raw_json`. Not part of {@link backgroundSqlPredicate}: a `/loop 5m` writes
 * 2,000 of them in a week, which would crowd every start out of that read's
 * newest rows; only the latest few per job are needed (`backgroundRowsSince`,
 * which partitions them by {@link timerFireJobSqlExpr}). Confirm a hit with
 * the parser.
 */
export function timerFireSqlPredicate(): string {
  return `role = 'system' AND instr(raw_json, '"subtype":"${TIMER_FIRE_SUBTYPE}"') > 0`;
}

/** SQLite expression for the job id a run line names, over `raw_json`. */
export function timerFireJobSqlExpr(): string {
  return `json_extract(raw_json, '$.taskId')`;
}

/**
 * SQLite predicate preselecting the rows {@link backgroundFactsOf} may find
 * something in, over the columns `role`, `tool_name` and `raw_json`. A
 * shell's call is preselected only with its flag; one moved to the
 * background by its timeout, an agent async by default and a timer's result
 * are fetched by tool-use id once the other half is found
 * (`backgroundRowsSince`). `instr`, not LIKE. Confirm each hit with the parser.
 */
export function backgroundSqlPredicate(): string {
  const has = (needle: string) => `instr(raw_json, '${needle}') > 0`;
  const resultKeys = [
    '"backgroundTaskId":"',
    '"isAsync":true',
    '"scheduledFor":',
    '"timeoutMs":',
    '"task_type":',
    '"cancelledWakeups":',
    'No task found with ID: ',
  ];
  return `(
    (role = 'tool_use' AND tool_name IN ('Monitor', 'ScheduleWakeup', 'CronCreate', 'CronDelete'))
    OR (role = 'tool_use' AND tool_name IN ('Bash', 'Agent', 'Task') AND ${has('"run_in_background":true')})
    OR (role = 'tool_result' AND (${resultKeys.map(has).join(' OR ')}))
    OR (role IN ('user', 'system') AND ${has('<task-notification>')})
  )`;
}

// ---------------------------------------------------------------------------
// A subagent's runs: what resumes one and what ends one (#139)
// ---------------------------------------------------------------------------

/**
 * Measured on Claude Code 2.1.314, in the PARENT's transcript (a subagent's
 * own file says nothing about how it is seen from outside):
 *
 *  - **Resumed by the session.** `SendMessage` to an agent that had stopped
 *    answers with `toolUseResult` `{ success: true, message: "Resuming agent
 *    …", resumedAgentId: "<agent id>", … }`. One agent here was resumed this
 *    way seven times over two weeks.
 *  - **Stopped.** The `<task-notification>` naming the agent's id in
 *    `<task-id>`, with a `<status>` (as background work ends, above). A plain
 *    completion's summary reads `Agent "<description>" completed`.
 *  - **Stopped, but waiting on its own background work.** Status
 *    `completed`, summary `Agent "<description>" is waiting on its own
 *    background work`, and a `<note>` that it "stopped with background work
 *    of its own still running", may resume on its own when that work reports,
 *    and that "the same task-id notifies again if it does". It did: its own
 *    file went on (a notification from its own monitor, its answer) with no
 *    `SendMessage`, and a new notification followed. Both as a `user` line
 *    (`origin.kind: "task-notification"`, `promptSource: "system"`) and as a
 *    `queued_command` attachment.
 */
export type SubagentMark =
  /** `SendMessage` woke the agent up. */
  | { mark: 'resumed'; agentId: string }
  /** A notification said the agent stopped; `waiting` when only for now. */
  | { mark: 'stopped'; agentId: string; waiting: boolean };

/** The words that tell "stopped for now" from "finished". Summary or note. */
const WAITING_ON_OWN_WORK = /\bis waiting on its own background work\b|\bwith background work of its own still running\b/i;

/**
 * What one row says about a subagent's runs: resumed, or stopped (and
 * whether only for now). Empty for every other row. A notification for a
 * shell or a monitor is read the same way; its id never matches an agent's.
 */
export function subagentMarksOf(m: Pick<Message, 'role' | 'rawJson'>): SubagentMark[] {
  if (m.role === 'tool_result') {
    if (!m.rawJson.includes('"resumedAgentId"')) return [];
    const line = rowLine(m.rawJson);
    const r = line !== null && isRecord(line['toolUseResult']) ? line['toolUseResult'] : null;
    const id = r?.['resumedAgentId'];
    if (r === null || r['success'] === false || typeof id !== 'string' || id === '') return [];
    return [{ mark: 'resumed', agentId: id }];
  }
  const text = notificationTextOf(m);
  if (text === null) return [];
  const out: SubagentMark[] = [];
  for (const block of text.matchAll(/<task-notification>([\s\S]*?)<\/task-notification>/g)) {
    const body = block[1] ?? '';
    const status = tagValues(body, 'status')[0];
    // An event has no status: the agent did not stop.
    if (status === undefined) continue;
    const said = [...tagValues(body, 'summary'), ...tagValues(body, 'note')].join('\n');
    const waiting = status === 'completed' && WAITING_ON_OWN_WORK.test(said);
    for (const agentId of tagValues(body, 'task-id')) out.push({ mark: 'stopped', agentId, waiting });
  }
  return out;
}

/**
 * SQLite predicate preselecting the rows {@link subagentMarksOf} may find
 * something in, over `role` and `raw_json`. `instr`, not LIKE. Confirm each
 * hit with the parser.
 */
export function subagentMarkSqlPredicate(): string {
  return `(
    (role = 'tool_result' AND instr(raw_json, '"resumedAgentId":"') > 0)
    OR (role IN ('user', 'system') AND instr(raw_json, '<task-notification>') > 0)
  )`;
}

// ---------------------------------------------------------------------------
// A subagent's name: the call that started it (#377)
// ---------------------------------------------------------------------------

/**
 * Measured on Claude Code 2.1.28x-2.1.322, in the PARENT's transcript (the
 * subagent's own lines say nothing about the call that started it):
 *
 *  - **The call.** An `Agent` tool_use (`Task` before) whose input carries
 *    `description` -- the short name the terminal shows -- `prompt` and
 *    `subagent_type`.
 *  - **The link.** Its tool_result's `toolUseResult.agentId` is the id the
 *    agent's own lines carry. 470 of 470 results here were async
 *    (`isAsync: true, status: "async_launched"`), written right after the
 *    call. A synchronous one was not seen; it is read the same way if it
 *    carries `agentId`, and is linked only once its result is written.
 */
export const AGENT_TOOL_NAMES: readonly string[] = ['Agent', 'Task'];

/** What a call to start a subagent said about it. */
export interface AgentCall {
  toolUseId: string;
  /** The short name the call gave it. Null when empty. */
  description: string | null;
  /** `general-purpose`, `Explore`, ... Null when absent. */
  subagentType: string | null;
}

/** An `Agent`/`Task` tool_use row's id, description and agent type; null for any other row. */
export function agentCallOf(m: ToolRow & Pick<Message, 'role'>): AgentCall | null {
  if (m.role !== 'tool_use' || !AGENT_TOOL_NAMES.includes(m.toolName ?? '')) return null;
  const toolUseId = toolUseIdOf(m);
  if (toolUseId === null) return null;
  const input = toolInputOf(m);
  const text = (v: unknown) => (typeof v === 'string' && v.trim() !== '' ? v.trim() : null);
  return { toolUseId, description: text(input['description']), subagentType: text(input['subagent_type']) };
}

/** The agent a tool_result row says was started, by the call it answers; null for any other row. */
export function spawnedAgentOf(m: ToolRow & Pick<Message, 'role'>): { toolUseId: string; agentId: string } | null {
  if (m.role !== 'tool_result' || !m.rawJson.includes('"agentId"')) return null;
  const line = rowLine(m.rawJson);
  const r = line !== null && isRecord(line['toolUseResult']) ? line['toolUseResult'] : null;
  const agentId = r?.['agentId'];
  if (typeof agentId !== 'string' || agentId === '') return null;
  const toolUseId = toolUseIdOf(m);
  return toolUseId === null ? null : { toolUseId, agentId };
}

/** SQLite predicate for the rows {@link agentCallOf} reads, over `role` and `tool_name`. */
export function agentCallSqlPredicate(): string {
  return `(role = 'tool_use' AND tool_name IN (${AGENT_TOOL_NAMES.map((n) => `'${n}'`).join(', ')}))`;
}

/**
 * Session-title line types, mapped to the key each carries the title in.
 *
 * These stay OUT of `messages` -- they are bookkeeping, not conversation, and
 * PERSISTED_LINE_TYPES deliberately excludes them. But a browser listing 115
 * past sessions needs a real title rather than the first 60 characters of the
 * first prompt, so the watcher lifts them into `transcript_files.title`.
 *
 * Observed on this machine: 3,149 `ai-title` lines `{type, aiTitle, sessionId}`
 * and 578 `custom-title` lines `{type, customTitle, sessionId}`.
 */
export const TITLE_LINE_KEYS: Readonly<Record<string, string>> = {
  'ai-title': 'aiTitle',
  'custom-title': 'customTitle',
};

/** Title carried by a single line, or null if it is not a title line. */
export function titleOf(rawLine: string): string | null {
  const line = safeParse(rawLine);
  if (!line) return null;
  const type = line['type'];
  if (typeof type !== 'string') return null;
  const key = TITLE_LINE_KEYS[type];
  if (key === undefined) return null;
  const value = line[key];
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Newest title in a chunk, or null if it carries none. Latest wins, whichever
 * of the two line types it came from.
 *
 * Cheap on purpose: a substring test rejects the ~99% of lines that are not
 * title lines before any JSON.parse happens, so scanning for titles does not
 * double the cost of ingesting a chunk.
 */
export function lastTitleIn(text: string): string | null {
  let found: string | null = null;
  for (const line of text.split('\n')) {
    if (line.length === 0) continue;
    if (!line.includes('"aiTitle"') && !line.includes('"customTitle"')) continue;
    const title = titleOf(line);
    if (title !== null) found = title;
  }
  return found;
}

/**
 * One change to Claude Code's input queue: what was typed (or injected) while
 * a turn was running, and what became of it.
 *
 * Claude Code writes these as `queue-operation` lines, in real time:
 *  - `enqueue` carries the text, written the moment Enter is pressed;
 *  - `dequeue` carries nothing and takes the OLDEST entry, when it starts
 *    the next turn with it;
 *  - `remove` carries the text of the entry it takes, when the entry was
 *    folded into the turn already running (`absorbed_mid_turn`) or withdrawn.
 *
 * Measured across 65 transcripts on Claude Code 2.1.303: 1030 enqueues,
 * 571 dequeues, 457 removes. Content was always a string.
 */
export type QueueOperation =
  | { op: 'enqueue'; sessionId: string; text: string; ts: number }
  | { op: 'dequeue'; sessionId: string; ts: number }
  | { op: 'remove'; sessionId: string; text: string; ts: number };

/**
 * The text of a message the person sent while a turn was running, which
 * Claude Code folded into that turn instead of starting a new one. Null for
 * every other attachment.
 *
 * Such a message is written ONLY as a `queued_command` attachment: no `user`
 * line follows it, so without this it never appears in the transcript. A
 * message that starts a new turn instead gets an ordinary `user` line and no
 * attachment, so nothing is shown twice. Only `origin.kind === "human"`: the
 * same attachment also carries task notifications and agent-to-agent
 * messages (measured: 184 human of 488).
 */
export function absorbedPromptText(line: Record<string, unknown>): string | null {
  const att = line['attachment'];
  if (!isRecord(att) || att['type'] !== 'queued_command') return null;
  const origin = att['origin'];
  if (!isRecord(origin) || origin['kind'] !== 'human') return null;
  const text = textOfUnknown(att['prompt']);
  return text && text.trim() !== '' ? text : null;
}

/** The queue operations in a chunk, in order. Same cheap pre-filter as titles. */
export function queueOperationsIn(text: string): QueueOperation[] {
  const out: QueueOperation[] = [];
  for (const line of text.split('\n')) {
    if (line.length === 0 || !line.includes('"queue-operation"')) continue;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (obj.type !== 'queue-operation') continue;
    const sessionId = typeof obj.sessionId === 'string' ? obj.sessionId : '';
    const parsed = typeof obj.timestamp === 'string' ? Date.parse(obj.timestamp) : NaN;
    const ts = Number.isNaN(parsed) ? 0 : parsed;
    const content = typeof obj.content === 'string' ? obj.content : null;
    if (obj.operation === 'enqueue' && content !== null) out.push({ op: 'enqueue', sessionId, text: content, ts });
    else if (obj.operation === 'dequeue') out.push({ op: 'dequeue', sessionId, ts });
    else if (obj.operation === 'remove' && content !== null) out.push({ op: 'remove', sessionId, text: content, ts });
    // Any other operation is unknown: ignored rather than guessed at.
  }
  return out;
}

/**
 * Everything the queue model reconciles against, in file order: the queue's
 * own operations, plus two facts that say what became of entries a `dequeue`
 * did not account for.
 *  - `prompt`: a main-thread `user` line that starts a turn, with its typed
 *    text (what an `enqueue` records). Claude Code does not always write
 *    one `dequeue` per message it takes: seen on 2.1.302 while the API was
 *    unreachable, four enqueues, then one `dequeue` and one `user` line
 *    holding only the newest text. The other three were never sent, and no
 *    line says so.
 *  - `turn-end`: a main-thread assistant line whose stop_reason ends the turn
 *    (TURN_ENDING_STOP_REASONS). A typed entry still waiting when a turn ends
 *    is taken at once (measured: within 3 s in every case on this machine);
 *    one that is not is never coming.
 *  - `turn-stop`: any other line that says the session is back at its
 *    prompt, for the outbox's turn (src/ui/transcript/turn.ts); the queue
 *    ignores it. Claude Code's `system` `turn_duration` line (after every
 *    turn end, interrupts included: 1934 of them in 150 sessions here, after
 *    `end_turn`, `stop_sequence` and `[Request interrupted…]`), the
 *    `[Request interrupted…]` line itself (Esc, or a refused dialog), and
 *    the lines that close a command run without a turn (`endsLocalCommand`,
 *    and `<bash-stdout>` / `<bash-stderr>` for `!` input).
 *  - `turn-step`: proof that a turn is running, whatever started it, for the
 *    outbox's turn too. Claude Code's `api-request` line for a main-thread
 *    call (`querySource` `repl_main_thread`, every 2.1.30x here), written
 *    as the call starts, and a main-thread assistant line that does not
 *    end the turn. A turn Claude Code starts from its own queue begins with
 *    an `isMeta` line, which is no `prompt`: these are its first signs. An
 *    API error line is not one: it says a turn failed.
 *    If a Claude Code version stops writing `api-request` (2.1.278-2.1.299
 *    did not), a queue-started turn shows no sign until its first assistant
 *    line, and a release in that gap types into it: that reopens #61, not
 *    just a delay. Re-check this when the transcript format changes.
 */
export type QueueFact =
  | QueueOperation
  | { op: 'prompt'; sessionId: string; text: string; ts: number }
  | { op: 'turn-end'; sessionId: string; ts: number }
  | { op: 'turn-stop'; sessionId: string; ts: number }
  | { op: 'turn-step'; sessionId: string; ts: number };

/** Text of a `user` line that closes what started without a model turn ending it. */
const STOPPING_PROMPT = /^(?:\[Request interrupted|<local-command-stdout>|<bash-stdout>|<bash-stderr>)/;

/**
 * The queue facts in a chunk, in order. Pre-filtered on substrings that occur
 * only as real keys (a quote inside a JSON string is escaped), so tool results
 * and most other lines are rejected before any JSON.parse.
 */
export function queueFactsIn(text: string): QueueFact[] {
  const out: QueueFact[] = [];
  for (const line of text.split('\n')) {
    if (line.length === 0) continue;
    if (line.includes('"queue-operation"')) {
      out.push(...queueOperationsIn(line));
      continue;
    }
    const prompt = line.includes('"type":"user"') && !line.includes('"tool_use_id"') && !line.includes('"isMeta":true');
    const assistant = line.includes('"type":"assistant"');
    const stopping = line.includes('"subtype":"turn_duration"') || line.includes('"subtype":"local_command"');
    const request = line.includes('"type":"api-request"') && line.includes('"querySource":"repl_main_thread"');
    if (!prompt && !assistant && !stopping && !request) continue;
    const obj = safeParse(line);
    if (!obj || obj['isSidechain'] === true) continue;
    const sessionId = stringOr(obj['sessionId'], '');
    const ts = parseTs(obj['timestamp']);
    if (obj['type'] === 'api-request') {
      if (obj['querySource'] === 'repl_main_thread') out.push({ op: 'turn-step', sessionId, ts });
      continue;
    }
    if (obj['type'] === 'system') {
      if (obj['subtype'] === 'turn_duration' || obj['subtype'] === 'local_command') out.push({ op: 'turn-stop', sessionId, ts });
      continue;
    }
    if (obj['type'] === 'assistant') {
      if (TURN_ENDING_STOP_REASONS.has(stopReasonIn(obj) ?? '')) out.push({ op: 'turn-end', sessionId, ts });
      else if (obj['isApiErrorMessage'] !== true) out.push({ op: 'turn-step', sessionId, ts });
      continue;
    }
    // A meta line or a compaction summary starts no turn, and a summary
    // quotes recent messages -- queued ones included. Other envelopes Claude
    // Code writes as user lines (`[Request interrupted…]`, `<command-name>…`,
    // `<local-command-stdout>…`) do count: they match no typed entry, and
    // reading one as a turn start only delays an idle clear, never forces one.
    if (obj['type'] !== 'user' || obj['isMeta'] === true || obj['isCompactSummary'] === true) continue;
    const body = userTextOf(obj);
    if (body.trim() !== '') out.push({ op: 'prompt', sessionId, text: body, ts });
    if (STOPPING_PROMPT.test(body.trimStart())) out.push({ op: 'turn-stop', sessionId, ts });
  }
  return out;
}

/**
 * The text of a `user` line. Text blocks only: an image's own block is not
 * part of what was typed, which already says `[Image #N]`.
 */
function userTextOf(obj: Record<string, unknown>): string {
  const blocks = contentBlocksOf(obj);
  const message = obj['message'];
  return blocks
    ? blocks.flatMap((b) => (isRecord(b) && b['type'] === 'text' && typeof b['text'] === 'string' ? [b['text']] : [])).join('\n')
    : isRecord(message) && typeof message['content'] === 'string'
      ? message['content']
      : '';
}

/**
 * What a line says about the turn it belongs to, for the transcript's
 * working line (src/ui/transcript/working.ts):
 *  - `prompt`: a `user` line someone typed, which always starts a turn. Not
 *    a meta line, a compaction summary, a tool result, or text Claude Code
 *    gave itself (`isInjectedQueueText`): those are written inside a turn or
 *    may start none.
 *  - `end`: the session is back at its prompt -- an assistant line whose
 *    stop_reason ends the turn, `turn_duration` / `local_command`, or the
 *    `[Request interrupted…]`-style user lines. The same lines `queueFactsIn`
 *    reads as `turn-end` and `turn-stop`.
 * Null for every other line. Read per line, so it says nothing about
 * sidechain traffic: callers keep to the main session's rows.
 */
export function turnEdgeOf(rawJson: string): 'prompt' | 'end' | null {
  const obj = rowLine(rawJson);
  if (!obj) return null;
  if (obj['type'] === 'system') {
    return obj['subtype'] === 'turn_duration' || obj['subtype'] === 'local_command' ? 'end' : null;
  }
  if (obj['type'] === 'assistant') return TURN_ENDING_STOP_REASONS.has(stopReasonOf(rawJson) ?? '') ? 'end' : null;
  if (obj['type'] !== 'user' || obj['isMeta'] === true || obj['isCompactSummary'] === true) return null;
  const blocks = contentBlocksOf(obj);
  if (blocks?.some((b) => isRecord(b) && b['type'] === 'tool_result')) return null;
  const body = userTextOf(obj).trimStart();
  if (STOPPING_PROMPT.test(body)) return 'end';
  if (body === '' || isInjectedQueueText(body)) return null;
  return 'prompt';
}

/**
 * Whether a line is a prompt a person wrote: typed in the terminal (or a
 * `!` command, a slash command), whether it started a turn at once or waited
 * in Claude Code's queue first. What `turnEdgeOf` reads as `prompt` -- so not
 * a meta line (a /loop's scheduled prompt, a harness note, another session's
 * message), a compaction summary, a tool result, or a `<task-notification>` /
 * `<agent-message>` / `<cross-session-message>` Claude Code put there
 * (`isInjectedQueueText`) -- and, beyond that, never a line whose `origin`
 * names anyone but a person, whatever its text says.
 *
 * Measured over the main-session `user` lines of the last three days here
 * (Claude Code 2.1.30x): typed lines carry `origin.kind: "human"`
 * (`promptSource` `typed` or `queued`); task notifications carry
 * `origin.kind: "task-notification"`, not `isMeta`; another session's
 * message `origin.kind: "peer"` with `isMeta`. `!` input and slash commands
 * carry no `origin`. Read per line: callers keep to the main session's rows.
 */
export function isTypedPrompt(rawJson: string): boolean {
  if (turnEdgeOf(rawJson) !== 'prompt') return false;
  const origin = rowLine(rawJson)?.['origin'];
  return origin === undefined || (isRecord(origin) && origin['kind'] === 'human');
}

/**
 * The API message an assistant line belongs to, and the output tokens its
 * usage reports. Claude Code writes one line per content block, each
 * repeating its message's `id` and `usage`, so a sum over a turn counts each
 * id once (measured: per distinct id matched the terminal's "↓ 37.6k
 * tokens", 37,527). Null for any other line, or one without both fields.
 */
export function outputTokensOf(rawJson: string): { messageId: string; outputTokens: number } | null {
  const line = rowLine(rawJson);
  if (!line || line['type'] !== 'assistant') return null;
  const message = line['message'];
  if (!isRecord(message)) return null;
  const id = message['id'];
  const usage = message['usage'];
  if (typeof id !== 'string' || id.length === 0 || !isRecord(usage)) return null;
  return { messageId: id, outputTokens: num(usage['output_tokens']) };
}

/**
 * Queue entries Claude Code puts there itself rather than the person typing:
 * a background task finishing, a subagent's message, another session's. They take part in the
 * queue's order -- a `dequeue` can take one -- but are not "your message".
 */
export function isInjectedQueueText(text: string): boolean {
  return /^<(task-notification|agent-message|cross-session-message)\b/.test(text.trimStart());
}

/**
 * The permission modes Claude Code names, as written in the transcript. A value
 * outside this list is a mode this build does not know, and reads as unknown
 * rather than as the nearest guess.
 */
export const PERMISSION_MODES = ['default', 'auto', 'plan', 'acceptEdits', 'bypassPermissions', 'dontAsk'] as const;
export type PermissionMode = (typeof PERMISSION_MODES)[number];

/**
 * The permission mode a line records for its session, or undefined if it
 * records none. `mode` is null for a value this build does not recognise.
 *
 * Two lines carry it: `{type: "permission-mode", permissionMode, sessionId}`,
 * and the top-level `permissionMode` on the `user` line of a prompt (not on
 * tool results). Subagent lines are skipped: they are stored under the
 * parent's session id, and the mode they ran in is not the session's.
 *
 * Measured on Claude Code 2.1.308: across 108 transcripts, 3,268
 * `permission-mode` lines, all `auto`, and 2,009 `user` lines with the field,
 * 1,992 `auto` and 17 `default`; subagent files carried none. `claude -p
 * --permission-mode plan` (and `acceptEdits`) wrote that value on the prompt's
 * `user` line, and no `permission-mode` line. The six names are the enum in
 * that build. Not measured: whether ⇧⇥ alone, without a prompt, writes a line;
 * this code assumes it does not, so the mode is as of the last prompt sent.
 */
export function permissionModeOf(rawLine: string): { sessionId: string; mode: PermissionMode | null } | undefined {
  const line = safeParse(rawLine);
  if (!line) return undefined;
  if (line['type'] !== 'permission-mode' && line['type'] !== 'user') return undefined;
  if (line['isSidechain'] === true) return undefined;
  const value = line['permissionMode'];
  const sessionId = line['sessionId'];
  if (typeof value !== 'string' || typeof sessionId !== 'string' || sessionId === '') return undefined;
  const mode = (PERMISSION_MODES as readonly string[]).includes(value) ? (value as PermissionMode) : null;
  return { sessionId, mode };
}

/** The latest mode per session in a chunk. Same cheap pre-filter as titles. */
export function permissionModesIn(text: string): Map<string, PermissionMode | null> {
  const out = new Map<string, PermissionMode | null>();
  for (const line of text.split('\n')) {
    if (line.length === 0 || !line.includes('"permissionMode"')) continue;
    const seen = permissionModeOf(line);
    if (seen) out.set(seen.sessionId, seen.mode);
  }
  return out;
}

/**
 * Prefixes marking a `user` row that Claude Code injected rather than the human
 * typing it: slash-command envelopes (`<command-name>…`), system reminders, and
 * interruption notices (`[Request interrupted…]`).
 *
 * Measured on this machine: 75 of 115 sessions open with one of these, and
 * taking the naive first user row as a session label yields only 43 distinct
 * labels across 115 sessions. Skipping them yields 79 distinct across 97.
 */
export const INJECTED_PROMPT_PREFIXES: readonly string[] = ['<', '['];

/**
 * SQLite predicate selecting user bodies the human actually typed.
 *
 * Lives here rather than in a query because "a body starting with `<` is an
 * injected command envelope" is knowledge of Claude Code's format, and this
 * file is the only one allowed to hold that.
 */
export function prosePromptSqlPredicate(column = 'body'): string {
  const notPrefixed = INJECTED_PROMPT_PREFIXES.map(
    (p) => `${column} NOT LIKE '${p}%'`,
  ).join(' AND ');
  return `${column} IS NOT NULL AND TRIM(${column}) != '' AND ${notPrefixed}`;
}

/** JSON path to the git branch recorded on a user/assistant line envelope. */
export const GIT_BRANCH_JSON_PATH = '$.gitBranch';

/** SQLite expression reading the branch off a raw_json column. */
export function gitBranchSqlExpr(column = 'raw_json'): string {
  return `json_extract(${column}, '${GIT_BRANCH_JSON_PATH}')`;
}

/** `isSidechain` — true for subagent traffic. See the watcher's scan comment. */
export function isSidechainOf(rawJson: string): boolean {
  const line = rowLine(rawJson);
  return line?.['isSidechain'] === true;
}

/**
 * The `cwd` recorded on a line, used by the watcher to match a task. Asked of
 * lines fresh out of a chunk, so it parses without the row cache (see rowLine).
 */
export function cwdOf(rawJson: string): string | null {
  const line = safeParse(rawJson);
  if (!line) return null;
  const cwd = line['cwd'];
  return typeof cwd === 'string' && cwd.length > 0 ? cwd : null;
}

// ---------------------------------------------------------------------------
// Tool rows, for the transcript renderer
// ---------------------------------------------------------------------------
//
// A row's `rawJson` is either the whole transcript line or the individual
// content block, so every accessor tries both shapes and returns a safe empty
// value rather than assuming a key exists.

type ToolRow = Pick<Message, 'rawJson' | 'seq' | 'toolName'>;

/** Content blocks of a transcript line, or of a bare `{content}` object. */
function blocksOfRow(raw: Record<string, unknown>): unknown[] {
  if (Array.isArray(raw['content'])) return raw['content'];
  return contentBlocksOf(raw) ?? [];
}

/**
 * The block this row came from. `seq % SEQ_STRIDE` is its index in the line,
 * the only way to disambiguate a line carrying two calls to the same tool.
 */
function blockFor(message: ToolRow, type: 'tool_use' | 'tool_result'): Record<string, unknown> | null {
  const raw = rowLine(message.rawJson);
  if (!raw) return null;
  if (raw['type'] === type) return raw;

  const blocks = blocksOfRow(raw);
  const byIndex = blocks[message.seq % SEQ_STRIDE];
  if (isRecord(byIndex) && byIndex['type'] === type) {
    if (type === 'tool_result' || message.toolName === null || byIndex['name'] === message.toolName) return byIndex;
  }
  const matching = blocks.filter((b): b is Record<string, unknown> => isRecord(b) && b['type'] === type);
  const byName = message.toolName ? matching.find((b) => b['name'] === message.toolName) : undefined;
  return byName ?? matching[0] ?? null;
}

/** Input object of a `tool_use` row. Always an object, possibly empty. */
export function toolInputOf(message: ToolRow): Record<string, unknown> {
  const block = blockFor(message, 'tool_use');
  if (block && isRecord(block['input'])) return block['input'];
  const raw = rowLine(message.rawJson);
  if (raw && isRecord(raw['input'])) return raw['input'];
  return {};
}

function textOf(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

function flattenContent(v: unknown): string {
  if (typeof v === 'string') return v;
  if (Array.isArray(v)) {
    return v
      .map((b) => (isRecord(b) ? (textOf(b['text']) ?? textOf(b['content']) ?? '') : typeof b === 'string' ? b : ''))
      .filter((s) => s.length > 0)
      .join('\n');
  }
  if (isRecord(v)) {
    const stdout = textOf(v['stdout']);
    const stderr = textOf(v['stderr']);
    if (stdout !== null || stderr !== null) return [stdout, stderr].filter((s) => s && s.length > 0).join('\n');
    try {
      return JSON.stringify(v, null, 2);
    } catch {
      return '';
    }
  }
  return '';
}

/** Best-effort plain text of a `tool_result` row. */
export function toolResultTextOf(message: (ToolRow & Pick<Message, 'body'>) | null | undefined): string {
  if (!message) return '';
  const block = blockFor(message, 'tool_result');
  if (block) {
    const text = flattenContent(block['content']);
    if (text.length > 0) return text;
  }
  const raw = rowLine(message.rawJson);
  if (raw) {
    const text = flattenContent(raw['toolUseResult']);
    if (text.length > 0) return text;
  }
  return message.body ?? '';
}

/**
 * A failed result's text without the `<tool_use_error>…</tool_use_error>`
 * Claude Code wraps a tool's own error in (#387): "File has not been read
 * yet. …". Any other text is returned as it is.
 */
export function toolErrorTextOf(message: (ToolRow & Pick<Message, 'body'>) | null | undefined): string {
  const text = toolResultTextOf(message).trim();
  const wrapped = /^<tool_use_error>([\s\S]*)<\/tool_use_error>$/.exec(text);
  return wrapped ? (wrapped[1] ?? '').trim() : text;
}

/** True when the result reported failure: an error, a denial, or an interrupt. */
export function toolResultIsErrorOf(message: ToolRow | null | undefined): boolean {
  if (!message) return false;
  const block = blockFor(message, 'tool_result');
  if (block && block['is_error'] === true) return true;
  const raw = rowLine(message.rawJson);
  if (raw) {
    if (raw['is_error'] === true) return true;
    if (raw['toolDenialKind'] !== undefined && raw['toolDenialKind'] !== null) return true;
    const tur = raw['toolUseResult'];
    if (isRecord(tur) && tur['interrupted'] === true) return true;
  }
  return false;
}

/** `tool_use_id` linking a result row back to its call, from either shape. */
export function toolUseIdOf(message: ToolRow & Pick<Message, 'role'>): string | null {
  const raw = rowLine(message.rawJson);
  if (!raw) return null;
  if (message.role === 'tool_use') {
    const block = blockFor(message, 'tool_use');
    return textOf(block?.['id']) ?? textOf(raw['id']);
  }
  const block = blockFor(message, 'tool_result');
  return textOf(block?.['tool_use_id']) ?? textOf(raw['tool_use_id']);
}

/**
 * What a Write's result says it did (#387), from the result line's
 * `toolUseResult`: `{type: "create" | "update", filePath, content,
 * originalFile, structuredPatch, userModified}`. A new file is `create` with
 * `originalFile: null`; a replaced one is `update` with the file as it was.
 *
 * When `originalFile` is there, `structuredPatch` is not read: the renderer
 * diffs `originalFile` against `content` with the same code an Edit row
 * uses. Some `update`s carry no `originalFile` (`null`; seen on Claude Code
 * 2.1.301-2.1.312, mostly in subagents), only `structuredPatch`; then its
 * hunks are the change, in `patch`. Null for any other shape -- an error
 * result (whose `toolUseResult` is the error string), an older transcript,
 * a row stored as a bare block, a patch that does not read as one -- which
 * the caller reads as "not known".
 */
export interface WriteResult {
  kind: 'create' | 'update';
  /** What was written: the file as it is now on disk. */
  content: string;
  /** The file before the write; null for `create`, and for an `update` that only has `patch`. */
  originalFile: string | null;
  /** The change as hunks, for an `update` with no `originalFile`; null otherwise. */
  patch: WritePatchHunk[] | null;
}

/** One hunk of a Write's `structuredPatch`: where it starts on each side, and its lines. */
export interface WritePatchHunk {
  oldStart: number;
  newStart: number;
  lines: Array<{ kind: 'add' | 'del' | 'context'; content: string }>;
}

export function writeResultOf(rawJson: string): WriteResult | null {
  if (!rawJson.includes('"toolUseResult"')) return null;
  const line = rowLine(rawJson);
  const r = line !== null && isRecord(line['toolUseResult']) ? line['toolUseResult'] : null;
  if (r === null) return null;
  const content = r['content'];
  if (typeof content !== 'string') return null;
  if (r['type'] === 'create') return { kind: 'create', content, originalFile: null, patch: null };
  if (r['type'] !== 'update') return null;
  if (typeof r['originalFile'] === 'string') return { kind: 'update', content, originalFile: r['originalFile'], patch: null };
  const patch = writePatchOf(r['structuredPatch']);
  return patch === null ? null : { kind: 'update', content, originalFile: null, patch };
}

/**
 * `structuredPatch`: `[{oldStart, oldLines, newStart, newLines, lines}]`,
 * each line its text behind " ", "+" or "-" (jsdiff's shape). A
 * "\ No newline at end of file" marker is dropped. Null when it is empty or
 * anything in it is not that shape, or a hunk's counts disagree with its
 * lines: a patch read wrong would show a change that never happened.
 */
function writePatchOf(v: unknown): WritePatchHunk[] | null {
  if (!Array.isArray(v) || v.length === 0) return null;
  const out: WritePatchHunk[] = [];
  for (const h of v) {
    if (!isRecord(h) || !Array.isArray(h['lines'])) return null;
    const { oldStart, newStart, oldLines, newLines } = h;
    if (![oldStart, newStart, oldLines, newLines].every((n) => typeof n === 'number' && Number.isInteger(n) && n >= 0)) return null;
    const lines: WritePatchHunk['lines'] = [];
    let olds = 0;
    let news = 0;
    for (const l of h['lines'] as unknown[]) {
      if (typeof l !== 'string') return null;
      const mark = l.charAt(0);
      if (mark === '\\') continue;
      const kind = mark === '+' ? 'add' : mark === '-' ? 'del' : mark === ' ' ? 'context' : null;
      if (kind === null) return null;
      if (kind !== 'add') olds++;
      if (kind !== 'del') news++;
      lines.push({ kind, content: l.slice(1) });
    }
    if (olds !== oldLines || news !== newLines) return null;
    out.push({ oldStart: oldStart as number, newStart: newStart as number, lines });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Internals
// ---------------------------------------------------------------------------

/** tool_use_id -> what we learned from the tool_use block that opened it. */
type ToolUsePairing = Map<string, { name: string; targetPath: string | null }>;

function parseLineWithContext(
  raw: string,
  lineIndex: number,
  pairing: ToolUsePairing,
  /** False only for fullBodyOf: the body as it is, not as it is stored. */
  cut = true,
): ParsedMessage[] {
  const line = safeParse(raw);
  if (!line) return []; // truncated / malformed / not an object

  const type = line['type'];
  if (typeof type !== 'string') return [];
  const absorbed = type === 'attachment' ? absorbedPromptText(line) : null;
  const notice = type === 'attachment' && isBackgroundNoticeLine(line);
  if (!PERSISTED_LINE_TYPES.has(type) && absorbed === null && !notice) return [];

  const base = {
    sessionId: stringOr(line['sessionId'], ''),
    ts: parseTs(line['timestamp']),
    rawJson: raw,
    /*
     * Present only on subagent lines, where `sessionId` is the PARENT's. It is
     * the rest of the row's identity: without it a subagent's seq 0 is the
     * same key as its parent's seq 0 and the row is dropped. See migration 5.
     */
    agentId: stringOr(line['agentId'], '') || null,
  };

  const emit = (
    blockIndex: number,
    role: MessageRole,
    body: string | null,
    toolName: string | null,
    targetPath: string | null,
  ): ParsedMessage => ({
    sessionId: base.sessionId,
    seq: lineIndex * SEQ_STRIDE + blockIndex,
    role,
    toolName,
    targetPath,
    body: body === null ? null : cut ? truncateBody(body) : body,
    rawJson: base.rawJson,
    agentId: base.agentId,
    ts: base.ts,
  });

  if (absorbed !== null) return [emit(0, 'user', absorbed, null, null)];
  // A background task's end, delivered into a running turn: kept for its raw
  // line, with no body, so nothing draws it and no status reads it as a turn.
  if (notice) return [emit(0, 'system', null, null, null)];

  if (type === 'system') {
    // `system` lines carry their text at the TOP level (`content`), not under
    // `message`. Many carry no text at all (turn-duration markers); those
    // still become a row so raw_json survives — the renderer filters them.
    return [emit(0, 'system', textOfUnknown(line['content']), null, null)];
  }

  const message = line['message'];
  if (!isRecord(message)) {
    // Shape we do not recognise (e.g. an API-error line missing `message`).
    // Keep one row so the raw line is never lost.
    return [emit(0, type === 'assistant' ? 'assistant' : 'user', null, null, null)];
  }

  const content = message['content'];

  // Typed human prompts arrive as a plain string.
  if (typeof content === 'string') {
    return [emit(0, type === 'assistant' ? 'assistant' : 'user', content, null, null)];
  }

  if (!Array.isArray(content)) {
    return [emit(0, type === 'assistant' ? 'assistant' : 'user', null, null, null)];
  }

  const rows: ParsedMessage[] = [];
  for (let b = 0; b < content.length; b++) {
    const block = content[b];
    const row = blockToRow(block, b, type, pairing, emit);
    if (row) rows.push(row);
  }

  // A content array that expanded to nothing (empty array) still deserves a
  // row: M1 is the irreversible milestone, dropping raw lines is not an option.
  if (rows.length === 0) {
    rows.push(emit(0, type === 'assistant' ? 'assistant' : 'user', null, null, null));
  }
  return rows;
}

function blockToRow(
  block: unknown,
  blockIndex: number,
  lineType: string,
  pairing: ToolUsePairing,
  emit: (
    blockIndex: number,
    role: MessageRole,
    body: string | null,
    toolName: string | null,
    targetPath: string | null,
  ) => ParsedMessage,
): ParsedMessage | null {
  const fallbackRole: MessageRole = lineType === 'assistant' ? 'assistant' : 'user';
  if (!isRecord(block)) return emit(blockIndex, fallbackRole, null, null, null);

  const blockType = block['type'];

  switch (blockType) {
    case 'text':
      return emit(blockIndex, fallbackRole, stringOr(block['text'], ''), null, null);

    case 'thinking': {
      // Extended thinking is persisted as an ordinary `assistant` row; the
      // DISCRIMINATOR the transcript renderer keys off is `toolName ===
      // 'thinking'`. Deliberately NOT a new column (src/db/schema.sql is a
      // shared contract) and deliberately NOT a text prefix on `body`, which
      // would leak a sentinel into FTS results and into displayed text.
      return emit(blockIndex, 'assistant', stringOr(block['thinking'], ''), 'thinking', null);
    }

    case 'tool_use': {
      const name = stringOr(block['name'], 'unknown');
      const input = block['input'];
      const targetPath = targetPathOf(name, input);
      const id = block['id'];
      if (typeof id === 'string') pairing.set(id, { name, targetPath });
      return emit(blockIndex, 'tool_use', summarizeToolUse(name, input), name, targetPath);
    }

    case 'tool_result': {
      const id = block['tool_use_id'];
      const paired = typeof id === 'string' ? pairing.get(id) : undefined;
      const body = toolResultBody(block['content'], block['is_error'] === true);
      return emit(
        blockIndex,
        'tool_result',
        body,
        paired?.name ?? null,
        paired?.targetPath ?? null,
      );
    }

    default: {
      // Unknown / non-text block (image, tool_reference, and whatever ships
      // next). Keep a placeholder row rather than dropping the block, so the
      // raw line is reachable from the timeline at the right position.
      const label = typeof blockType === 'string' ? blockType : 'unknown';
      return emit(blockIndex, fallbackRole, `[${label}]`, null, null);
    }
  }
}

// ---------------------------------------------------------------------------
// Body projections
// ---------------------------------------------------------------------------

function summarizeToolUse(name: string, input: unknown): string {
  if (!isRecord(input)) return name;
  let primary: string | null = null;
  for (const key of PRIMARY_INPUT_KEYS) {
    const v = input[key];
    if (typeof v === 'string' && v.length > 0) {
      primary = v;
      break;
    }
  }
  const detail = safeStringify(input);
  const head = primary === null ? name : `${name}: ${primary}`;
  return detail === null ? head : `${head}\n${detail}`;
}

function toolResultBody(content: unknown, isError: boolean): string {
  const text = textOfUnknown(content) ?? '';
  return isError ? `[error] ${text}` : text;
}

/** Best-effort plain text out of a string | block[] | anything else. */
function textOfUnknown(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (value === null || value === undefined) return null;
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const item of value) {
      if (typeof item === 'string') {
        parts.push(item);
      } else if (isRecord(item)) {
        const t = item['type'];
        if (t === 'text' && typeof item['text'] === 'string') parts.push(item['text']);
        else parts.push(`[${typeof t === 'string' ? t : 'unknown'}]`);
      }
    }
    return parts.join('\n');
  }
  return safeStringify(value);
}

function truncateBody(body: string): string {
  if (body.length <= BODY_MAX_CHARS) return body;
  return body.slice(0, BODY_MAX_CHARS) + TRUNCATION_MARKER;
}

// ---------------------------------------------------------------------------
// Target-path extraction
// ---------------------------------------------------------------------------

/** Characters that mean a Bash token is not a plain literal path. */
const SHELL_METACHARS = /[$`"'|&;()<>*?!\\{}\[\]]/;

function targetPathOf(toolName: string, input: unknown): string | null {
  if (!isRecord(input)) return null;
  for (const key of PATH_INPUT_KEYS) {
    const v = input[key];
    if (typeof v === 'string' && v.length > 0) return v;
  }
  if (toolName === 'Bash') {
    const cmd = input['command'];
    if (typeof cmd === 'string') return firstLiteralPath(cmd);
  }
  return null;
}

/**
 * Only picks a path out of a Bash command when it is trivially unambiguous: a
 * bare token starting with `/`, `./`, `../` or `~/` and free of shell syntax.
 * Anything requiring real shell parsing returns null by design — a wrong
 * target_path is worse than none.
 */
function firstLiteralPath(command: string): string | null {
  for (const token of command.split(/\s+/)) {
    if (token.length < 2) continue;
    if (SHELL_METACHARS.test(token)) continue;
    if (token.startsWith('/') || token.startsWith('./') || token.startsWith('../') || token.startsWith('~/')) {
      return token;
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// Tiny defensive helpers
// ---------------------------------------------------------------------------

function safeParse(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  let value: unknown;
  try {
    value = JSON.parse(trimmed);
  } catch {
    return null; // truncated tail line, mid-append — expected, not an error
  }
  return isRecord(value) ? value : null;
}

/*
 * A stored row's raw line, parsed once (#362). The pane asks the same rows the
 * same questions on every live append -- which call a result answers, its
 * input, whether it starts or ends a turn -- and each asked JSON.parse again:
 * several parses per row per append, ~50 ms on a 1,000-row window.
 *
 * Keyed by the raw text itself, not by the row object: a reload hands back new
 * objects for the same rows, and a key that is the content can never answer
 * for a line that changed -- different text is a different key. The parsed
 * value is frozen, so a caller that tried to change what it was handed would
 * fail at once instead of corrupting every later read of that line.
 *
 * Bounded by entries and by characters held, least recently used out first; a
 * line too long to be worth holding is parsed every time, as before.
 *
 * Only rows read back from the database come through here. Ingest
 * (parseLineWithContext, the chunk scanners, `cwdOf`, `queueFactsIn`) parses
 * with `safeParse` and never touches this cache: a line split out of a chunk
 * the watcher read is a slice that keeps the whole chunk alive (V8 and
 * JavaScriptCore both share substrings), so caching one would hold every chunk
 * it came from. A test ingests a chunk and checks the cache stays empty.
 */
const ROW_PARSE_MAX_ENTRIES = 4096;
// Counted as twice the line's length: the parsed object held beside the key
// costs about as much again. Small enough that a cache left behind by a task
// you moved away from stays modest.
const ROW_PARSE_MAX_CHARS = 16 * 1024 * 1024;
const ROW_PARSE_MAX_LINE_CHARS = 256 * 1024;
const rowParses = new Map<string, Record<string, unknown> | null>();
let rowParseChars = 0;

function rowLine(raw: string): Record<string, unknown> | null {
  const hit = rowParses.get(raw);
  if (hit !== undefined) {
    // Most recently used goes last, so eviction takes the oldest first.
    rowParses.delete(raw);
    rowParses.set(raw, hit);
    return hit;
  }
  const parsed = safeParse(raw);
  if (raw.length > ROW_PARSE_MAX_LINE_CHARS) return parsed;
  const value = parsed === null ? null : deepFreeze(parsed);
  rowParses.set(raw, value);
  rowParseChars += 2 * raw.length;
  while (rowParses.size > ROW_PARSE_MAX_ENTRIES || rowParseChars > ROW_PARSE_MAX_CHARS) {
    const oldest = rowParses.keys().next();
    if (oldest.done === true) break;
    rowParses.delete(oldest.value);
    rowParseChars -= 2 * oldest.value.length;
  }
  return value;
}

function deepFreeze<T>(value: T): T {
  if (typeof value !== 'object' || value === null || Object.isFrozen(value)) return value;
  Object.freeze(value);
  for (const v of Object.values(value as Record<string, unknown>)) deepFreeze(v);
  return value;
}

/** For tests: empty the row parse cache. */
export function __clearRowParseCache(): void {
  rowParses.clear();
  rowParseChars = 0;
}

/** For tests: how much the row parse cache holds. */
export function __rowParseCacheStats(): { entries: number; chars: number; maxEntries: number; maxChars: number } {
  return { entries: rowParses.size, chars: rowParseChars, maxEntries: ROW_PARSE_MAX_ENTRIES, maxChars: ROW_PARSE_MAX_CHARS };
}

function safeStringify(value: unknown): string | null {
  try {
    const s = JSON.stringify(value);
    return typeof s === 'string' ? s : null;
  } catch {
    return null; // cyclic or otherwise hostile; body is best-effort only
  }
}

function contentBlocksOf(line: Record<string, unknown>): unknown[] | null {
  const message = line['message'];
  if (!isRecord(message)) return null;
  const content = message['content'];
  return Array.isArray(content) ? content : null;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function stringOr(v: unknown, fallback: string): string {
  return typeof v === 'string' ? v : fallback;
}

function num(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) ? v : 0;
}

/**
 * ISO 8601 -> epoch ms. An unparseable timestamp yields 0 rather than
 * Date.now(): claiming "just now" for a line of unknown age would make
 * deriveStatus() report a dead session as `running`.
 */
function parseTs(v: unknown): number {
  if (typeof v !== 'string') return 0;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : 0;
}
