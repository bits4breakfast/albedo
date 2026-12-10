/**
 * @vitest-environment jsdom
 *
 * The task list's filter (#493), driven through what a person uses: the
 * magnifier, ⌘F from wherever focus is (but not the editor), `/` from the
 * list, typing, ↓ / ↑ / ↩ and Esc in the field, Clear Filter. Sample data is
 * made up.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { Terminal as XTerm } from '@xterm/xterm';
import { EditorView } from '@codemirror/view';
import { search } from '@codemirror/search';
import type { Task } from '../types';
import { TASK_TERMINAL_ATTR, taskTerminalTakesKey } from './shortcuts';

vi.mock('../gh/prStore', () => ({
  getPrStatus: () => null,
  usePrPolling: () => {},
  usePrStatusVersion: () => 0,
}));
vi.mock('../git/branchSync', () => ({ useBranchSync: () => {} }));

const { default: TaskList } = await import('./TaskList');

// jsdom has no layout; the list scrolls rows into view.
Element.prototype.scrollIntoView ??= () => {};
// xterm asks for it; jsdom has none.
if (typeof window.matchMedia !== 'function') {
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: () => ({ matches: false, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {} }),
  });
}

let stored: Map<string, string>;
beforeEach(() => {
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15');
  // Its own store per test (REGRESSIONS: "a different Node"), and proof nothing is kept in it.
  stored = new Map();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => stored.get(k) ?? null,
      setItem: (k: string, v: string) => void stored.set(k, String(v)),
      removeItem: (k: string) => void stored.delete(k),
    },
  });
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const base = {
  projectId: 1, repoPath: '/r/app', sessionId: null, createdBranch: false, baseBranch: 'main', ownsWorktree: true,
  kind: 'work', status: 'idle', createdAt: 1, seenAt: null, summary: null, reviewUrl: null, apiError: null,
  apiErrorText: null, spunFromTaskId: null, pinnedPosition: null,
} as const;
const task = (id: number, title: string, branch: string, over: Partial<Task> = {}): Task => ({
  ...base, id, title, branch, worktreePath: `/w/${branch}`, lastActivityAt: 100 - id, ...over,
});
const tasks: Task[] = [
  task(1, 'ABC-2733 Split invoice export by period', 'abc-2733-invoice', { status: 'running' }),
  task(2, 'ABC-2791 Export: add currency column', 'abc-2791-currency', { status: 'running' }),
  task(3, 'ABC-2559 Retry webhook deliveries', 'abc-2559-webhook-retry', { status: 'blocked' }),
  task(4, 'Fix flaky date picker test', 'fix-date-picker', { status: 'blocked', summary: 'The calendar test fails at midnight' }),
  task(5, 'ABC-2557 Settings page copy', 'abc-2557-settings', { pinnedPosition: 1 }),
  task(6, 'ABC-2702 Rate limit the public API', 'abc-2702-rate-limit'),
  task(7, 'Explore queue backpressure', 'main', { kind: 'chat' }),
  task(8, 'ABC-2558 Settings page icons', 'abc-2558-icons', { pinnedPosition: 2 }),
];

function setup(selectedId: number | null = null) {
  const onSelect = vi.fn();
  const onNew = vi.fn();
  const onDropPin = vi.fn();
  render(
    <div>
      <TaskList tasks={tasks} selectedId={selectedId} onSelect={onSelect} onNew={onNew} onDropPin={onDropPin} />
      <textarea aria-label="message" />
    </div>,
  );
  return { onSelect, onNew, onDropPin };
}

const cmdF = (target: Element = document.body) => fireEvent.keyDown(target, { key: 'f', code: 'KeyF', metaKey: true });
const field = () => screen.queryByRole('textbox', { name: 'Filter Tasks' }) as HTMLInputElement | null;
const type = (text: string) => fireEvent.change(field()!, { target: { value: text } });
const key = (k: string, more: Record<string, unknown> = {}) => fireEvent.keyDown(field()!, { key: k, ...more });
const rowIds = () => Array.from(document.querySelectorAll('.task-row')).map((el) => Number(el.getAttribute('data-task-id')));
const groups = () => screen.queryAllByRole('group').map((g) => g.querySelector('.group-label > span:not(.group-count)')?.textContent);
const highlighted = () => Number(document.querySelector('[data-filter-hl="true"]')?.getAttribute('data-task-id'));
const count = () => document.querySelector('.task-filter [role="status"]')?.textContent;
const listRoot = () => document.querySelector('.tasklist') as HTMLElement;

describe('opening the filter (#493)', () => {
  it('the magnifier in the head opens it in the tabs’ place, focused', () => {
    setup();
    const button = screen.getByRole('button', { name: 'Filter Tasks' });
    expect(button.getAttribute('title')).toBe('Filter Tasks (⌘F)');
    expect(field()).toBeNull();
    fireEvent.click(button);
    expect(document.activeElement).toBe(field());
    expect(screen.queryByRole('tablist')).toBeNull();
    expect(field()!.placeholder).toBe('Filter Building');
  });

  it('⌘F opens and focuses it from anywhere, the message box too; again, it selects what is typed', () => {
    setup();
    const message = screen.getByRole('textbox', { name: 'message' });
    message.focus();
    expect(cmdF(message)).toBe(false); // handled
    expect(document.activeElement).toBe(field());
    type('2733');
    message.focus();
    cmdF(message);
    expect(document.activeElement).toBe(field());
    expect(field()!.value).toBe('2733');
    expect([field()!.selectionStart, field()!.selectionEnd]).toEqual([0, 4]);
  });

  it('⌘F from the task terminal opens it, and the pty gets nothing', () => {
    setup();
    // A real xterm, wired and marked as Terminal.tsx wires and marks it.
    const host = document.body.appendChild(document.createElement('div'));
    const term = new XTerm();
    const pty: string[] = [];
    term.onData((d) => void pty.push(d));
    term.attachCustomKeyEventHandler(taskTerminalTakesKey);
    term.open(host);
    term.textarea!.setAttribute(TASK_TERMINAL_ATTR, '');
    try {
      term.textarea!.focus();
      fireEvent.keyDown(term.textarea!, { key: 'f', code: 'KeyF', keyCode: 70, metaKey: true });
      expect(document.activeElement).toBe(field());
      expect(pty).toEqual([]);
    } finally {
      term.dispose();
      host.remove();
    }
  });

  it('⌘F in the editor is its own find: the filter stays closed', () => {
    setup();
    const host = document.body.appendChild(document.createElement('div'));
    const view = new EditorView({ doc: 'const a = 1;\n', extensions: [search({ top: true })], parent: host });
    try {
      view.focus();
      cmdF(view.contentDOM);
      expect(field()).toBeNull();
      // Its search panel's field too.
      const panelField = host.querySelector('.cm-editor')!.appendChild(document.createElement('input'));
      cmdF(panelField);
      expect(field()).toBeNull();
    } finally {
      view.destroy();
      host.remove();
    }
  });

  it('⌘F does nothing under a modal dialog, and refuses Control and Option', () => {
    setup();
    const dialog = document.body.appendChild(document.createElement('div'));
    dialog.setAttribute('aria-modal', 'true');
    cmdF();
    dialog.remove();
    fireEvent.keyDown(document.body, { key: 'f', code: 'KeyF', ctrlKey: true });
    fireEvent.keyDown(document.body, { key: 'ƒ', code: 'KeyF', metaKey: true, altKey: true });
    expect(field()).toBeNull();
  });

  it('/ opens it from the list -- the list itself or a row -- and nowhere else', () => {
    setup();
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'message' }), { key: '/' });
    fireEvent.keyDown(document.body, { key: '/' });
    expect(field()).toBeNull();
    fireEvent.keyDown(listRoot(), { key: '/' });
    expect(document.activeElement).toBe(field());
    // In the field, / is a character like any other.
    expect(key('/')).toBe(true);
    key('Escape');
    expect(field()).toBeNull();
    fireEvent.keyDown(document.querySelector('[data-task-id="3"]')!, { key: '/' });
    expect(document.activeElement).toBe(field());
  });

  it('⌘F on the rail opens the list to show the field', () => {
    const onCollapsedChange = vi.fn();
    const props = { tasks, selectedId: null, onSelect: () => {}, onNew: () => {}, onCollapsedChange };
    const r = render(<TaskList {...props} collapsed />);
    cmdF();
    expect(onCollapsedChange).toHaveBeenCalledWith(false);
    r.rerender(<TaskList {...props} collapsed={false} />);
    expect(document.activeElement).toBe(field());
  });

  it('is off on the rail, which shows every task: ⌘1–9 and ⌘] walk the whole list', () => {
    const onSelect = vi.fn();
    const props = { tasks, selectedId: null, onSelect, onNew: () => {}, onCollapsedChange: () => {} };
    const r = render(<TaskList {...props} collapsed={false} />);
    const full = rowIds();
    cmdF();
    type('27');
    expect(rowIds()).not.toEqual(full);
    r.rerender(<TaskList {...props} collapsed />);
    fireEvent.keyDown(document.body, { key: '1', metaKey: true });
    fireEvent.keyDown(document.body, { key: '5', metaKey: true });
    expect(onSelect.mock.calls.map((c) => c[0])).toEqual([full[0], full[4]]);
    // Expanded again, the text is still there and filters again.
    r.rerender(<TaskList {...props} collapsed={false} />);
    expect(field()!.value).toBe('27');
    expect(rowIds().sort()).toEqual([1, 2, 6]);
  });

  it('is not kept: nothing is stored, and a new list starts closed', () => {
    setup();
    cmdF();
    type('2733');
    expect([...stored.values()].some((v) => v.includes('2733'))).toBe(false);
    cleanup();
    setup();
    expect(field()).toBeNull();
    expect(rowIds()).toHaveLength(8);
  });
});

describe('filtering (#493)', () => {
  it('hides the rows that do not match and the groups left empty, Pinned too, and counts', () => {
    setup();
    expect(groups()).toEqual(['Needs You', 'Pinned', 'Running', 'Idle']);
    cmdF();
    expect(count()).toBe('');
    type('27');
    expect(rowIds().sort()).toEqual([1, 2, 6]);
    expect(groups()).toEqual(['Running', 'Idle']);
    expect(count()).toBe('3 of 8');
    // Digits alone find the key; each match is marked.
    expect(Array.from(document.querySelectorAll('mark.task-hit')).map((m) => m.textContent)).toEqual(['27', '27', '27']);
    type('2557');
    expect(groups()).toEqual(['Pinned']);
    expect(count()).toBe('1 of 8');
    // Case does not matter, and the list stays a listbox of options.
    type('SPLIT INVOICE');
    expect(rowIds()).toEqual([1]);
    expect(screen.getByRole('listbox', { name: 'Tasks' })).toBeTruthy();
    expect(screen.getAllByRole('option')).toHaveLength(1);
  });

  it('says where it matched when the title does not: the branch, or the summary', () => {
    setup();
    cmdF();
    type('webhook-r');
    expect(rowIds()).toEqual([3]);
    const line = document.querySelector('[data-task-id="3"] .task-found')!;
    expect(line.textContent).toBe('branch abc-2559-webhook-retry');
    expect(line.querySelector('mark')!.textContent).toBe('webhook-r');
    type('midnight');
    expect(rowIds()).toEqual([4]);
    expect(document.querySelector('[data-task-id="4"] .task-found')!.textContent).toBe('The calendar test fails at midnight');
    // A title match needs no second line.
    type('webhook');
    expect(document.querySelector('[data-task-id="3"] .task-found')).toBeNull();
    // A chat has no branch to match.
    type('main');
    expect(rowIds()).toEqual([]);
  });

  it('with no match, says so, and Clear Filter brings every row back, the field still open', () => {
    setup();
    cmdF();
    type('3100');
    expect(rowIds()).toEqual([]);
    expect(screen.getByText('No task matches “3100”.')).toBeTruthy();
    expect(count()).toBe('0 of 8');
    fireEvent.click(screen.getByRole('button', { name: 'Clear Filter' }));
    expect(field()!.value).toBe('');
    expect(document.activeElement).toBe(field());
    expect(rowIds()).toHaveLength(8);
  });
});

describe('keys in the field (#493)', () => {
  it('the first match is highlighted as the text changes; ↓ / ↑ and ⌃N / ⌃P move it, to the ends', () => {
    const { onNew } = setup();
    cmdF();
    type('27');
    expect(highlighted()).toBe(1);
    expect(field()!.getAttribute('aria-activedescendant')).toBe('task-row-1');
    key('ArrowDown');
    expect(highlighted()).toBe(2);
    key('n', { code: 'KeyN', ctrlKey: true });
    expect(highlighted()).toBe(6);
    key('ArrowDown');
    expect(highlighted()).toBe(6);
    key('p', { code: 'KeyP', ctrlKey: true });
    expect(highlighted()).toBe(2);
    key('ArrowUp');
    key('ArrowUp');
    expect(highlighted()).toBe(1);
    // ⌃N moved the highlight; it never reached the window's New Task.
    expect(onNew).not.toHaveBeenCalled();
    // New text: the first match again, wherever the highlight was.
    key('ArrowDown');
    type('2');
    expect(highlighted()).toBe(3);
  });

  it('↩ opens the highlighted task and keeps the filter', () => {
    const { onSelect } = setup();
    cmdF();
    type('27');
    key('ArrowDown');
    key('Enter');
    expect(onSelect).toHaveBeenCalledWith(2);
    expect(field()!.value).toBe('27');
    expect(rowIds().sort()).toEqual([1, 2, 6]);
  });

  it('Esc clears the text, and again closes the field and gives the keyboard back to the list; neither reaches the window', () => {
    setup();
    const heard: string[] = [];
    const onWindow = (e: KeyboardEvent) => void (e.key === 'Escape' && heard.push(e.key));
    window.addEventListener('keydown', onWindow);
    try {
      cmdF();
      type('27');
      expect(key('Escape')).toBe(false); // handled: full screen stays (#267)
      expect(field()!.value).toBe('');
      expect(rowIds()).toHaveLength(8);
      key('Escape');
      expect(field()).toBeNull();
      expect(document.activeElement).toBe(listRoot());
      expect(screen.getByRole('tablist')).toBeTruthy();
      // The editor closes its file on a window Esc: these never got there.
      expect(heard).toEqual([]);
    } finally {
      window.removeEventListener('keydown', onWindow);
    }
  });

  it('an Esc that ends a composition, or with Shift, does nothing to the field and never reaches the window', () => {
    setup();
    const heard: string[] = [];
    const onWindow = (e: KeyboardEvent) => void (e.key === 'Escape' && heard.push(e.key));
    window.addEventListener('keydown', onWindow);
    try {
      cmdF();
      type('27');
      key('Escape', { isComposing: true });
      key('Escape', { keyCode: 229 });
      expect(field()!.value).toBe('27');
      expect(key('Escape', { shiftKey: true })).toBe(false); // handled: full screen stays
      expect(field()!.value).toBe('27');
      expect(heard).toEqual([]);
    } finally {
      window.removeEventListener('keydown', onWindow);
    }
  });

  it('✕ clears and closes at once', () => {
    setup();
    cmdF();
    type('27');
    fireEvent.click(screen.getByRole('button', { name: 'Clear and Close the Filter' }));
    expect(field()).toBeNull();
    expect(rowIds()).toHaveLength(8);
    cmdF();
    expect(field()!.value).toBe('');
  });

  it('typing j or k types, and does not move the selection', () => {
    const { onSelect } = setup(1);
    cmdF();
    key('j');
    key('k');
    expect(onSelect).not.toHaveBeenCalled();
  });
});

describe('the list’s own keys with a filter on (#493)', () => {
  it('j / k, ⌘] and ⌘1–9 walk the rows on screen', () => {
    const { onSelect } = setup(1);
    cmdF();
    type('27');
    // Running: 1, 2; Idle: 6.
    fireEvent.keyDown(listRoot(), { key: 'j' });
    fireEvent.keyDown(document.body, { key: ']', metaKey: true });
    fireEvent.keyDown(document.body, { key: '3', metaKey: true });
    fireEvent.keyDown(document.body, { key: '4', metaKey: true });
    expect(onSelect.mock.calls.map((c) => c[0])).toEqual([2, 2, 6]);
    // The hints say the same numbers.
    expect(within(document.querySelector('[data-task-id="6"]') as HTMLElement).getByText('⌘3')).toBeTruthy();
  });

  it('Pinned rows do not drag while it filters', () => {
    const { onDropPin } = setup();
    cmdF();
    type('ABC-255');
    expect(rowIds().sort()).toEqual([3, 5, 8]);
    const row = document.querySelector('[data-task-id="5"]')!;
    fireEvent.pointerDown(row, { button: 0, pointerId: 1, clientY: 10 });
    fireEvent.pointerMove(window, { pointerId: 1, buttons: 1, clientY: 60 });
    fireEvent.pointerUp(window, { pointerId: 1 });
    expect(document.querySelector('[data-pin-drag="true"]')).toBeNull();
    expect(onDropPin).not.toHaveBeenCalled();
  });
});
