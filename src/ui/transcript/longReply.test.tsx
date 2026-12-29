/**
 * @vitest-environment jsdom
 *
 * A long reply opens at its first line, not its last (#504).
 *
 * jsdom lays nothing out, so this file gives the pane a layout model, as
 * sendScroll.test.tsx does (docs/REGRESSIONS.md, "Send stopped scrolling to
 * the end": scroll behaviour is tested with heights, clamping and scroll
 * events in frame order, not by asserting a handler was called):
 *
 *  - every row the scroller draws has a height (a transcript row by its id,
 *    100px unless the test says otherwise), and the scroller's view is
 *    `view` px tall (0 while hidden);
 *  - `scrollTop` is clamped to what the content allows, and a change to it
 *    fires `scroll` at the next frame;
 *  - a frame runs scroll events, then ResizeObserver for elements whose
 *    size changed.
 *
 * Installed on the prototype before the pane mounts, so its very first
 * commit -- where a task opens -- is laid out too.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Message, TaskStatus } from '../../types';
import type { CaptureUpdate } from '../../capture';

vi.mock('../Terminal', () => ({
  submitPty: vi.fn(async () => true),
  startPty: vi.fn(() => false),
  hasLivePty: vi.fn(() => true),
  ptyLiveSince: vi.fn(() => null),
  usePtyLiveSince: vi.fn(() => null),
  canResume: vi.fn(() => false),
  onPtyPresenceChange: vi.fn(() => () => {}),
}));
vi.mock('../BackgroundWork', () => ({ useBackgroundWork: () => [], backgroundShown: () => [] }));
vi.mock('./OverlayScrollbar', () => ({ default: () => null }));
/** A row with this body draws nothing, as a row whose content is empty does. */
const UNDRAWN = '<undrawn>';
vi.mock('./MessageRow', async (importOriginal) => {
  const real = await importOriginal<typeof import('./MessageRow')>();
  const Row: typeof real.MemoMessageRow = ((props: Parameters<typeof real.MessageRow>[0]) =>
    props.message.body === UNDRAWN ? null : <real.MemoMessageRow {...props} />) as unknown as typeof real.MemoMessageRow;
  return { ...real, MemoMessageRow: Row };
});

/** The database: rows in id order, which is also time order here. */
const db: Message[] = [];
const getMessages = vi.fn(async (opts: { afterId?: number; limit?: number }) => {
  const limit = opts.limit ?? 200;
  if (opts.afterId !== undefined) return db.filter((m) => m.id > opts.afterId!).slice(0, limit).map((m) => ({ ...m }));
  return db.slice(Math.max(0, db.length - limit)).map((m) => ({ ...m }));
});
vi.mock('../../db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../db')>()),
  getMessages: (opts: { afterId?: number; limit?: number }) => getMessages(opts),
}));
vi.mock('../../db/comments', async () => ({
  ...(await vi.importActual<typeof import('../../db/comments')>('../../db/comments')),
  listComments: vi.fn(async () => []),
  onCommentsChanged: vi.fn(() => () => {}),
}));
const captureListeners = new Set<(u: CaptureUpdate) => void>();
vi.mock('../../capture', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../capture')>()),
  onCaptureUpdate: (cb: (u: CaptureUpdate) => void) => {
    captureListeners.add(cb);
    return () => captureListeners.delete(cb);
  },
}));

const { TranscriptPane } = await import('./TranscriptPane');

// --- rows ----------------------------------------------------------------------

const T0 = Date.parse('2026-12-01T10:00:00Z');
/** Row heights by id; 100px when not set. */
const H = new Map<number, number>();

function push(role: Message['role'], line: Record<string, unknown>, body: string, extra: Partial<Message> = {}): Message {
  const id = db.length + 1;
  const m: Message = {
    id,
    taskId: 1,
    sessionId: 's1',
    seq: id * 100,
    role,
    toolName: null,
    targetPath: null,
    body,
    rawJson: JSON.stringify(line),
    agentId: null,
    ts: T0 + id * 1000,
    ...extra,
  };
  db.push(m);
  return m;
}
const prompt = (text = 'please do it') => push('user', { type: 'user', message: { role: 'user', content: text } }, text);
/** Assistant text; `end_turn` is a turn's closing message, `tool_use` text between tool calls. */
const say = (stop: 'end_turn' | 'tool_use', px = 100, text = 'reply text') => {
  const m = push('assistant', { type: 'assistant', message: { id: `m${db.length}`, content: [{ type: 'text', text }], stop_reason: stop } }, text);
  H.set(m.id, px);
  return m;
};
const toolCall = () =>
  push(
    'tool_use',
    { type: 'assistant', message: { id: `t${db.length}`, content: [{ type: 'tool_use', id: `tu${db.length}`, name: 'Bash', input: { command: 'ls' } }], stop_reason: 'tool_use' } },
    'ls',
    { toolName: 'Bash' },
  );
