/**
 * @vitest-environment jsdom
 *
 * Pinned tasks in the list (#469): the Pinned group after Needs You and
 * Stopped on an Error, its rows in the user's order saying their state, a
 * pinned task that waits on you shown there with a pin, the row menu's Pin,
 * reordering by drag within Pinned only, and the rail's Pinned circle.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { Task } from '../types';
import type { PrState, PrStatus } from '../gh/prStatus';
import type { TaskSignals } from './useTasks';

const prs = vi.hoisted(() => new Map<number, PrState>());
const prExtra = vi.hoisted(() => new Map<number, Partial<PrStatus>>());
vi.mock('../gh/prStore', () => ({
  getPrStatus: (id: number): PrStatus | null => {
    const state = prs.get(id);
    return state
      ? { number: id, url: 'u', title: 'p', state, headRefName: 'b', baseRefName: 'main', headSha: '', mergedAt: null, review: null, checks: { kind: 'none' }, lines: [], ...prExtra.get(id) }
      : null;
  },
  usePrPolling: () => {},
  usePrStatusVersion: () => 0,
}));
vi.mock('../git/branchSync', () => ({ useBranchSync: () => {} }));

Element.prototype.scrollIntoView = () => {};

const { default: TaskList } = await import('./TaskList');
const { setWorkProbeForTests } = await import('../git/reviewWork');

/*
 * Rows 30px tall, stacked in DOM order within their group: enough layout
 * for the drag to find the row under the pointer, and it follows the
 * preview's order as the real list does.
 */
const realRect = Element.prototype.getBoundingClientRect;
beforeEach(() => {
  prs.clear();
  prExtra.clear();
  setWorkProbeForTests(async () => false);
  Element.prototype.getBoundingClientRect = function (this: Element) {
    if (this.hasAttribute('data-task-id')) {
      const rows = [...(this.parentElement?.querySelectorAll(':scope > [data-task-id]') ?? [])];
      const top = rows.indexOf(this) * 30;
      return { top, bottom: top + 30, height: 30, left: 0, right: 300, width: 300, x: 0, y: top, toJSON: () => ({}) } as DOMRect;
    }
    return realRect.call(this);
  };
});
afterEach(() => {
  cleanup();
  Element.prototype.getBoundingClientRect = realRect;
});

const base = {
  projectId: 1, repoPath: '/r/app', sessionId: null, createdBranch: false, baseBranch: 'main',
  ownsWorktree: true, kind: 'work', status: 'idle', createdAt: 1, lastActivityAt: 1, seenAt: 1_000, summary: null, reviewUrl: null, apiError: null, apiErrorText: null, spunFromTaskId: null, pinnedPosition: null,
} as const;
const row = (id: number, title: string, over: Partial<Task> = {}): Task => ({
  ...base, id, title, branch: `b${id}`, worktreePath: `/w/${id}`, ...over,
});

const tasks: Task[] = [
  row(1, 'Asks to run tests', { status: 'blocked', pinnedPosition: 0.5 }),
  row(2, 'Overloaded', { apiError: 'overloaded', apiErrorText: 'API Error: Overloaded' }),
  row(3, 'Working', { status: 'running' }),
  row(10, 'Pinned and running', { status: 'running', pinnedPosition: 2 }),
  row(11, 'Pinned and idle', { pinnedPosition: 1, lastActivityAt: 5 }),
  row(12, 'Pinned PR approved', { pinnedPosition: 3 }),
  row(13, 'Pinned chat', { kind: 'chat', branch: '', pinnedPosition: 4 }),
  row(20, 'Quiet one'),
];
const signals = new Map<number, TaskSignals>();

function groups(container: HTMLElement): [string, string[]][] {
  return [...container.querySelectorAll('.group-label')].map((label) => [
    label.querySelector('span:nth-child(2)')?.textContent ?? '',
    [...(label.parentElement?.querySelectorAll('[data-task-id]') ?? [])].map((r) => r.getAttribute('data-task-id') ?? ''),
  ]);
}

const rowEl = (container: HTMLElement, id: number) => container.querySelector(`[data-task-id="${id}"]`) as HTMLElement;

async function renderList(props: Partial<Parameters<typeof TaskList>[0]> = {}) {
  prs.set(12, 'open');
  prExtra.set(12, { review: 'approved' });
  const onSelect = vi.fn();
  const onDropPin = vi.fn();
  const view = render(
    <TaskList
      tasks={tasks}
      signals={signals}
      selectedId={null}
      onSelect={onSelect}
      onNew={() => {}}
      onDropPin={onDropPin}
      actions={{ archive: () => {}, pin: vi.fn(), pinMove: () => null }}
      {...props}
    />,
  );
  await act(async () => {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  });
  return { ...view, onSelect, onDropPin };
}

