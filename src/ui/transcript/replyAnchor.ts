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
 * Pure, and reads no line format itself: `turnEdgeOf` and `apiErrorOf` are
 * the adapter's.
 */

import { apiErrorOf, turnEdgeOf } from '../../capture';
import type { Message } from '../../types';

/** Space left above the reply's first row when the view stops at it. */
export const REPLY_MARGIN_PX = 12;

export interface Reply {
  /** Its first drawn row: where the view stops. */
  firstId: number;
  /** When its first row was written, to tell a reply seen from one not yet. */
  ts: number;
}

/** The reply that ended the latest turn, when nothing has started since; else null. */
export function latestReply(messages: readonly Message[]): Reply | null {
  let first: Message | null = null;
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
  }
  return first ? { firstId: first.id, ts: first.ts } : null;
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