/** Claude Code's lines after a reply: not drawn (turn_duration), and drawn (a local command's output). */
const turnEnd = () => push('system', { type: 'system', subtype: 'turn_duration', durationMs: 4000 }, '');
/** User lines nobody typed: a background task's end, and a /loop's re-sent prompt. */
const taskNotification = () => {
  const text = '<task-notification>\n<task-id>b1</task-id>\n<status>completed</status>\n</task-notification>';
  return push('user', { type: 'user', origin: { kind: 'task-notification' }, promptSource: 'system', message: { role: 'user', content: text } }, text);
};
const scheduledPrompt = (text = 'check the build') =>
  push('user', { type: 'user', isMeta: true, promptSource: 'system', turnOrigin: 'scheduled', message: { role: 'user', content: text } }, text);
const sysNote = (text = 'Compacted the conversation') => push('system', { type: 'system', subtype: 'informational', content: text }, text);

/** Ten rows of history, ending mid-turn: a prompt and a tool call. */
function history(): void {
  for (let i = 0; i < 4; i++) {
    prompt(`question ${i}`);
    say('end_turn', 100, `answer ${i}`);
  }
  prompt('now the long one');
  toolCall();
}

// --- layout --------------------------------------------------------------------

let view = 600;
const tops = new WeakMap<Element, number>();
const scrollPending = new Set<HTMLElement>();
const observers: FakeResizeObserver[] = [];

const isScroller = (el: Element) => el.classList.contains('tx-scroll');
function heightOf(el: Element): number {
  const id = el.getAttribute('data-message-id');
  if (id !== null) return H.get(Number(id)) ?? 100;
  if (el.classList.contains('tx-row-working')) return 30;
  if (el.classList.contains('tx-page-top')) return 20;
  return 0;
}
const contentPx = (s: Element) => [...s.children].reduce((sum, c) => sum + heightOf(c), 0);
function offsetOf(child: Element): number {
  let px = 0;
  for (let c = child.previousElementSibling; c; c = c.previousElementSibling) px += heightOf(c);
  return px;
}
const maxTop = (s: Element) => Math.max(0, contentPx(s) - view);
const clampTop = (s: Element, v: number) => Math.min(Math.max(0, v), maxTop(s));

const PROPS = ['clientHeight', 'scrollHeight', 'scrollTop', 'getBoundingClientRect', 'offsetParent'] as const;
/** What HTMLElement.prototype had of its own before (jsdom keeps `offsetParent` there), put back after. */
const saved = new Map<string, PropertyDescriptor | undefined>();
function installLayout(): void {
  for (const p of PROPS) saved.set(p, Object.getOwnPropertyDescriptor(HTMLElement.prototype, p));
  Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
    configurable: true,
    get(this: HTMLElement) {
      if (isScroller(this)) return view;
      return this.parentElement && isScroller(this.parentElement) ? heightOf(this) : 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
    configurable: true,
    get(this: HTMLElement) {
      return isScroller(this) ? contentPx(this) : 0;
    },
  });
  Object.defineProperty(HTMLElement.prototype, 'scrollTop', {
    configurable: true,
    get(this: HTMLElement) {
      if (!isScroller(this)) return 0;
      // Layout clamps.
      const top = clampTop(this, tops.get(this) ?? 0);
      tops.set(this, top);
      return top;
    },
    set(this: HTMLElement, v: number) {
      if (!isScroller(this) || view === 0) return; // a hidden element does not scroll
      const next = clampTop(this, v);
      if (next !== (tops.get(this) ?? 0)) scrollPending.add(this);
      tops.set(this, next);
    },
  });
  Object.defineProperty(HTMLElement.prototype, 'getBoundingClientRect', {
    configurable: true,
    value(this: HTMLElement) {
      let top = 0;
      let height = 0;
      if (isScroller(this)) height = view;
      else if (this.parentElement && isScroller(this.parentElement)) {
        top = offsetOf(this) - this.parentElement.scrollTop;
        height = heightOf(this);
      }
      return { top, bottom: top + height, left: 0, right: 0, width: 0, height, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
    },
  });
  Object.defineProperty(HTMLElement.prototype, 'offsetParent', {
    configurable: true,
    get(this: HTMLElement) {
      return isScroller(this) && view > 0 ? document.body : null;
    },
  });
}
function removeLayout(): void {
  for (const p of PROPS) {
    const d = saved.get(p);
    if (d) Object.defineProperty(HTMLElement.prototype, p, d);
    else delete (HTMLElement.prototype as unknown as Record<string, unknown>)[p];
  }
}