describe('the Pinned group (#469)', () => {
  it('sits after Needs You and Stopped on an Error, before Running, in the pinned order', async () => {
    const { container } = await renderList();
    expect(groups(container)).toEqual([
      ['Needs You', ['1']],
      ['Stopped on an Error', ['2']],
      ['Pinned', ['11', '10', '12', '13']],
      ['Running', ['3']],
      ['Idle', ['20']],
    ]);
    // Its header is the group's name for assistive tech, with the pin beside it.
    const group = screen.getByRole('group', { name: /^Pinned/ });
    expect(group.querySelector('.group-pie[data-pie="pin"]')?.getAttribute('aria-hidden')).toBe('true');
  });

  it('says each row’s state in its group’s words; an idle one only its age', async () => {
    const { container } = await renderList();
    expect(rowEl(container, 10).querySelector('.task-state')?.textContent).toBe('Running');
    expect(rowEl(container, 12).querySelector('.task-state')?.textContent).toBe('Approved');
    expect(rowEl(container, 11).querySelector('.task-state')).toBeNull();
    expect(rowEl(container, 13).querySelector('.task-state')).toBeNull();
    // Rows elsewhere say no state: their header does.
    expect(rowEl(container, 3).querySelector('.task-state')).toBeNull();
  });

  it('puts the pin before a pinned task’s title in Needs You, and nowhere in Pinned', async () => {
    const { container } = await renderList();
    expect(within(rowEl(container, 1)).getByRole('img', { name: 'Pinned' })).toBeTruthy();
    expect(rowEl(container, 10).querySelector('.task-pin')).toBeNull();
    expect(rowEl(container, 3).querySelector('.task-pin')).toBeNull();
  });

  it('a pinned task whose checks fail goes to Needs You, and back once they pass', async () => {
    const failing = { checks: { kind: 'failing' as const, failing: 1, total: 2 } };
    prs.set(11, 'open');
    prExtra.set(11, failing);
    const { container, rerender } = await renderList();
    // Most recent first, as Needs You always is.
    expect(groups(container)[0]).toEqual(['Needs You', ['11', '1']]);
    prExtra.set(11, { checks: { kind: 'passing', total: 2 } });
    rerender(<TaskList tasks={[...tasks]} signals={signals} selectedId={null} onSelect={() => {}} onNew={() => {}} />);
    expect(groups(container).find(([name]) => name === 'Pinned')?.[1]).toContain('11');
  });

  it('offers Pin in the row menu, as the task bar’s does', async () => {
    const pin = vi.fn();
    const { container } = await renderList({ actions: { archive: () => {}, pin, pinMove: () => null } });
    fireEvent.contextMenu(rowEl(container, 20));
    fireEvent.click(screen.getByRole('menuitem', { name: /^Pin/ }));
    expect(pin).toHaveBeenCalledWith(expect.objectContaining({ id: 20 }), true);
    fireEvent.contextMenu(rowEl(container, 10));
    expect(screen.getByRole('menuitem', { name: /^Unpin/ })).toBeTruthy();
  });
});

