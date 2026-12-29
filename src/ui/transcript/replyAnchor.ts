/**
 * Where a long reply is read from (#504).
 *
 * Claude Code writes a turn's closing message to the transcript whole, once
 * the turn has ended (measured: the text line carries `stop_reason:
 * "end_turn"`, followed by `stop_hook_summary` and `turn_duration`). A reader
 * following the end was taken straight past a long one, to its last lines.
 * The pane uses this to stop at the reply's first line instead.
 *
 * "The reply" is the text of the message that ended the turn: the main
 * session's assistant rows whose line ends the turn (`turnEdgeOf` says
 * `end`), at the end of the transcript. Not the text Claude writes between
 * tool calls (its line says `tool_use`: the turn goes on, and the pane keeps
 * following), not thinking, not an API error line, not a subagent's rows.
 * Rows Claude Code writes after it -- the turn's end line, a hook's summary,
 * a local command's output -- leave it the latest reply. Anything that starts
 * more work (a prompt, a tool call) means there is no reply at the end.
 *
 * Pure, and reads no line format itself: `turnEdgeOf`, `apiErrorOf` and
 * `isTypedPrompt` are the adapter's.
 */

import { apiErrorOf, isTypedPrompt, turnEdgeOf } from '../../capture';
import type { Message } from '../../types';

/** Space left above the reply's first row when the view stops at it. */
export const REPLY_MARGIN_PX = 12;

export interface Reply {
  /** Its first text row: where the view stops, and what names the reply. */
  firstId: number;
  /**
   * Its rows in order, thinking left out. The view stops at the first one
   * drawn (a text row with nothing in it draws nothing); the last tells a
   * reply that grew since it was judged.
   */
  ids: number[];
  /** When its first row was written, to tell a reply seen from one not yet. */
  ts: number;
}

/** The reply that ended the latest turn, when nothing has started since; else null. */
export function latestReply(messages: readonly Message[]): Reply | null {
  let first: Message | null = null;
  const ids: number[] = [];
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    // A subagent's rows share the session; they are not the reply.
    if (m.agentId !== null) continue;
    // The turn's end line, a hook summary, a local command: written after it.
    if (m.role === 'system') continue;
    if (m.role !== 'assistant') break;
    if (turnEdgeOf(m.rawJson) !== 'end') break;
    if (m.toolName === 'thinking') continue;
    if (apiErrorOf(m.rawJson) !== null) break;
    first = m;
    ids.unshift(m.id);
  }
  return first ? { firstId: first.id, ids, ts: first.ts } : null;
}

/**
 * Whether a prompt a person wrote -- typed in the terminal, a message
 * released from the outbox -- was written after row `id`: a main-session
 * `user` row that `isTypedPrompt` says someone wrote. Not every `user` row:
 * a task notification, a /loop's scheduled prompt, a harness note, another
 * session's message or a compaction summary is nobody's prompt, and must
 * not take a reader away from the reply they are reading. (A tool's result
 * has a role of its own, and a subagent's rows are not the user's.)
 */
export function promptAfter(messages: readonly Message[], id: number): boolean {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!;
    if (m.id === id) return false;
    if (m.agentId === null && m.role === 'user' && isTypedPrompt(m.rawJson)) return true;
  }
  return false;
}

/**
 * Whether the task was last open before this reply was written. `seenAt` is
 * `Task.seenAt` as it was when the task was opened: null for a task never
 * opened; undefined when the pane was not told, which reads as seen, so the
 * pane opens at the end as it always did.
 */
export function replyUnseen(reply: Reply, seenAt: number | null | undefined): boolean {
  if (seenAt === undefined) return false;
  return seenAt === null || reply.ts > seenAt;
}

/** Where `row` starts within the scroller's content, in px from the content's top. */
export function topInScroller(scroller: HTMLElement, row: HTMLElement): number {
  return row.getBoundingClientRect().top - scroller.getBoundingClientRect().top + scroller.scrollTop;
}