class FakeResizeObserver {
  private seen = new Map<Element, number>();
  constructor(private cb: ResizeObserverCallback) {
    observers.push(this);
  }
  observe(el: Element) {
    this.seen.set(el, (el as HTMLElement).clientHeight);
  }
  unobserve(el: Element) {
    this.seen.delete(el);
  }
  disconnect() {
    this.seen.clear();
  }
  check() {
    const changed: ResizeObserverEntry[] = [];
    for (const [el, h] of this.seen) {
      const now = (el as HTMLElement).clientHeight;
      if (now !== h) {
        this.seen.set(el, now);
        changed.push({ target: el } as ResizeObserverEntry);
      }
    }
    if (changed.length > 0) this.cb(changed, this as unknown as ResizeObserver);
  }
}

/** One browser frame: scroll events, then ResizeObserver. */
function frame(): void {
  act(() => {
    for (const el of [...scrollPending]) {
      scrollPending.delete(el);
      fireEvent.scroll(el);
    }
    for (const ro of [...observers]) ro.check();
  });
}
function frames(n = 3): void {
  for (let i = 0; i < n; i++) frame();
}

const scroller = () => document.querySelector('.tx-scroll') as HTMLElement;
const atEnd = () => scroller().scrollTop === maxTop(scroller());
const pillShown = () => screen.queryByRole('button', { name: /Latest/ }) !== null;
const rowEl = (m: Message) => scroller().querySelector(`[data-message-id="${m.id}"]`) as HTMLElement;
/** Where the view stops for a reply: its first row, 12px below the top. */
const startOf = (m: Message) => offsetOf(rowEl(m)) - 12;

function Pane({ status = 'running', seenAt, sessionId = 's1' }: { status?: TaskStatus; seenAt?: number | null; sessionId?: string }) {
  return <TranscriptPane taskId={1} sessionId={sessionId} status={status} seenAt={seenAt} />;
}

async function open(props: { status?: TaskStatus; seenAt?: number | null } = {}) {
  const r = render(<Pane {...props} />);
  await waitFor(() => expect(document.querySelectorAll('.tx-scroll [data-message-id]').length).toBeGreaterThan(0));
  frames();
  return r;
}

/** Rows written since: the capture watcher says so, the pane reads its tail. */
async function arrive(until: Message): Promise<void> {
  act(() => {
    for (const cb of [...captureListeners]) cb({ sessionId: 's1' } as CaptureUpdate);
  });
  await waitFor(() => expect(rowEl(until)).not.toBeNull());
  frames();
}

beforeEach(() => {
  db.length = 0;
  H.clear();
  view = 600;
  scrollPending.clear();
  observers.length = 0;
  captureListeners.clear();
  getMessages.mockClear();
  vi.stubGlobal('ResizeObserver', FakeResizeObserver);
  installLayout();
  const data = new Map<string, string>();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, v),
      removeItem: (k: string) => void data.delete(k),
      clear: () => data.clear(),
    },
  });
});
afterEach(() => {
  cleanup();
  removeLayout();
  vi.unstubAllGlobals();
});