describe('dragging within Pinned (#469)', () => {
  const press = (el: HTMLElement, y: number) => fireEvent.pointerDown(el, { pointerId: 1, button: 0, clientY: y });
  // The primary button held, as a drag's moves have it.
  const moveTo = (el: HTMLElement, y: number) => fireEvent.pointerMove(el, { pointerId: 1, clientY: y, buttons: 1 });
  const release = (el: HTMLElement, y: number) => fireEvent.pointerUp(el, { pointerId: 1, clientY: y });
  const pinnedOrder = (container: HTMLElement) => groups(container).find(([n]) => n === 'Pinned')?.[1];

  it('previews the new order while it moves, and drops it with one call', async () => {
    const { container, onDropPin, onSelect } = await renderList();
    // Pinned: 11 (0-30), 10 (30-60), 12 (60-90), 13 (90-120).
    const first = rowEl(container, 11);
    press(first, 5);
    // Over 12's upper half: before it, so nothing moves yet.
    moveTo(first, 70);
    expect(pinnedOrder(container)).toEqual(['10', '11', '12', '13']);
    // Past its middle: after it.
    moveTo(first, 80);
    expect(pinnedOrder(container)).toEqual(['10', '12', '11', '13']);
    expect(rowEl(container, 11).getAttribute('data-pin-dragging')).toBe('true');
    release(first, 80);
    expect(onDropPin).toHaveBeenCalledTimes(1);
    expect(onDropPin).toHaveBeenCalledWith(11, 13);
    // The click the drag ends on does not select; the next one does.
    fireEvent.click(rowEl(container, 11));
    expect(onSelect).not.toHaveBeenCalled();
    press(rowEl(container, 11), 5);
    fireEvent.click(rowEl(container, 11));
    expect(onSelect).toHaveBeenCalledWith(11);
  });

  it('a drag whose click never came swallows no later click elsewhere', async () => {
    const { container, onSelect } = await renderList();
    const el = rowEl(container, 11);
    press(el, 5);
    moveTo(el, 80);
    release(el, 80);
    // No click on the dragged row; the next press is on an Idle row.
    const idle = rowEl(container, 20);
    fireEvent.pointerDown(idle, { pointerId: 2, button: 0, clientY: 300 });
    fireEvent.click(idle);
    expect(onSelect).toHaveBeenCalledWith(20);
  });

  it('a press released outside the row ends it: hovering afterwards reorders nothing and commits nothing', async () => {
    const { container, onDropPin } = await renderList();
    const el = rowEl(container, 11);
    press(el, 5);
    release(document.body as HTMLElement, 5);
    // The pointer moves over another row with no button held.
    fireEvent.pointerMove(rowEl(container, 12), { pointerId: 1, clientY: 80, buttons: 0 });
    expect(pinnedOrder(container)).toEqual(['11', '10', '12', '13']);
    fireEvent.click(rowEl(container, 12));
    expect(onDropPin).not.toHaveBeenCalled();
  });

  it('a move with the button up ends a drag whose release was missed, without dropping', async () => {
    const { container, onDropPin, onSelect } = await renderList();
    const el = rowEl(container, 11);
    press(el, 5);
    moveTo(el, 80);
    expect(pinnedOrder(container)).toEqual(['10', '12', '11', '13']);
    // The release never reached anything (capture lost as the row moved).
    fireEvent.pointerMove(document.body, { pointerId: 1, clientY: 100, buttons: 0 });
    expect(pinnedOrder(container)).toEqual(['11', '10', '12', '13']);
    fireEvent.pointerMove(document.body, { pointerId: 1, clientY: 10, buttons: 1 });
    release(document.body as HTMLElement, 10);
    expect(onDropPin).not.toHaveBeenCalled();
    expect(pinnedOrder(container)).toEqual(['11', '10', '12', '13']);
    // A later press starts afresh and its click selects.
    const idle = rowEl(container, 20);
    fireEvent.pointerDown(idle, { pointerId: 2, button: 0, clientY: 300 });
    fireEvent.click(idle);
    expect(onSelect).toHaveBeenCalledWith(20);
  });

  it('a release anywhere drops: the row need not be under the pointer', async () => {
    const { container, onDropPin } = await renderList();
    const el = rowEl(container, 11);
    press(el, 5);
    moveTo(document.body, 80);
    expect(pinnedOrder(container)).toEqual(['10', '12', '11', '13']);
    release(document.body as HTMLElement, 80);
    expect(onDropPin).toHaveBeenCalledTimes(1);
    expect(onDropPin).toHaveBeenCalledWith(11, 13);
    // Done: more moves do nothing.
    moveTo(document.body, 5);
    expect(pinnedOrder(container)).toEqual(['11', '10', '12', '13']);
  });

  it('leaves no listener behind when the list goes mid-drag', async () => {
    const { container, onDropPin, unmount } = await renderList();
    const removed = vi.spyOn(window, 'removeEventListener');
    press(rowEl(container, 11), 5);
    unmount();
    expect(removed.mock.calls.map((c) => c[0])).toEqual(expect.arrayContaining(['pointermove', 'pointerup', 'pointercancel', 'keydown', 'blur']));
    removed.mockRestore();
    fireEvent.pointerUp(window, { pointerId: 1 });
    expect(onDropPin).not.toHaveBeenCalled();
  });

  it('starts from no link, [role=button] or editable text in the row', async () => {
    const { container, onDropPin } = await renderList();
    const el = rowEl(container, 11);
    for (const html of ['<a href="#">x</a>', '<span role="button">x</span>', '<span contenteditable="true">x</span>']) {
      const holder = document.createElement('span');
      holder.innerHTML = html;
      el.appendChild(holder);
      fireEvent.pointerDown(holder.firstElementChild!, { pointerId: 1, button: 0, clientY: 5 });
      moveTo(el, 80);
      release(el, 80);
      holder.remove();
    }
    expect(onDropPin).not.toHaveBeenCalled();
  });

  it('drops at the end as null', async () => {
    const { container, onDropPin } = await renderList();
    const el = rowEl(container, 10);
    press(el, 35);
    moveTo(el, 200);
    release(el, 200);
    expect(onDropPin).toHaveBeenCalledWith(10, null);
  });

  it('is a click, not a drag, under a few pixels', async () => {
    const { container, onDropPin, onSelect } = await renderList();
    const el = rowEl(container, 11);
    press(el, 5);
    moveTo(el, 7);
    release(el, 7);
    fireEvent.click(el);
    expect(onDropPin).not.toHaveBeenCalled();
    expect(onSelect).toHaveBeenCalledWith(11);
  });

  it('puts the row back on Escape, and writes nothing', async () => {
    const { container, onDropPin } = await renderList();
    const el = rowEl(container, 11);
    press(el, 5);
    moveTo(el, 80);
    expect(pinnedOrder(container)).toEqual(['10', '12', '11', '13']);
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(pinnedOrder(container)).toEqual(['11', '10', '12', '13']);
    release(el, 70);
    expect(onDropPin).not.toHaveBeenCalled();
  });

  it('writes nothing when it lands where it started', async () => {
    const { container, onDropPin } = await renderList();
    const el = rowEl(container, 10);
    press(el, 35);
    moveTo(el, 100);
    expect(pinnedOrder(container)).toEqual(['11', '12', '10', '13']);
    moveTo(el, 40);
    expect(pinnedOrder(container)).toEqual(['11', '10', '12', '13']);
    release(el, 40);
    expect(onDropPin).not.toHaveBeenCalled();
  });

  it('never starts from another group, a right button, or the ⋯ button', async () => {
    const { container, onDropPin } = await renderList();
    const idle = rowEl(container, 20);
    press(idle, 5);
    moveTo(idle, 100);
    release(idle, 100);
    const el = rowEl(container, 11);
    fireEvent.pointerDown(el, { pointerId: 1, button: 2, clientY: 5 });
    moveTo(el, 70);
    release(el, 70);
    const more = within(el).getByRole('button', { name: /^Actions for/ });
    fireEvent.pointerDown(more, { pointerId: 1, button: 0, clientY: 5 });
    moveTo(el, 70);
    release(el, 70);
    expect(onDropPin).not.toHaveBeenCalled();
    expect(pinnedOrder(container)).toEqual(['11', '10', '12', '13']);
  });

  it('does not drag without a drop handler', async () => {
    const { container } = await renderList({ onDropPin: undefined });
    const el = rowEl(container, 11);
    press(el, 5);
    moveTo(el, 70);
    expect(pinnedOrder(container)).toEqual(['11', '10', '12', '13']);
  });
});

