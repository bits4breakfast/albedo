/**
 * @vitest-environment jsdom
 *
 * The task's actions (#331): the one list both ⋯ menus draw -- its order,
 * its groups, and which items are hidden or greyed for which task.
 */

import { describe, expect, it, vi } from 'vitest';
import type { Task } from '../types';
import type { PrStatus } from '../gh/prStatus';
import { taskMenuItems, type TaskActions, type TaskMenuFacts } from './taskMenuItems';
import type { OverflowItem } from './OverflowMenu';

function task(over: Partial<Task> = {}): Task {
  return {
    id: 7, title: 'Fix login retry', projectId: 1, repoPath: '/r/app', baseBranch: 'main', branch: 'fix-login',
    worktreePath: '/w/fix-login', sessionId: 's7', ownsWorktree: true, createdBranch: true, kind: 'work',
    status: 'idle', createdAt: 1, lastActivityAt: 1, seenAt: null, summary: null, reviewUrl: null, apiError: null, apiErrorText: null, spunFromTaskId: null, pinnedPosition: null,
    ...over,
  };
}

const facts = (over: Partial<TaskMenuFacts> = {}): TaskMenuFacts => ({
  compactBlocker: null,
  live: true,
  remoteUrl: null,
  pendingReminders: 0,
  pr: null,
  shown: true,
  sendsWait: false,
  ...over,
});

const pr = (state: PrStatus['state']): PrStatus =>
  ({ number: 1, url: 'u', title: 'p', state, headRefName: 'b', baseRefName: 'main', headSha: '', mergedAt: null, review: null, checks: { kind: 'none' }, lines: [] }) as PrStatus;

/** Every action but Create PR without Review… (#464), the pins (#469) and Change Base… (#487), which have tests of their own. */
function allActions(): Required<Omit<TaskActions, 'createPrUnreviewed' | 'pin' | 'pinMove' | 'changeBase'>> {
  return {
    remind: vi.fn(),
    guide: vi.fn(),
    updateReview: vi.fn(),
    fork: vi.fn(),
    move: vi.fn(),
    setDone: vi.fn(),
    followUp: vi.fn(),
    archive: vi.fn(),
    delete: vi.fn(),
  };
}

const ids = (items: OverflowItem[]) => items.map((i) => i.id);
/** The ids, with `/` where a new group starts. */
const shape = (items: OverflowItem[]) => items.map((i) => (i.group ? `/ ${i.id}` : i.id)).join(' ');
const byId = (items: OverflowItem[], id: string) => items.find((i) => i.id === id);