describe('a reply arriving while you follow the end (#504)', () => {
  it('taller than the pane: the view stops at its first line, and the Latest pill shows', async () => {
    history();
    await open();
    expect(atEnd()).toBe(true);
    expect(pillShown()).toBe(false);

    const reply = say('end_turn', 1500);
    turnEnd();
    await arrive(reply);
    expect(scroller().scrollTop).toBe(startOf(reply));
    expect(atEnd()).toBe(false);
    expect(pillShown()).toBe(true);
  });

  it('rows after it in the same step do not pull the view down', async () => {
    history();
    await open();
    const reply = say('end_turn', 1500);
    sysNote('a note drawn after the reply');
    turnEnd();
    const after = sysNote('another one');
    await arrive(after);
    expect(scroller().scrollTop).toBe(startOf(reply));
    expect(pillShown()).toBe(true);
  });

  it('stays at the reply when the turn ends, more rows land and a card takes room below', async () => {
    history();
    const r = await open();
    const reply = say('end_turn', 1500);
    await arrive(reply);
    const at = startOf(reply);
    expect(scroller().scrollTop).toBe(at);

    // The status goes idle: the working line goes, the pane commits.
    r.rerender(<Pane status="idle" />);
    frames();
    expect(scroller().scrollTop).toBe(at);
    // A line Claude Code writes later, in a step of its own.
    const later = sysNote('Compacted the conversation');
    await arrive(later);
    expect(scroller().scrollTop).toBe(at);
    // A waiting card under the transcript makes its view shorter.
    view = 420;
    frames();
    expect(scroller().scrollTop).toBe(at);
    expect(pillShown()).toBe(true);
  });

  it('only just taller than the pane: its own scroll does not read as following, so it stays', async () => {
    history();
    const r = await open();
    // 590px, with the 30px working line under it: stopped 12px above it, the
    // view ends 32px short of the end, inside the distance that counts as
    // "following" (56px).
    const reply = say('end_turn', 590);
    await arrive(reply);
    const at = startOf(reply);
    expect(scroller().scrollTop).toBe(at);
    expect(maxTop(scroller()) - at).toBeLessThan(56);
    r.rerender(<Pane status="idle" />);
    frames();
    expect(scroller().scrollTop).toBe(at);
    expect(pillShown()).toBe(true);
  });

  it('one that fits: the view follows to the end, as before', async () => {
    history();
    await open();
    const reply = say('end_turn', 200);
    turnEnd();
    await arrive(reply);
    expect(atEnd()).toBe(true);
    expect(pillShown()).toBe(false);
  });

  it('while the turn runs, long text between tool calls is followed to the end', async () => {
    history();
    await open();
    const step = say('tool_use', 1500, 'let me look at the files first');
    const call = toolCall();
    await arrive(call);
    expect(rowEl(step)).not.toBeNull();
    expect(atEnd()).toBe(true);
    expect(pillShown()).toBe(false);
  });

  it('⌥⌘↓ and the pill still go to the end, and following resumes', async () => {
    history();
    await open();
    const reply = say('end_turn', 1500);
    await arrive(reply);
    expect(atEnd()).toBe(false);

    const e = new KeyboardEvent('keydown', { key: 'ArrowDown', code: 'ArrowDown', metaKey: true, altKey: true, bubbles: true, cancelable: true });
    act(() => void window.dispatchEvent(e));
    frames();
    expect(e.defaultPrevented).toBe(true);
    expect(atEnd()).toBe(true);
    expect(pillShown()).toBe(false);

    // Following again: what comes next is followed, and the reply is not placed twice.
    prompt('thanks');
    const next = toolCall();
    await arrive(next);
    expect(atEnd()).toBe(true);

    const second = say('end_turn', 1500);
    await arrive(second);
    expect(scroller().scrollTop).toBe(startOf(second));
    fireEvent.click(screen.getByRole('button', { name: /Latest/ }));
    frames();
    expect(atEnd()).toBe(true);
    expect(pillShown()).toBe(false);
  });

  it('holds the reply at the top while a row above it changes height, until you scroll', async () => {
    history();
    await open();
    const above = db[db.length - 1]!; // the tool call, just above the reply
    const reply = say('end_turn', 1500);
    await arrive(reply);
    const before = scroller().scrollTop;
    expect(before).toBe(startOf(reply));

    // A highlighted block or an image above the reply lays out taller.
    H.set(above.id, 260);
    frames();
    expect(scroller().scrollTop).toBe(before + 160);
    expect(scroller().scrollTop).toBe(startOf(reply));

    // Your own scroll lets go: the view is yours from then on.
    act(() => {
      scroller().scrollTop = 300;
    });
    frames();
    H.set(above.id, 400);
    frames();
    expect(scroller().scrollTop).toBe(300);
  });

  it('arriving while the pane is hidden, it is placed when the pane is shown', async () => {
    history();
    await open();
    view = 0;
    frames();
    const reply = say('end_turn', 1500);
    await arrive(reply);
    view = 600;
    frames();
    expect(scroller().scrollTop).toBe(startOf(reply));
    expect(pillShown()).toBe(true);
  });

  it('arriving while hidden, it is placed even when a scroll event on the way back in comes first', async () => {
    history();
    await open();
    view = 0;
    frames();
    const reply = say('end_turn', 1500);
    turnEnd();
    await arrive(reply);
    // WebKit can fire `scroll` as the pane comes back, before its
    // ResizeObserver runs: the view is short of the new end then.
    view = 600;
    scrollPending.add(scroller());
    frames();
    expect(scroller().scrollTop).toBe(startOf(reply));
    expect(pillShown()).toBe(true);
  });

  it('one that fit, then grew in a later step while you still follow the end: placed then', async () => {
    history();
    await open();
    const first = say('end_turn', 200, 'the start of it');
    await arrive(first);
    expect(atEnd()).toBe(true);

    const rest = say('end_turn', 1500, 'and much more');
    turnEnd();
    await arrive(rest);
    expect(scroller().scrollTop).toBe(startOf(first));
    expect(pillShown()).toBe(true);
  });

  it('one that fit and grew after you scrolled away from the end: never placed', async () => {
    history();
    const r = await open();
    const first = say('end_turn', 200, 'the start of it');
    await arrive(first);
    expect(atEnd()).toBe(true);
    act(() => {
      scroller().scrollTop = 100;
    });
    frames();

    const rest = say('end_turn', 1500, 'and much more');
    await arrive(rest);
    expect(scroller().scrollTop).toBe(100);
    // Back down to the end yourself: it stays there.
    act(() => {
      scroller().scrollTop = scroller().scrollHeight;
    });
    frames();
    r.rerender(<Pane status="idle" />);
    frames();
    expect(atEnd()).toBe(true);
  });

  it('whose first text row draws nothing: the view stops at its first row drawn', async () => {
    history();
    await open();
    const empty = say('end_turn', 0, UNDRAWN);
    const text = say('end_turn', 1500);
    await arrive(text);
    expect(rowEl(empty)).toBeNull();
    expect(scroller().scrollTop).toBe(startOf(text));
    expect(pillShown()).toBe(true);
  });
});

