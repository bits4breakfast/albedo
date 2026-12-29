/**
 * Which `user` lines a person wrote (#504): only those take a reader away
 * from the reply they are reading. Lines in the shapes Claude Code 2.1.30x
 * writes, with neutral text.
 */
import { describe, expect, it } from 'vitest';

import { isTypedPrompt } from './adapter';

const user = (content: unknown, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type: 'user', sessionId: 's1', message: { role: 'user', content }, ...extra });

describe('isTypedPrompt', () => {
  it('is a prompt typed in the terminal, sent at once or from Claude Code\'s queue', () => {
    expect(isTypedPrompt(user('please do it', { origin: { kind: 'human' }, promptSource: 'typed' }))).toBe(true);
    expect(isTypedPrompt(user('and this too', { origin: { kind: 'human' }, promptSource: 'queued' }))).toBe(true);
    expect(isTypedPrompt(user([{ type: 'text', text: '[Image #1] look' }], { origin: { kind: 'human' } }))).toBe(true);
  });

  it('is a line with no origin: `!` input, a slash command, an older Claude Code', () => {
    expect(isTypedPrompt(user('<bash-input>git status</bash-input>'))).toBe(true);
    expect(isTypedPrompt(user('<command-name>/review</command-name>'))).toBe(true);
    expect(isTypedPrompt(user('please do it'))).toBe(true);
  });

  it('is not a task notification', () => {
    const note = '<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n</task-notification>';
    expect(isTypedPrompt(user(note, { origin: { kind: 'task-notification' }, promptSource: 'system' }))).toBe(false);
    expect(isTypedPrompt(user(note))).toBe(false);
  });

  it('is not a meta line: a /loop\'s scheduled prompt, a harness note, another session\'s message', () => {
    expect(isTypedPrompt(user('check the build', { isMeta: true, promptSource: 'system', turnOrigin: 'scheduled' }))).toBe(false);
    expect(isTypedPrompt(user('[2 prior /loop wakeups found nothing actionable.]', { isMeta: true }))).toBe(false);
    expect(isTypedPrompt(user('hello from the other task', { isMeta: true, origin: { kind: 'peer' }, promptSource: 'system' }))).toBe(false);
  });

  it('is not an injected message, a compaction summary, a tool result or a stopping line', () => {
    expect(isTypedPrompt(user('<agent-message from="a">done</agent-message>'))).toBe(false);
    expect(isTypedPrompt(user('<cross-session-message from="t">hi</cross-session-message>'))).toBe(false);
    expect(isTypedPrompt(user('This session is being continued…', { isCompactSummary: true }))).toBe(false);
    expect(isTypedPrompt(user([{ type: 'tool_result', tool_use_id: 'tu', content: 'ok' }]))).toBe(false);
    expect(isTypedPrompt(user('[Request interrupted by user]'))).toBe(false);
    expect(isTypedPrompt(user('<local-command-stdout>ok</local-command-stdout>'))).toBe(false);
  });

  it('is not a line whose origin names anyone but a person, whatever its text', () => {
    expect(isTypedPrompt(user('plain text', { origin: { kind: 'peer' } }))).toBe(false);
    expect(isTypedPrompt(user('plain text', { origin: { kind: 'something-new' } }))).toBe(false);
  });

  it('is not an assistant or system line', () => {
    expect(isTypedPrompt(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'hi' }], stop_reason: 'end_turn' } }))).toBe(false);
    expect(isTypedPrompt(JSON.stringify({ type: 'system', subtype: 'turn_duration' }))).toBe(false);
  });
});
