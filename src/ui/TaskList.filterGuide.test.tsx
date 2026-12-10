// @vitest-environment jsdom
/**
 * ⌘F in a written Review Guide is the guide's own search (#413), and stays
 * so with the task filter on ⌘F everywhere else (#493): mounted together,
 * the guide's key opens its search and never the filter; outside the guide
 * the same key opens the filter.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Task } from '../types';
import { buildBranchDiff, fileBlockIndex } from '../guide/blocks';
import { statReason } from '../guide/budget';
import { edited } from '../guide/fixtures';
import type { LoadedBranchDiff } from '../guide/branchDiff';

let loaded: LoadedBranchDiff;
vi.mock('../guide/branchDiff', () => ({ loadBranchDiff: async () => loaded }));
vi.mock('../guide/commentMarks', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../guide/commentMarks')>()),
  useOpenComments: () => [],
}));
vi.mock('./transcript/codeComments', () => ({ useWaitingCodeComments: () => [] }));
vi.mock('./transcript/drafts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./transcript/drafts')>()),
  useComments: () => [],
}));
vi.mock('./transcript/composerBridge', () => ({ sendWaitingComments: () => true }));
vi.mock('../guide/repoFiles', () => ({ repoFiles: async () => new Set<string>() }));
vi.mock('./editor/diffComments', () => ({
  useDiffComments: () => ({ annotations: null, notice: null, clearNotice: () => {}, bar: null }),
}));
vi.mock('../gh/prStore', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../gh/prStore')>()),
  getPrStatus: () => null,
  usePrPolling: () => {},
  usePrStatusVersion: () => 0,
}));
vi.mock('../git/branchSync', () => ({ useBranchSync: () => {} }));

const { default: GuidePane, resetGuideViewsForTests } = await import('../guide/GuidePane');
const { resetGuideStoreForTests, saveGuide } = await import('../guide/store');
const { default: TaskList } = await import('./TaskList');

Element.prototype.scrollIntoView ??= () => {};

const task = {
  id: 7, title: 'ABC-2733 Split invoice export', projectId: 1, repoPath: '/r', baseBranch: 'main', branch: 'feat',
  worktreePath: '/wt', sessionId: null, ownsWorktree: true, createdBranch: true, kind: 'work', status: 'idle',
  createdAt: 0, lastActivityAt: null, seenAt: null, summary: null, reviewUrl: null, apiError: null, apiErrorText: null,
  spunFromTaskId: null, pinnedPosition: null,
} as unknown as Task;

beforeEach(() => {
  const data = new Map<string, string>();
  Object.defineProperty(window, 'localStorage', {
    configurable: true,
    value: {
      getItem: (k: string) => data.get(k) ?? null,
      setItem: (k: string, v: string) => void data.set(k, v),
      removeItem: (k: string) => void data.delete(k),
    },
  });
  resetGuideStoreForTests();
  resetGuideViewsForTests();
  const diff = buildBranchDiff([edited('src/a.ts', [3], 'alpha')], statReason);
  loaded = { diff, base: 'base1', fromMergeBase: true, uncommitted: new Set() };
  saveGuide(task.id, {
    diffHash: diff.hash,
    writtenAt: Date.now(),
    base: 'main',
    groups: [{ title: 'Foundations', summary: 'The pieces.', blocks: [diff.order[0]!] }],
    files: fileBlockIndex(diff),
    fallback: null,
  });
});

afterEach(() => cleanup());

const filterField = () => screen.queryByRole('textbox', { name: 'Filter Tasks' });
const cmdF = (target: Element) => fireEvent.keyDown(target, { key: 'f', code: 'KeyF', metaKey: true });

describe('⌘F beside a written Review Guide (#493)', () => {
  it('in the guide, searches the guide and leaves the filter closed; outside it, opens the filter', async () => {
    render(
      <div>
        <TaskList tasks={[task]} selectedId={task.id} onSelect={() => {}} onNew={() => {}} />
        <GuidePane task={task} active />
      </div>,
    );
    await screen.findByRole('heading', { name: 'Foundations' });
    await waitFor(() => expect(screen.getByRole('region', { name: 'Diff' }).querySelector('.tx-d-code')).not.toBeNull());
    const guide = screen.getByLabelText('Review Guide');
    cmdF(guide);
    expect(document.activeElement).toBe(screen.getByLabelText('Search This File'));
    expect(filterField()).toBeNull();
    // From the guide's own search field, too.
    cmdF(screen.getByLabelText('Search This File'));
    expect(filterField()).toBeNull();
    cmdF(document.body);
    expect(document.activeElement).toBe(filterField());
  });
});