describe('a new prompt below a reply the view is held at (#504)', () => {
  it('typed in the terminal or released from the outbox: the hold ends, and the view follows the turn', async () => {
    history();
    await open();
    const reply = say('end_turn', 1500);
    turnEnd();
    await arrive(reply);
    expect(scroller().scrollTop).toBe(startOf(reply));

    const typed = prompt('and one more thing');
    await arrive(typed);
    expect(atEnd()).toBe(true);
    expect(pillShown()).toBe(false);
    const call = toolCall();
    await arrive(call);
    expect(atEnd()).toBe(true);
  });

  it.each([
    ['a task notification', () => taskNotification()],
    ['a /loop\'s scheduled prompt', () => scheduledPrompt()],
  ])('%s, which nobody typed, does not move the view; a prompt typed after it does', async (_, write) => {
    history();
    await open();
    const reply = say('end_turn', 1500);
    turnEnd();
    await arrive(reply);
    const at = startOf(reply);
    expect(scroller().scrollTop).toBe(at);

    const row = write();
    await arrive(row);
    expect(scroller().scrollTop).toBe(at);
    expect(pillShown()).toBe(true);

    const typed = prompt('and one more thing');
    await arrive(typed);
    expect(atEnd()).toBe(true);
    expect(pillShown()).toBe(false);
  });

  it('typed while the pane is hidden: shown again, the view is at the end and follows', async () => {
    history();
    await open();
    const reply = say('end_turn', 1500);
    turnEnd();
    await arrive(reply);
    expect(scroller().scrollTop).toBe(startOf(reply));
    view = 0;
    frames();

    const typed = prompt('and one more thing');
    await arrive(typed);
    view = 600;
    frames();
    expect(atEnd()).toBe(true);
    expect(pillShown()).toBe(false);
    const call = toolCall();
    await arrive(call);
    expect(atEnd()).toBe(true);
  });

  it('held while hidden with nothing typed: shown again, the view is still at the reply', async () => {
    history();
    await open();
    const reply = say('end_turn', 1500);
    turnEnd();
    await arrive(reply);
    view = 0;
    frames();
    const notice = taskNotification();
    await arrive(notice);
    view = 600;
    frames();
    expect(scroller().scrollTop).toBe(startOf(reply));
    expect(pillShown()).toBe(true);
  });

  it('once you have scrolled within the reply yourself, the view stays yours', async () => {
    history();
    await open();
    const reply = say('end_turn', 1500);
    await arrive(reply);
    const at = startOf(reply) + 200;
    act(() => {
      scroller().scrollTop = at;
    });
    frames();

    const typed = prompt('and one more thing');
    await arrive(typed);
    expect(scroller().scrollTop).toBe(at);
    expect(pillShown()).toBe(true);
  });
});

