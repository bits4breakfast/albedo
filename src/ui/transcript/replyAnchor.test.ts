import { describe, expect, it } from 'vitest';
import type { Message } from '../../types';
import { latestReply, promptAfter, replyUnseen } from './replyAnchor';

let nextId = 1;
function row(role: Message['role'], line: Record<string, unknown>, extra: Partial<Message> = {}): Message {
  const id = nextId++;
  return {
    id,
    taskId: 1,
    sessionId: 's1',
    seq: id * 100,
    role,
    toolName: null,
    targetPath: null,
    body: 'x',
    rawJson: JSON.stringify(line),
    agentId: null,
    ts: 1000 + id,
    ...extra,
  };
}
const prompt = () => row('user', { type: 'user', message: { role: 'user', content: 'do it' } });
const text = (stop: string | null) =>
  row('assistant', { type: 'assistant', message: { id: 'm', content: [{ type: 'text', text: 'hi' }], stop_reason: stop } });
const thinking = () =>
  row(
    'assistant',
    { type: 'assistant', message: { id: 'm', content: [{ type: 'thinking', thinking: '' }], stop_reason: 'end_turn' } },
    { toolName: 'thinking' },
  );
const toolUse = () =>
  row('tool_use', { type: 'assistant', message: { id: 't', content: [{ type: 'tool_use', id: 'tu', name: 'Bash' }], stop_reason: 'tool_use' } });
const turnEnd = () => row('system', { type: 'system', subtype: 'turn_duration', durationMs: 5 });

describe('latestReply (#504)', () => {
  it('is the text of the message that ended the turn, not the text between tool calls', () => {
    const mid = text('tool_use');
    const reply = text('end_turn');
    expect(latestReply([prompt(), mid, toolUse(), reply])).toEqual({ firstId: reply.id, ids: [reply.id], ts: reply.ts });
  });

  it('starts at the first text row of that message, after its thinking', () => {
    const a = text('end_turn');
    const b = text('end_turn');
    const r = latestReply([prompt(), thinking(), a, b]);
    expect(r?.firstId).toBe(a.id);
    // Every row of it, in order, thinking left out: the first drawn is where
    // the view stops, the last tells it grew.
    expect(r?.ids).toEqual([a.id, b.id]);
  });

  it('stays the latest reply with the turn end line and a subagent row after it', () => {
    const reply = text('end_turn');
    const side = text('end_turn');
    side.agentId = 'agent-1';
    expect(latestReply([prompt(), reply, turnEnd(), side])?.firstId).toBe(reply.id);
  });

  it('is none while the turn is still running, or once a new prompt is in', () => {
    expect(latestReply([prompt(), text('tool_use')])).toBeNull();
    expect(latestReply([prompt(), text('end_turn'), prompt()])).toBeNull();
    expect(latestReply([prompt(), text('end_turn'), toolUse()])).toBeNull();
    expect(latestReply([])).toBeNull();
  });

  it('is not an API error line', () => {
    const err = row('assistant', {
      type: 'assistant',
      isApiErrorMessage: true,
      message: { content: [{ type: 'text', text: 'API Error: overloaded' }], stop_reason: 'stop_sequence' },
    });
    expect(latestReply([prompt(), err])).toBeNull();
  });
});

describe('replyUnseen (#504)', () => {
  const reply = { firstId: 1, ids: [1], ts: 5_000 };
  it('is unseen when the task was last open before it, or never', () => {
    expect(replyUnseen(reply, 4_000)).toBe(true);
    expect(replyUnseen(reply, null)).toBe(true);
  });
  it('is seen when the task was open after it, and when the pane was not told', () => {
    expect(replyUnseen(reply, 5_000)).toBe(false);
    expect(replyUnseen(reply, 9_000)).toBe(false);
    expect(replyUnseen(reply, undefined)).toBe(false);
  });
});

describe('promptAfter (#504)', () => {
  it('is a main-session user row written after the row', () => {
    const reply = text('end_turn');
    expect(promptAfter([prompt(), reply, turnEnd()], reply.id)).toBe(false);
    expect(promptAfter([prompt(), reply, turnEnd(), prompt()], reply.id)).toBe(true);
  });
  it('is not a subagent row, a tool result, or a prompt before the row', () => {
    const before = prompt();
    const reply = text('end_turn');
    const side = prompt();
    side.agentId = 'agent-1';
    const result = row('tool_result', { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu' }] } });
    expect(promptAfter([before, reply, side, result], reply.id)).toBe(false);
  });
  it('is not a user row nobody typed: a task notification, a scheduled prompt, a note, a summary', () => {
    const reply = text('end_turn');
    const notice = row('user', {
      type: 'user',
      origin: { kind: 'task-notification' },
      message: { role: 'user', content: '<task-notification>\n<status>completed</status>\n</task-notification>' },
    });
    const scheduled = row('user', { type: 'user', isMeta: true, promptSource: 'system', turnOrigin: 'scheduled', message: { role: 'user', content: 'check the build' } });
    const note = row('user', { type: 'user', isMeta: true, message: { role: 'user', content: '[a note for the model]' } });
    const peer = row('user', { type: 'user', message: { role: 'user', content: '<cross-session-message from="t">hi</cross-session-message>' } });
    const summary = row('user', { type: 'user', isCompactSummary: true, message: { role: 'user', content: 'summary' } });
    expect(promptAfter([reply, notice, scheduled, note, peer, summary], reply.id)).toBe(false);
    expect(promptAfter([reply, notice, scheduled, note, peer, summary, prompt()], reply.id)).toBe(true);
  });
});