describe('taskMenuItems', () => {
  it('lists every action in the agreed order and groups', () => {
    const items = taskMenuItems(task(), facts(), allActions(), () => {});
    expect(shape(items)).toBe(
      'rename remind guide / compact fork remote-control copy-session / copy-path move / mark-done archive delete',
    );
    expect(byId(items, 'rename')?.aside).toBe('⇧F6');
    expect(byId(items, 'guide')?.aside).toBe('⇧⌘G');
    expect(byId(items, 'remote-control')?.aside).toBe('⇧⌘R');
    expect(byId(items, 'delete')?.tone).toBe('danger');
    expect(byId(items, 'move')?.label).toBe('Move to Main Checkout…');
  });

  it('keeps the old second lines as tooltips', () => {
    const items = taskMenuItems(task({ status: 'archived' }), facts(), allActions(), () => {});
    expect(byId(items, 'rename')?.title).toMatch(/branch and the folder stay/);
    expect(byId(items, 'follow-up')?.title).toMatch(/^New task from the base/);
    expect(byId(items, 'archive')?.title).toMatch(/^Out of the active list/);
    expect(byId(items, 'delete')?.title).toMatch(/^Worktree optional, conversation kept/);
    const done = taskMenuItems(task(), facts(), allActions());
    expect(byId(done, 'mark-done')?.title).toBe('Worktree and session kept');
  });

  it('offers Update from GitHub on a review task only, always (#352)', () => {
    expect(ids(taskMenuItems(task(), facts(), allActions()))).not.toContain('update-review');
    const actions = allActions();
    const review = task({ reviewUrl: 'https://github.com/acme/relay/pull/9', branch: 'review/9' });
    const items = taskMenuItems(review, facts(), actions);
    expect(shape(items).startsWith('remind guide update-review / compact')).toBe(true);
    const item = byId(items, 'update-review')!;
    expect(item.label).toBe('Update from GitHub');
    expect(item.disabled).toBe(false);
    item.onSelect?.();
    expect(actions.updateReview).toHaveBeenCalledWith(review);
  });

  it('offers Create PR without Review… after Review Guide only while it applies, never on a chat or review task (#464)', () => {
    const onUnreviewed = vi.fn();
    const items = taskMenuItems(task(), facts({ prUnreviewed: true }), { ...allActions(), createPrUnreviewed: onUnreviewed }, () => {});
    expect(shape(items).startsWith('rename remind guide create-pr-unreviewed / compact')).toBe(true);
    const item = byId(items, 'create-pr-unreviewed')!;
    expect(item.label).toBe('Create PR without Review…');
    item.onSelect?.();
    expect(onUnreviewed).toHaveBeenCalledWith(expect.objectContaining({ id: 7 }));
    // Not while the review is done (or there is a PR, or no work), nor without a handler.
    const all = { ...allActions(), createPrUnreviewed: onUnreviewed };
    expect(ids(taskMenuItems(task(), facts(), all))).not.toContain('create-pr-unreviewed');
    expect(ids(taskMenuItems(task(), facts({ prUnreviewed: true }), allActions()))).not.toContain('create-pr-unreviewed');
    const chat = task({ kind: 'chat', branch: '' });
    expect(ids(taskMenuItems(chat, facts({ prUnreviewed: true }), all))).not.toContain('create-pr-unreviewed');
    const review = task({ reviewUrl: 'https://github.com/acme/relay/pull/9' });
    expect(ids(taskMenuItems(review, facts({ prUnreviewed: true }), all))).not.toContain('create-pr-unreviewed');
  });

  it('offers Change Base… before Move, never on a chat, a review task, an archived task, no branch or the base itself (#487)', () => {
    const changeBase = vi.fn();
    const all = { ...allActions(), changeBase };
    const items = taskMenuItems(task(), facts(), all, () => {});
    expect(shape(items)).toContain('/ copy-path change-base move /');
    const item = byId(items, 'change-base')!;
    expect(item.label).toBe('Change Base…');
    expect(item.title).toMatch(/measured against and merges into/);
    item.onSelect?.();
    expect(changeBase).toHaveBeenCalledWith(expect.objectContaining({ id: 7 }));
    // With a PR it still opens the chip's popover, which says where to change it.
    const withPr = byId(taskMenuItems(task(), facts({ pr: pr('open') }), all), 'change-base')!;
    expect(withPr.title).toBe('The pull request merges into main; its base is changed on GitHub');
    expect(ids(taskMenuItems(task({ kind: 'chat', branch: '' }), facts(), all))).not.toContain('change-base');
    expect(ids(taskMenuItems(task({ reviewUrl: 'https://github.com/acme/relay/pull/9' }), facts(), all))).not.toContain('change-base');
    expect(ids(taskMenuItems(task({ branch: '' }), facts(), all))).not.toContain('change-base');
    expect(ids(taskMenuItems(task({ status: 'archived' }), facts(), all))).not.toContain('change-base');
    // A session on its base itself, such as one on main.
    expect(ids(taskMenuItems(task({ branch: 'main' }), facts(), all))).not.toContain('change-base');
    expect(ids(taskMenuItems(task(), facts(), allActions()))).not.toContain('change-base');
  });

  it('offers no Review Guide and no Move for a chat', () => {
    const items = taskMenuItems(task({ kind: 'chat', worktreePath: '/r/app', branch: '' }), facts(), allActions(), () => {});
    expect(ids(items)).not.toContain('guide');
    expect(ids(items)).not.toContain('move');
    expect(shape(items)).toBe('rename remind / compact fork remote-control copy-session / copy-path / mark-done archive delete');
  });

  it('says Move to a Worktree… for a task in the main checkout', () => {
    const items = taskMenuItems(task({ worktreePath: '/r/app/' }), facts(), allActions());
    expect(byId(items, 'move')?.label).toBe('Move to a Worktree…');
  });

  it('greys Copy Session ID with no session, and Compact Now with its reason', () => {
    const items = taskMenuItems(task({ sessionId: null }), facts({ compactBlocker: 'No session is running for this task.' }), allActions());
    expect(byId(items, 'copy-session')).toMatchObject({ disabled: true, title: 'No session yet' });
    expect(byId(items, 'compact')).toMatchObject({ disabled: true, title: 'No session is running for this task.' });
  });

  it('offers Fork Conversation… beside Compact Now only on a task with a session (#332)', () => {
    const items = taskMenuItems(task(), facts(), allActions());
    expect(byId(items, 'fork')).toMatchObject({ label: 'Fork Conversation…', title: expect.stringMatching(/^A copy of this conversation/) });
    expect(ids(taskMenuItems(task({ sessionId: null }), facts(), allActions()))).not.toContain('fork');
    // Not offered at all without a handler, like every other action.
    expect(ids(taskMenuItems(task(), facts(), { archive: vi.fn() }))).not.toContain('fork');
  });

  it('offers Make Available Remotely only on a live session with Remote Control off', () => {
    expect(ids(taskMenuItems(task(), facts({ live: false }), allActions()))).not.toContain('remote-control');
    expect(ids(taskMenuItems(task(), facts({ remoteUrl: 'https://claude.ai/code/x' }), allActions()))).not.toContain('remote-control');
  });

  it('greys Make Available Remotely on a task waiting on you that is not on screen: it has no message box to leave it in', () => {
    const waiting = task({ status: 'blocked' });
    expect(byId(taskMenuItems(waiting, facts({ shown: false }), allActions()), 'remote-control')?.disabled).toBe(true);
    expect(byId(taskMenuItems(waiting, facts({ shown: true }), allActions()), 'remote-control')?.disabled).toBeUndefined();
    // Held in the outbox, it goes once the session is free, shown or not.
    expect(byId(taskMenuItems(waiting, facts({ shown: false, sendsWait: true }), allActions()), 'remote-control')?.disabled).toBeUndefined();
  });

  it('offers Follow-Up… only on a merged PR or an archived task, and Mark as Done / Not Done where they hold', () => {
    expect(ids(taskMenuItems(task(), facts({ pr: pr('open') }), allActions()))).not.toContain('follow-up');
    const merged = taskMenuItems(task(), facts({ pr: pr('merged') }), allActions());
    expect(ids(merged)).toContain('follow-up');
    expect(ids(merged)).not.toContain('mark-done');
    expect(ids(taskMenuItems(task({ status: 'archived' }), facts(), allActions()))).toContain('follow-up');
    const done = taskMenuItems(task({ status: 'done' }), facts(), allActions());
    expect(ids(done)).toContain('mark-not-done');
    expect(ids(done)).not.toContain('mark-done');
    expect(ids(taskMenuItems(task({ status: 'running' }), facts(), allActions()))).not.toContain('mark-done');
  });

  it('leaves out an action nobody handles, and starts the next group on the first item present', () => {
    const items = taskMenuItems(task(), facts({ live: false }), { archive: vi.fn() });
    expect(shape(items)).toBe('compact copy-session / copy-path / archive');
  });

  it('acts on the task it was given', () => {
    const actions = allActions();
    const t = task({ id: 42 });
    const items = taskMenuItems(t, facts(), actions);
    for (const id of ['remind', 'guide', 'fork', 'move', 'follow-up', 'archive', 'delete']) byId(items, id)?.onSelect();
    byId(items, 'mark-done')!.onSelect();
    expect(actions.remind).toHaveBeenCalledWith(t);
    expect(actions.guide).toHaveBeenCalledWith(t);
    expect(actions.fork).toHaveBeenCalledWith(t);
    expect(actions.move).toHaveBeenCalledWith(t);
    expect(actions.archive).toHaveBeenCalledWith(t);
    expect(actions.delete).toHaveBeenCalledWith(t);
    expect(actions.setDone).toHaveBeenCalledWith(t, true);
  });
});

