/**
 * @vitest-environment jsdom
 *
 * The branch chip and the base popover it opens (#487): with no PR, a picker
 * that lists other tasks' branches first, previews the measured work and sets
 * the task's base; with a PR, a note that the PR decides, and a link to it.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';

import type { PrStatus } from '../gh/prStatus';
import type { Task } from '../types';

const prs = vi.hoisted(() => ({ current: null as PrStatus | null, answered: true }));
vi.mock('../gh/prStore', () => ({
  usePrStatus: () => prs.current,
  getPrStatus: () => (prs.answered ? prs.current : undefined),
}));

const db = vi.hoisted(() => ({
  tasks: [] as Partial<Task>[],
  setTaskBase: vi.fn(async (_id: number, _base: string) => {}),
}));
vi.mock('../db', () => ({
  listTasks: async () => db.tasks,
  setTaskBase: db.setTaskBase,
}));

vi.mock('../git/worktree', async (importActual) => ({
  ...(await importActual<typeof import('../git/worktree')>()),
  listBranches: async () => ({
    current: 'main',
    all: ['main', 'fix-login', 'add-export', 'release', 'origin/main', 'origin/hotfix', 'origin/fix-login'],
    locals: ['main', 'fix-login', 'add-export', 'release'],
    recentLocals: ['fix-login', 'add-export', 'release', 'main'],
    remoteRefs: ['origin/main', 'origin/hotfix', 'origin/fix-login'],
    remotes: ['origin'],
  }),
}));

const git = vi.hoisted(() => ({
  measures: new Map<string, { commits: number; files: number } | null>(),
  tips: new Set<string>(),
}));
vi.mock('../git/basePreview', () => ({
  measureWork: vi.fn(async (_t: unknown, base: string) => git.measures.get(base) ?? null),
  tipInHistory: vi.fn(async (_wt: string, branch: string) => git.tips.has(branch)),
}));
const opened = vi.hoisted(() => [] as string[]);
vi.mock('../lib/openUrl', () => ({ openExternal: async (u: string) => void opened.push(u) }));

import { useState } from 'react';
import BranchChip from './BranchChip';
import ShortcutsHelp from './ShortcutsHelp';
import { useShortcuts } from './shortcuts';
import { requestBasePicker, resetBasePickerRequestsForTests } from './basePickerRequests';
import { keepEscapeFromLeavingFullscreen } from '../lib/escapeKeepsFullscreen';

const task = {
  id: 1,
  kind: 'work',
  status: 'idle',
  title: 'Fix login',
  repoPath: '/r',
  worktreePath: '/w/fix-login',
  branch: 'fix-login',
  baseBranch: 'main',
  reviewUrl: null,
} as Task;

beforeEach(() => {
  prs.current = null;
  prs.answered = true;
  db.tasks = [
    task,
    { id: 2, kind: 'work', status: 'idle', title: 'Add export', repoPath: '/r', branch: 'add-export' },
    { id: 3, kind: 'work', status: 'archived', title: 'Old', repoPath: '/r', branch: 'old-work' },
    { id: 4, kind: 'work', status: 'idle', title: 'Elsewhere', repoPath: '/other', branch: 'other-repo' },
    { id: 5, kind: 'chat', status: 'idle', title: 'A chat', repoPath: '/r', branch: '' },
  ];
  git.measures = new Map([
    ['main', { commits: 2, files: 9 }],
    ['add-export', { commits: 1, files: 2 }],
  ]);
  git.tips = new Set(['add-export']);
  db.setTaskBase.mockClear();
  opened.length = 0;
  resetBasePickerRequestsForTests();
});
afterEach(cleanup);

const chip = () => screen.getByRole('button', { name: /fix-login/ });
const options = () => screen.getAllByRole('option').map((o) => o.textContent);

async function openPicker() {
  fireEvent.click(chip());
  const dialog = await screen.findByRole('dialog', { name: 'Change Base' });
  await waitFor(() => expect(screen.getAllByRole('option').length).toBeGreaterThan(0));
  return dialog;
}

describe('BranchChip', () => {
  it('shows the branch and its base, as a button that says what a click does', () => {
    const { container } = render(<BranchChip task={task} />);
    expect(container.textContent).toBe('fix-login→into main');
    expect(chip().getAttribute('title')).toBe('Branch fix-login, merging into main. Click to change the base');
    expect(chip().getAttribute('aria-expanded')).toBe('false');
  });

  it("shows the PR's base once there is a PR", () => {
    prs.current = { number: 12, baseRefName: 'add-export', url: 'https://github.com/acme/app/pull/12' } as PrStatus;
    const { container } = render(<BranchChip task={task} />);
    expect(container.querySelector('.main-ident-base')?.textContent).toBe('→into add-export');
    expect(chip().getAttribute('title')).toBe('Branch fix-login, merging into add-export, the base of PR #12');
  });

  it('with a PR, says the PR decides and links to it, offering no picker', async () => {
    prs.current = { number: 12, baseRefName: 'add-export', url: 'https://github.com/acme/app/pull/12' } as PrStatus;
    render(<BranchChip task={task} />);
    fireEvent.click(chip());
    const dialog = await screen.findByRole('dialog', { name: 'Change Base' });
    expect(dialog.textContent).toContain('Merges into add-export. It is the base of PR #12');
    expect(dialog.textContent).toContain('edit the pull request’s base on GitHub');
    expect(within(dialog).queryByRole('combobox')).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Open PR #12 on GitHub' }));
    expect(opened).toEqual(['https://github.com/acme/app/pull/12']);
  });

  it("lists other tasks' branches first, then branches, never its own", async () => {
    render(<BranchChip task={task} />);
    const dialog = await openPicker();
    expect(dialog.textContent).toContain('Merges into main. This task has no PR, so you choose.');
    const groups = within(dialog).getAllByRole('group');
    expect(groups.map((g) => g.getAttribute('aria-labelledby') && document.getElementById(g.getAttribute('aria-labelledby')!)?.textContent)).toEqual([
      'Other tasks’ branches',
      'Branches',
    ]);
    // Same repo, not archived, not a chat; the sibling is not listed again below.
    expect(within(groups[0]!).getAllByRole('option').map((o) => o.textContent)).toEqual([
      expect.stringMatching(/^add-exportAdd export/),
    ]);
    await waitFor(() => expect(within(groups[0]!).getByRole('option').textContent).toContain('contains its tip'));
    const below = within(groups[1]!).getAllByRole('option').map((o) => o.textContent);
    expect(below).toEqual(['maincurrent', 'release', 'origin/hotfix']);
    expect(options().some((o) => o?.startsWith('fix-login') || o?.startsWith('origin/fix-login'))).toBe(false);
  });

  it('opens on the current base, and previews the work against the highlighted branch', async () => {
    render(<BranchChip task={task} />);
    await openPicker();
    const input = screen.getByRole('combobox');
    expect(document.activeElement).toBe(input);
    const active = () => screen.getAllByRole('option').find((o) => o.getAttribute('aria-selected') === 'true')?.textContent;
    expect(active()).toBe('maincurrent');
    await screen.findByText('Your work is 2 commits, 9 files against main.');
    // Set Base does nothing for the current base.
    expect(screen.getByRole('button', { name: 'Set Base' })).toHaveProperty('disabled', true);
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    expect(active()).toMatch(/^add-export/);
    await screen.findByText('Your work becomes 1 commit, 2 files against add-export, from 2 commits, 9 files.');
  });

  it('says when the work could not be measured against a branch', async () => {
    render(<BranchChip task={task} />);
    await openPicker();
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'ArrowDown' });
    await screen.findByText('Couldn’t measure your work against release.');
  });

  it('searches branches and task titles, and Enter sets the highlighted branch', async () => {
    render(<BranchChip task={task} />);
    await openPicker();
    const input = screen.getByRole('combobox');
    fireEvent.change(input, { target: { value: 'hotfix' } });
    expect(options()).toEqual(['origin/hotfix']);
    fireEvent.change(input, { target: { value: 'Add exp' } });
    expect(options()).toEqual([expect.stringMatching(/^add-export/)]);
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect(db.setTaskBase).toHaveBeenCalledWith(1, 'add-export'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.activeElement).toBe(chip());
  });

  it('stores a remote-only branch by its name, and Set Base saves', async () => {
    render(<BranchChip task={task} />);
    await openPicker();
    fireEvent.click(screen.getByRole('option', { name: 'origin/hotfix' }));
    fireEvent.click(screen.getByRole('button', { name: 'Set Base' }));
    await waitFor(() => expect(db.setTaskBase).toHaveBeenCalledWith(1, 'hotfix'));
  });

  it('closes on Escape, marking it handled, and on a press outside', async () => {
    render(
      <>
        <BranchChip task={task} />
        <p>elsewhere</p>
      </>,
    );
    await openPicker();
    const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    act(() => {
      screen.getByRole('combobox').dispatchEvent(esc);
    });
    expect(esc.defaultPrevented).toBe(true);
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(document.activeElement).toBe(chip());
    await openPicker();
    fireEvent.pointerDown(screen.getByText('elsewhere'));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(db.setTaskBase).not.toHaveBeenCalled();
  });

  it('opens from "Change Base…" in a ⋯ menu, for its own task only', async () => {
    render(<BranchChip task={task} />);
    act(() => requestBasePicker(2));
    expect(screen.queryByRole('dialog')).toBeNull();
    act(() => requestBasePicker(1));
    expect(await screen.findByRole('dialog', { name: 'Change Base' })).toBeTruthy();
  });

  it('lets a request lapse that no chip took in time', () => {
    requestBasePicker(1, Date.now() - 60_000);
    render(<BranchChip task={task} />);
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('offers no picker while gh has not answered about a PR, for an archived task, or on its base itself', async () => {
    prs.answered = false;
    const { rerender } = render(<BranchChip task={task} />);
    fireEvent.click(chip());
    let dialog = await screen.findByRole('dialog', { name: 'Change Base' });
    expect(dialog.textContent).toContain('Checking for a pull request…');
    expect(within(dialog).queryByRole('combobox')).toBeNull();
    expect(chip().getAttribute('title')).toBe('Branch fix-login, merging into main');

    prs.answered = true;
    // gh answers: the picker replaces the note, and focus moves into its field.
    prs.answered = true;
    rerender(<BranchChip task={{ ...task }} />);
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('combobox')));

    rerender(<BranchChip task={{ ...task, status: 'archived' }} />);
    dialog = screen.getByRole('dialog', { name: 'Change Base' });
    expect(dialog.textContent).toContain('The task is archived');
    expect(within(dialog).queryByRole('combobox')).toBeNull();

    rerender(<BranchChip task={{ ...task, branch: 'main' }} />);
    dialog = screen.getByRole('dialog', { name: 'Change Base' });
    expect(dialog.textContent).toContain('The task is on main itself');
    expect(within(dialog).queryByRole('combobox')).toBeNull();
  });

  it('closes when focus moves to something else, but keeps focus the app placed on its own', async () => {
    render(
      <>
        <BranchChip task={task} />
        <input aria-label="elsewhere" />
        <textarea aria-label="terminal" />
      </>,
    );
    await openPicker();
    // A task just selected: its terminal takes focus a frame later (focusOnItsOwn).
    const term = screen.getByLabelText('terminal') as HTMLTextAreaElement;
    act(() => {
      term.focus();
      term.setAttribute('data-focus-auto', '');
    });
    // Back in the search field, where typing goes.
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('combobox')));
    // The user moving focus is another matter.
    act(() => (screen.getByLabelText('elsewhere') as HTMLInputElement).focus());
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(document.activeElement).toBe(screen.getByLabelText('elsewhere'));
  });

  it('gives way to a dialog opened over it (⌘/): Escape is the dialog’s, focus stays out of the chip', async () => {
    function Harness() {
      const [help, setHelp] = useState(false);
      useShortcuts({ 'mod+/': () => setHelp((o) => !o) });
      return (
        <>
          <BranchChip task={task} />
          <ShortcutsHelp open={help} onClose={() => setHelp(false)} />
        </>
      );
    }
    const unguard = keepEscapeFromLeavingFullscreen();
    try {
      render(<Harness />);
      await openPicker();
      fireEvent.keyDown(screen.getByRole('combobox'), { key: '/', code: 'Slash', metaKey: true, ctrlKey: true });
      const help = await screen.findByRole('dialog', { name: 'Keyboard Shortcuts' });
      await waitFor(() => expect(screen.queryByRole('dialog', { name: 'Change Base' })).toBeNull());
      const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
      act(() => {
        (document.activeElement ?? help).dispatchEvent(esc);
      });
      expect(screen.queryByRole('dialog', { name: 'Keyboard Shortcuts' })).toBeNull();
      expect(document.activeElement).not.toBe(chip());
    } finally {
      unguard();
    }
  });

  it('does not refocus the chip after a save once the picker has gone', async () => {
    let finish: () => void = () => {};
    db.setTaskBase.mockImplementationOnce(() => new Promise<void>((r) => (finish = r)));
    const { rerender } = render(
      <>
        <BranchChip task={task} />
        <input aria-label="elsewhere" />
      </>,
    );
    await openPicker();
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'ArrowUp' });
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'Enter' });
    // Another task selected while the write is on its way.
    rerender(
      <>
        <BranchChip task={{ ...task, id: 2, branch: 'add-export' }} />
        <input aria-label="elsewhere" />
      </>,
    );
    act(() => (screen.getByLabelText('elsewhere') as HTMLInputElement).focus());
    await act(async () => finish());
    expect(document.activeElement).toBe(screen.getByLabelText('elsewhere'));
  });

  it('keeps Tab inside the popover', async () => {
    render(<BranchChip task={task} />);
    await openPicker();
    const input = screen.getByRole('combobox');
    fireEvent.keyDown(input, { key: 'ArrowUp' });
    const set = screen.getByRole('button', { name: 'Set Base' });
    await waitFor(() => expect(set).toHaveProperty('disabled', false));
    fireEvent.keyDown(input, { key: 'Tab' });
    expect(document.activeElement).toBe(set);
    fireEvent.keyDown(set, { key: 'Tab' });
    expect(document.activeElement).toBe(input);
  });

  it('puts focus in the search field on open, in an engine that will not focus what is hidden', async () => {
    // WebKit and Blink refuse focus() on an element under visibility: hidden;
    // jsdom does not. Modelled here, since the popover is hidden until placed.
    const real = HTMLElement.prototype.focus;
    const hidden = (el: Element | null): boolean => {
      for (let at = el; at; at = at.parentElement) {
        if (at instanceof HTMLElement && (at.style.visibility === 'hidden' || getComputedStyle(at).visibility === 'hidden')) {
          return true;
        }
      }
      return false;
    };
    const spy = vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(function (this: HTMLElement, opts) {
      if (!hidden(this)) real.call(this, opts);
    });
    try {
      render(<BranchChip task={task} />);
      act(() => chip().focus());
      fireEvent.click(chip());
      await screen.findByRole('dialog', { name: 'Change Base' });
      await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('combobox')));
      // Keys go where focus is: typing filters...
      await waitFor(() => expect(screen.getAllByRole('option').length).toBeGreaterThan(1));
      fireEvent.change(document.activeElement as HTMLInputElement, { target: { value: 'add-exp' } });
      await waitFor(() => expect(options()[0]).toContain('add-export'));
      // ...and Escape closes the picker, back to the chip.
      fireEvent.keyDown(document.activeElement as HTMLElement, { key: 'Escape' });
      expect(screen.queryByRole('dialog')).toBeNull();
      expect(document.activeElement).toBe(chip());
    } finally {
      spy.mockRestore();
    }
  });

  it('puts focus on the note’s button on open, where there is a PR', async () => {
    prs.current = { number: 12, state: 'open', baseRefName: 'add-export', url: 'https://github.com/acme/app/pull/12' } as PrStatus;
    const real = HTMLElement.prototype.focus;
    const spy = vi.spyOn(HTMLElement.prototype, 'focus').mockImplementation(function (this: HTMLElement, opts) {
      if (!this.closest('[style*="visibility: hidden"]')) real.call(this, opts);
    });
    try {
      render(<BranchChip task={task} />);
      fireEvent.click(chip());
      const dialog = await screen.findByRole('dialog', { name: 'Change Base' });
      await waitFor(() => expect(document.activeElement).toBe(within(dialog).getByRole('button', { name: 'Open PR #12 on GitHub' })));
    } finally {
      spy.mockRestore();
    }
  });
});