describe('the pane switching session on the same task (#504)', () => {
  it('/clear or /resume does not place a reply already dealt with again', async () => {
    history();
    // Opened before the reply was written: App's seenAt can still say so.
    const seenAt = T0;
    const r = await open({ seenAt });
    const reply = say('end_turn', 1500);
    turnEnd();
    await arrive(reply);
    expect(scroller().scrollTop).toBe(startOf(reply));
    // Read it, then down to the end.
    fireEvent.click(screen.getByRole('button', { name: /Latest/ }));
    frames();
    expect(atEnd()).toBe(true);

    // The task moves to another session; the task-scoped window still holds the reply.
    r.rerender(<Pane seenAt={seenAt} sessionId="s2" />);
    await waitFor(() => expect(rowEl(reply)).not.toBeNull());
    frames();
    expect(atEnd()).toBe(true);
    expect(pillShown()).toBe(false);
  });
});

describe('a reply arriving while you are scrolled up (#504)', () => {
  it('never moves the view, then or once you come back down', async () => {
    history();
    const r = await open();
    act(() => {
      scroller().scrollTop = 100;
    });
    frames();
    expect(pillShown()).toBe(true);

    const reply = say('end_turn', 1500);
    turnEnd();
    await arrive(reply);
    expect(scroller().scrollTop).toBe(100);

    // Down to the end yourself: following, and the reply is not placed late.
    act(() => {
      scroller().scrollTop = scroller().scrollHeight;
    });
    frames();
    expect(pillShown()).toBe(false);
    r.rerender(<Pane status="idle" />);
    frames();
    expect(atEnd()).toBe(true);
  });
});

describe('opening a task (#504)', () => {
  function withLongReply(): Message {
    history();
    const reply = say('end_turn', 1500);
    turnEnd();
    return reply;
  }

  it('whose newest reply you have not seen, and is longer than the pane: opens at its start', async () => {
    const reply = withLongReply();
    await open({ status: 'idle', seenAt: reply.ts - 60_000 });
    expect(scroller().scrollTop).toBe(startOf(reply));
    expect(pillShown()).toBe(true);
  });

  it('never opened before: opens at the reply too', async () => {
    const reply = withLongReply();
    await open({ status: 'idle', seenAt: null });
    expect(scroller().scrollTop).toBe(startOf(reply));
  });

  it('whose newest reply you have seen: opens at the end, as before', async () => {
    const reply = withLongReply();
    await open({ status: 'idle', seenAt: reply.ts + 5_000 });
    expect(atEnd()).toBe(true);
    expect(pillShown()).toBe(false);
  });

  it('unseen but short: opens at the end', async () => {
    history();
    const reply = say('end_turn', 200);
    await open({ status: 'idle', seenAt: reply.ts - 60_000 });
    expect(atEnd()).toBe(true);
    expect(pillShown()).toBe(false);
  });

  it('with no seen time given: opens at the end', async () => {
    withLongReply();
    await open({ status: 'idle' });
    expect(atEnd()).toBe(true);
  });

  it('the seen time is the one it opened with, not the one marked just after', async () => {
    const reply = withLongReply();
    const r = await open({ status: 'idle', seenAt: reply.ts - 60_000 });
    const at = scroller().scrollTop;
    // App marks the task seen once it is open: the pane does not jump.
    r.rerender(<Pane status="idle" seenAt={Date.now()} />);
    frames();
    expect(scroller().scrollTop).toBe(at);
  });
});