describe('Pin, Unpin, Move Up and Move Down (#469)', () => {
  const withPins = (pinMove: TaskActions['pinMove'] = () => null) => ({ ...allActions(), pin: vi.fn(), pinMove });

  it('offers Pin first, in a group of its own, with its key', () => {
    const actions = withPins();
    const items = taskMenuItems(task(), facts(), actions, () => {});
    expect(shape(items).startsWith('pin / rename remind guide / compact')).toBe(true);
    const pin = byId(items, 'pin')!;
    expect(pin).toMatchObject({ label: 'Pin', aside: '⌥⌘P' });
    pin.onSelect();
    expect(actions.pin).toHaveBeenCalledWith(expect.objectContaining({ id: 7 }), true);
  });

  it('reads Unpin on a pinned task, with Move Up and Move Down where they would move it', () => {
    const up = vi.fn();
    const down = vi.fn();
    const pinMove = vi.fn((_t: Task, dir: -1 | 1) => (dir === -1 ? up : down));
    const actions = withPins(pinMove);
    const pinned = task({ pinnedPosition: 2 });
    const items = taskMenuItems(pinned, facts(), actions, () => {});
    expect(shape(items).startsWith('pin pin-up pin-down / rename')).toBe(true);
    expect(byId(items, 'pin')?.label).toBe('Unpin');
    byId(items, 'pin')!.onSelect();
    expect(actions.pin).toHaveBeenCalledWith(pinned, false);
    expect(byId(items, 'pin-up')?.label).toBe('Move Up');
    expect(byId(items, 'pin-down')?.label).toBe('Move Down');
    byId(items, 'pin-up')!.onSelect();
    expect(up).toHaveBeenCalledTimes(1);
    byId(items, 'pin-down')!.onSelect();
    expect(down).toHaveBeenCalledTimes(1);
  });

  it('leaves out a move there is none for: the top has no Move Up, the bottom no Move Down', () => {
    const top = taskMenuItems(task({ pinnedPosition: 1 }), facts(), withPins((_t, dir) => (dir === 1 ? () => {} : null)));
    expect(ids(top)).toContain('pin-down');
    expect(ids(top)).not.toContain('pin-up');
    const only = taskMenuItems(task({ pinnedPosition: 1 }), facts(), withPins(() => null));
    expect(ids(only)).not.toContain('pin-up');
    expect(ids(only)).not.toContain('pin-down');
  });

  it('never asks for moves on a task that is not pinned', () => {
    const pinMove = vi.fn(() => () => {});
    const items = taskMenuItems(task(), facts(), withPins(pinMove));
    expect(pinMove).not.toHaveBeenCalled();
    expect(ids(items)).not.toContain('pin-up');
  });

  it('pins a chat, and offers no Pin on a Done, archived or review task', () => {
    expect(ids(taskMenuItems(task({ kind: 'chat', branch: '' }), facts(), withPins()))).toContain('pin');
    expect(ids(taskMenuItems(task({ status: 'done' }), facts(), withPins()))).not.toContain('pin');
    expect(ids(taskMenuItems(task({ status: 'archived' }), facts(), withPins()))).not.toContain('pin');
    expect(ids(taskMenuItems(task({ reviewUrl: 'https://github.com/o/r/pull/1' }), facts(), withPins()))).not.toContain('pin');
  });

  it('is not offered without a handler, like every other action', () => {
    expect(ids(taskMenuItems(task(), facts(), allActions()))).not.toContain('pin');
  });
});