describe('what Move Up / Move Down count (#469)', () => {
  it('is the ids Pinned shows, in order, without a pinned task that is in Needs You', async () => {
    const onPinnedOrder = vi.fn();
    await renderList({ onPinnedOrder });
    expect(onPinnedOrder).toHaveBeenLastCalledWith([11, 10, 12, 13]);
  });

  it('the row menu offers a move only where the visible order says so', async () => {
    const pinMove = vi.fn((_t: Task, dir: -1 | 1) => (dir === 1 ? () => {} : null));
    const { container } = await renderList({ actions: { archive: () => {}, pin: vi.fn(), pinMove } });
    fireEvent.contextMenu(rowEl(container, 11));
    expect(screen.getByRole('menuitem', { name: /^Move Down/ })).toBeTruthy();
    expect(screen.queryByRole('menuitem', { name: /^Move Up/ })).toBeNull();
  });
});

describe('the rail’s Pinned circle (#469)', () => {
  it('counts Pinned, in its place, and its popover rows say their state', async () => {
    await renderList({ collapsed: true });
    const circles = screen.getAllByRole('button', { name: /tasks?$/ }).map((b) => b.getAttribute('aria-label'));
    expect(circles).toEqual(['Needs You, 1 task', 'Stopped on an Error, 1 task', 'Pinned, 4 tasks', 'Running, 1 task', 'Idle, 1 task']);
    const circle = screen.getByRole('button', { name: 'Pinned, 4 tasks' });
    expect(circle.getAttribute('data-hue')).toBe('pinned');
    fireEvent.click(circle);
    const pop = screen.getByRole('menu', { name: 'Pinned' });
    const items = within(pop).getAllByRole('menuitem');
    expect(items.map((i) => i.getAttribute('data-rail-task-id'))).toEqual(['11', '10', '12', '13']);
    expect(items[1]!.querySelector('.task-state')?.textContent).toBe('Running');
  });
});
