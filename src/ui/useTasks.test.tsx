/**
 * @vitest-environment jsdom
 *
 * useTasks against mocked db/capture modules, with fake timers: the bugs here
 * are all about WHEN things happen -- a status window lapsing with no new row,
 * a stale reload landing after a newer status, a failed write never retried.
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, renderHook } from '@testing-library/react';

import type { Message, Task } from '../types';

const h = vi.hoisted(() => ({
  rows: [] as Task[],
  messages: new Map<string, Message[]>(),
  listTasks: null as unknown as () => Promise<Task[]>,
  updateTask: null as unknown as (id: number, patch: Partial<Task>) => Promise<void>,
  captureListeners: new Set<(u: { sessionId: string; cwd: string | null; lastSeq: number }) => void>(),
  /** What waits on you outside the transcript, per task, and who listens for it. */
  prompt: new Map<number, unknown>(),
  trust: new Set<number>(),
  preview: new Map<number, unknown>(),
  promptListeners: new Set<(taskId: number, prompt: unknown) => void>(),
  trustListeners: new Set<(taskId: number, waiting: boolean) => void>(),
  previewListeners: new Set<(taskId: number) => void>(),
  deletion: new Map<number, unknown>(),
  deletionListeners: new Set<(taskId: number) => void>(),
  retireDeletions: vi.fn(),
}));

vi.mock('../db', () => ({
  listTasks: vi.fn(() => h.listTasks()),
  updateTask: vi.fn((id: number, patch: Partial<Task>) => h.updateTask(id, patch)),
  archiveTask: vi.fn(async () => {}),
  getMessages: vi.fn(async (o: { sessionId: string }) => h.messages.get(o.sessionId) ?? []),
  onTasksChanged: vi.fn(() => () => {}),
  compactHistory: vi.fn(async () => {}),
}));
vi.mock('../db/projects', () => ({
  listProjects: vi.fn(async () => []),
  onProjectsChanged: vi.fn(() => () => {}),
}));
vi.mock('../capture', async () => ({
  deriveStatus: (await vi.importActual<typeof import('../capture/status')>('../capture/status')).deriveStatus,
  startCapture: vi.fn(async () => ({ stop: async () => {}, liveUpdatesError: null })),
  onCaptureUpdate: vi.fn((cb: (u: { sessionId: string; cwd: string | null; lastSeq: number }) => void) => {
    h.captureListeners.add(cb);
    return () => h.captureListeners.delete(cb);
  }),
  onCaptureProgress: vi.fn(() => () => {}),
  contextUsageForSessions: vi.fn(async () => new Map()),
}));
vi.mock('../capture/hookEvents', () => ({
  hasHooks: () => false,
  onPromptChange: (cb: (taskId: number, prompt: unknown) => void) => {
    h.promptListeners.add(cb);
    return () => h.promptListeners.delete(cb);
  },
  onStatusSnapshot: () => () => {},
  pendingPrompt: (taskId: number) => h.prompt.get(taskId) ?? null,
}));
vi.mock('../capture/workspaceTrust', () => ({
  isTrustWaiting: (taskId: number) => h.trust.has(taskId),
  onTrustWaiting: (cb: (taskId: number, waiting: boolean) => void) => {
    h.trustListeners.add(cb);
    return () => h.trustListeners.delete(cb);
  },
}));
vi.mock('../capture/previewGate', async () => ({
  ...(await vi.importActual<typeof import('../capture/previewGate')>('../capture/previewGate')),
  pendingPreview: (taskId: number) => h.preview.get(taskId) ?? null,
  onPreviewChange: (cb: (taskId: number) => void) => {
    h.previewListeners.add(cb);
    return () => h.previewListeners.delete(cb);
  },
}));
vi.mock('../capture/githubGate', async () => ({
  ...(await vi.importActual<typeof import('../capture/githubGate')>('../capture/githubGate')),
  pendingDeletion: (taskId: number) => h.deletion.get(taskId) ?? null,
  retireFinishedDeletions: h.retireDeletions,
  onDeletionChange: (cb: (taskId: number) => void) => {
    h.deletionListeners.add(cb);
    return () => h.deletionListeners.delete(cb);
  },
}));
vi.mock('./attention', () => ({ noteStatusChange: vi.fn(), noteQuestion: vi.fn() }));

const db = await import('../db');
const { noteStatusChange } = await import('./attention');
const { useTasks, reconcileTasks, archivedAndGone } = await import('./useTasks');
const { RUNNING_WINDOW_MS } = await import('../capture/status');
const { __resetDrafts } = await import('./transcript/drafts');
const { useUnpinOnMerge, resetMergeUnpinForTests } = await import('./unpinOnMerge');
const { refreshPrStatus, setPrFetcherForTests } = await import('../gh/prStore');
const { prOf } = await import('../triggers/fixtures');

const T0 = Date.parse('2026-10-19T09:00:00.000Z');

function task(over: Partial<Task> = {}): Task {
  return {
    id: 1, title: 't', projectId: null, repoPath: '/r', baseBranch: 'main', branch: 'b',
    worktreePath: '/wt/1', sessionId: 's1', ownsWorktree: true, createdBranch: true, kind: 'work', status: 'idle',
    createdAt: 0, lastActivityAt: null, seenAt: null, summary: null, reviewUrl: null, apiError: null, apiErrorText: null, spunFromTaskId: null, pinnedPosition: null, ...over,
  };
}

/** A prompt row: recent means `running`, old means `idle`. */
function prompt(sessionId: string, ts: number): Message {
  return {
    id: ts, taskId: 1, sessionId, seq: 0, role: 'user', toolName: null, targetPath: null,
    body: 'go', rawJson: '{}', agentId: null, ts,
  };
}

/** Run timers and let every promise chain they start settle. */
async function tick(ms = 0): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
    for (let i = 0; i < 10; i++) await Promise.resolve();
  });
}

function emitCapture(sessionId: string, cwd: string | null = null): void {
  for (const cb of [...h.captureListeners]) cb({ sessionId, cwd, lastSeq: 0 });
}

beforeEach(() => {
  vi.useFakeTimers({ now: T0 });
  h.rows = [];
  h.messages.clear();
  h.captureListeners.clear();
  h.prompt.clear();
  h.trust.clear();
  h.preview.clear();
  h.deletion.clear();
  // A fresh copy per read, as the real driver returns.
  h.listTasks = async () => h.rows.map((r) => ({ ...r }));
  h.updateTask = async (id, patch) => {
    h.rows = h.rows.map((r) => (r.id === id ? { ...r, ...patch } : r));
  };
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.useRealTimers();
  __resetDrafts();
});

describe('status that depends on the clock is re-checked', () => {
  it('re-derives on load: a dead session left `running` in the db reads idle', async () => {
    h.rows = [task({ status: 'running' })];
    h.messages.set('s1', [prompt('s1', T0 - 3_600_000)]);
    const { result } = renderHook(() => useTasks());
    await tick();
    expect(result.current.tasks[0]?.status).toBe('idle');
    expect(db.updateTask).toHaveBeenCalledWith(1, expect.objectContaining({ status: 'idle' }));
  });

  it('flips running to idle when the window lapses with no new row, once', async () => {
    h.rows = [task({ status: 'running' })];
    h.messages.set('s1', [prompt('s1', T0 - 10_000)]);
    const { result, unmount } = renderHook(() => useTasks());
    await tick();
    expect(result.current.tasks[0]?.status).toBe('running');
    expect(noteStatusChange).not.toHaveBeenCalled();

    await tick(RUNNING_WINDOW_MS - 10_000 - 1_000);
    expect(result.current.tasks[0]?.status).toBe('running');

    await tick(2_000);
    expect(result.current.tasks[0]?.status).toBe('idle');
    expect(noteStatusChange).toHaveBeenCalledTimes(1);
    expect(noteStatusChange).toHaveBeenCalledWith(1, 'running', 'idle', 't', null);
    // Re-deriving is not activity: recency stays the newest row's.
    expect(result.current.tasks[0]?.lastActivityAt).toBe(T0 - 10_000);

    await tick(RUNNING_WINDOW_MS * 10);
    expect(noteStatusChange).toHaveBeenCalledTimes(1);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('clears a pending expiry on unmount', async () => {
    h.rows = [task({ status: 'running' })];
    h.messages.set('s1', [prompt('s1', T0 - 10_000)]);
    const { unmount } = renderHook(() => useTasks());
    await tick();
    expect(vi.getTimerCount()).toBeGreaterThan(0);
    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe('a reload keeps unchanged rows', () => {
  it('reconcileTasks returns the previous array and objects when nothing moved', () => {
    const prev = [task(), task({ id: 2, sessionId: 's2' })];
    expect(reconcileTasks(prev, prev.map((t) => ({ ...t })))).toBe(prev);
    const next = reconcileTasks(prev, [{ ...prev[0]!, lastActivityAt: 5 }, { ...prev[1]! }]);
    expect(next).not.toBe(prev);
    expect(next[0]).not.toBe(prev[0]);
    expect(next[1]).toBe(prev[1]);
  });

  it('a refresh with identical rows does not change the tasks identity', async () => {
    h.rows = [task(), task({ id: 2, sessionId: 's2', worktreePath: '/wt/2' })];
    const { result } = renderHook(() => useTasks());
    await tick();
    const before = result.current.tasks;
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.tasks).toBe(before);

    h.rows = [{ ...h.rows[0]!, lastActivityAt: 99 }, h.rows[1]!];
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.tasks).not.toBe(before);
    expect(result.current.tasks[1]).toBe(before[1]);
  });
});

describe('a stale reload cannot undo a newer status', () => {
  it('keeps the derived status and announces the transition once', async () => {
    h.rows = [task({ status: 'running' })];
    h.messages.set('s1', [prompt('s1', T0 - 1_000)]);
    const { result } = renderHook(() => useTasks());
    await tick();
    expect(result.current.tasks[0]?.status).toBe('running');

    // A reload starts, reading the row before the status write below lands.
    let release!: (rows: Task[]) => void;
    const staleRows = h.rows.map((r) => ({ ...r }));
    h.listTasks = () => new Promise<Task[]>((resolve) => (release = resolve));
    let reload!: Promise<void>;
    act(() => {
      reload = result.current.refresh();
    });

    // The session goes quiet for good; the capture update re-derives idle.
    h.messages.set('s1', [prompt('s1', T0 - 3_600_000)]);
    emitCapture('s1');
    await tick(300);
    expect(result.current.tasks[0]?.status).toBe('idle');
    expect(noteStatusChange).toHaveBeenCalledTimes(1);

    // The stale read lands now, still saying `running`.
    await act(async () => {
      release(staleRows);
      await reload;
    });
    expect(result.current.tasks[0]?.status).toBe('idle');

    // And the next update sees no transition to announce.
    h.listTasks = async () => h.rows.map((r) => ({ ...r }));
    emitCapture('s1');
    await tick(300);
    expect(noteStatusChange).toHaveBeenCalledTimes(1);
  });
});

describe('failed writes are logged and retried', () => {
  it('retries a failed status write on the next update', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    h.rows = [task({ status: 'running' })];
    h.messages.set('s1', [prompt('s1', T0 - 3_600_000)]);
    let fail = true;
    const write = h.updateTask;
    h.updateTask = async (id, patch) => {
      if (fail) throw new Error('database is locked');
      await write(id, patch);
    };
    const { result } = renderHook(() => useTasks());
    await tick();
    expect(result.current.tasks[0]?.status).toBe('idle');
    expect(error).toHaveBeenCalled();
    expect(h.rows[0]?.status).toBe('running');

    // A reload while the write is unpersisted must not put `running` back.
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.tasks[0]?.status).toBe('idle');

    fail = false;
    emitCapture('s1');
    await tick(300);
    expect(h.rows[0]?.status).toBe('idle');
    expect(noteStatusChange).toHaveBeenCalledTimes(1);
    error.mockRestore();
  });

  it('never adopts a session by folder — the task keeps the session it was given', async () => {
    // The restart bug: any transcript in the task's folder used to become its
    // session. A task is now on its session before `claude` starts.
    h.rows = [task({ sessionId: null, worktreePath: '/wt/9' })];
    h.messages.set('s9', [prompt('s9', T0 - 3_600_000)]);
    const { result } = renderHook(() => useTasks());
    await tick();

    emitCapture('s9', '/wt/9');
    await tick(300);
    expect(result.current.tasks[0]?.sessionId).toBeNull();
    expect(h.rows[0]?.sessionId).toBeNull();
  });
});

describe('composer drafts follow the task list', () => {
  it('archiving a task drops its draft', async () => {
    const { saveDraft, getDraft } = await import('./transcript/drafts');
    h.rows = [task(), task({ id: 2, sessionId: 's2', worktreePath: '/wt/2' })];
    const { result } = renderHook(() => useTasks());
    await tick();
    saveDraft(1, 'unsent', new Map());
    saveDraft(2, 'also unsent', new Map());

    await act(async () => {
      await result.current.archive(1);
    });
    expect(getDraft(1)).toBeNull();
    expect(getDraft(2)?.text).toBe('also unsent');
  });

  it("keeps the draft of a task created while a reload's read was under way (#184)", async () => {
    const { saveDraft, getDraft } = await import('./transcript/drafts');
    h.rows = [task()];
    const { result } = renderHook(() => useTasks());
    await tick();
    // The read starts and returns the list as it was before task 42 existed;
    // New Task saves 42's draft while the read is still under way.
    let finishRead: () => void = () => {};
    const gate = new Promise<void>((r) => (finishRead = r));
    const listed = h.rows;
    h.listTasks = async () => {
      await gate;
      return listed;
    };
    let reload: Promise<void> = Promise.resolve();
    act(() => {
      reload = result.current.refresh();
    });
    saveDraft(42, "the request's prompt", new Map());
    await act(async () => {
      finishRead();
      await reload;
    });
    expect(getDraft(42)?.text).toBe("the request's prompt");
  });

  it('a reload without the task (deleted, or archived elsewhere) drops its draft', async () => {
    const { saveDraft, getDraft } = await import('./transcript/drafts');
    h.rows = [task(), task({ id: 2, sessionId: 's2', worktreePath: '/wt/2' })];
    const { result } = renderHook(() => useTasks());
    await tick();
    // Saved before the reload's read began: one saved during it is kept (#184).
    saveDraft(1, 'unsent', new Map(), Date.now() - 1000);
    saveDraft(2, 'deleted with its task', new Map(), Date.now() - 1000);

    h.rows = [h.rows[0]!];
    await act(async () => {
      await result.current.refresh();
    });
    expect(getDraft(1)?.text).toBe('unsent');
    expect(getDraft(2)).toBeNull();
  });
});

/** An assistant row whose line ended the turn. */
function finished(sessionId: string, ts: number): Message {
  return {
    id: ts, taskId: 1, sessionId, seq: 1, role: 'assistant', toolName: null, targetPath: null,
    body: 'done', rawJson: JSON.stringify({ type: 'assistant', message: { role: 'assistant', stop_reason: 'end_turn' } }),
    agentId: null, ts,
  };
}

describe('Done, and when a turn last ended', () => {
  it('keeps a task marked done while its session stays at rest, with no write', async () => {
    h.rows = [task({ status: 'done' })];
    h.messages.set('s1', [finished('s1', T0 - 60_000)]);
    const { result } = renderHook(() => useTasks());
    await tick();
    expect(result.current.tasks[0]?.status).toBe('done');
    expect(db.updateTask).not.toHaveBeenCalled();
  });

  it('lets work replace done: a task working again is not done', async () => {
    h.rows = [task({ status: 'done' })];
    h.messages.set('s1', [prompt('s1', T0 - 1_000)]);
    const { result } = renderHook(() => useTasks());
    await tick();
    expect(result.current.tasks[0]?.status).toBe('running');
    expect(h.rows[0]?.status).toBe('running');
  });

  it('marks a task at rest done and not done, and stores it', async () => {
    h.rows = [task()];
    const { result } = renderHook(() => useTasks());
    await tick();
    await act(async () => {
      await result.current.setDone(1, true);
    });
    expect(result.current.tasks[0]?.status).toBe('done');
    expect(h.rows[0]?.status).toBe('done');
    await act(async () => {
      await result.current.setDone(1, false);
    });
    expect(result.current.tasks[0]?.status).toBe('idle');
    expect(h.rows[0]?.status).toBe('idle');
  });

  it('does not mark a running task done: the next derivation would undo it', async () => {
    h.rows = [task()];
    h.messages.set('s1', [prompt('s1', T0 - 1_000)]);
    const { result } = renderHook(() => useTasks());
    await tick();
    await act(async () => {
      await result.current.setDone(1, true);
    });
    expect(result.current.tasks[0]?.status).toBe('running');
  });

  it('reports when the last turn ended, and stores what was seen', async () => {
    h.rows = [task()];
    h.messages.set('s1', [prompt('s1', T0 - 90_000), finished('s1', T0 - 60_000)]);
    const { result } = renderHook(() => useTasks());
    await tick();
    expect(result.current.signals.get(1)?.finishedAt).toBe(T0 - 60_000);
    act(() => result.current.markSeen(1, T0));
    await tick();
    expect(result.current.tasks[0]?.seenAt).toBe(T0);
    expect(h.rows[0]?.seenAt).toBe(T0);
  });
});

describe('a last turn that stopped on an API error (#338)', () => {
  const STOPPED = 'API Error: The response stopped arriving. The response above may be incomplete.';

  function stopped(sessionId: string, ts: number): Message {
    return {
      id: ts, taskId: 1, sessionId, seq: 2, role: 'assistant', toolName: null, targetPath: null, body: STOPPED,
      rawJson: JSON.stringify({
        type: 'assistant',
        apiError: 'stream_idle_timeout',
        error: 'server_error',
        isApiErrorMessage: true,
        message: { role: 'assistant', model: '<synthetic>', stop_reason: 'stop_sequence', content: [{ type: 'text', text: STOPPED }] },
      }),
      agentId: null, ts,
    };
  }

  it('is derived with the status, idle, and stored', async () => {
    h.rows = [task()];
    h.messages.set('s1', [prompt('s1', T0 - 90_000), stopped('s1', T0 - 60_000)]);
    const { result } = renderHook(() => useTasks());
    await tick();
    expect(result.current.tasks[0]).toMatchObject({ status: 'idle', apiError: 'stopped', apiErrorText: STOPPED });
    expect(h.rows[0]).toMatchObject({ apiError: 'stopped', apiErrorText: STOPPED });
  });

  it('clears as soon as a new prompt goes in, from anywhere, and the clear is stored', async () => {
    h.rows = [task()];
    h.messages.set('s1', [prompt('s1', T0 - 90_000), stopped('s1', T0 - 60_000)]);
    const { result } = renderHook(() => useTasks());
    await tick();
    expect(result.current.tasks[0]?.apiError).toBe('stopped');
    // Typed in the terminal: it arrives as a transcript row like any other.
    h.messages.set('s1', [...(h.messages.get('s1') ?? []), prompt('s1', T0 - 1_000)]);
    act(() => emitCapture('s1'));
    await tick(300);
    expect(result.current.tasks[0]).toMatchObject({ status: 'running', apiError: null, apiErrorText: null });
    expect(h.rows[0]).toMatchObject({ apiError: null, apiErrorText: null });
  });

  it('Mark as Done clears it; Mark as Not Done puts back what the transcript still ends on', async () => {
    h.rows = [task()];
    h.messages.set('s1', [prompt('s1', T0 - 90_000), stopped('s1', T0 - 60_000)]);
    const { result } = renderHook(() => useTasks());
    await tick();
    await act(async () => {
      await result.current.setDone(1, true);
    });
    expect(result.current.tasks[0]).toMatchObject({ status: 'done', apiError: null });
    expect(h.rows[0]).toMatchObject({ status: 'done', apiError: null, apiErrorText: null });
    // A re-derivation keeps it done, and cleared.
    act(() => emitCapture('s1'));
    await tick(300);
    expect(result.current.tasks[0]).toMatchObject({ status: 'done', apiError: null });
    await act(async () => {
      await result.current.setDone(1, false);
    });
    expect(result.current.tasks[0]).toMatchObject({ status: 'idle', apiError: 'stopped', apiErrorText: STOPPED });
  });

  it('Archive clears it', async () => {
    h.rows = [task()];
    h.messages.set('s1', [prompt('s1', T0 - 90_000), stopped('s1', T0 - 60_000)]);
    const { result } = renderHook(() => useTasks());
    await tick();
    await act(async () => {
      await result.current.archive(1);
    });
    expect(result.current.tasks[0]).toMatchObject({ status: 'archived', apiError: null, apiErrorText: null });
  });
});

describe('waiting on you outside the transcript: a prompt, the trust dialog, a preview (#367)', () => {
  const sources = {
    prompt: (id: number, on: boolean) => {
      if (on) h.prompt.set(id, { requestId: 'r' });
      else h.prompt.delete(id);
      for (const cb of [...h.promptListeners]) cb(id, on ? h.prompt.get(id) : null);
    },
    trust: (id: number, on: boolean) => {
      if (on) h.trust.add(id);
      else h.trust.delete(id);
      for (const cb of [...h.trustListeners]) cb(id, on);
    },
    preview: (id: number, on: boolean) => {
      if (on) h.preview.set(id, { id: 'p' });
      else h.preview.delete(id);
      for (const cb of [...h.previewListeners]) cb(id);
    },
    // A posted comment's deletion asked for (#427): the session's call waits.
    deletion: (id: number, on: boolean) => {
      if (on) h.deletion.set(id, { requestId: 'x' });
      else h.deletion.delete(id);
      for (const cb of [...h.deletionListeners]) cb(id);
    },
  };

  for (const [name, signal] of Object.entries(sources)) {
    it(`${name}: blocks at once and announces it, then re-derives when it goes`, async () => {
      h.rows = [task()];
      h.messages.set('s1', [prompt('s1', T0 - 90_000), finished('s1', T0 - 60_000)]);
      const { result } = renderHook(() => useTasks());
      await tick();
      expect(result.current.tasks[0]?.status).toBe('idle');
      vi.mocked(noteStatusChange).mockClear();

      act(() => signal(1, true));
      expect(result.current.tasks[0]?.status).toBe('blocked');
      expect(noteStatusChange).toHaveBeenCalledWith(1, 'idle', 'blocked', 't');
      await tick();
      expect(h.rows[0]?.status).toBe('blocked');
      // Already blocked: nothing announced twice.
      act(() => signal(1, true));
      expect(noteStatusChange).toHaveBeenCalledTimes(1);

      act(() => signal(1, false));
      await tick();
      expect(result.current.tasks[0]?.status).toBe('idle');
    });
  }

  it('a status read also retires deletion cards whose call the transcript ended (#427)', async () => {
    h.rows = [task()];
    h.messages.set('s1', [prompt('s1', T0 - 90_000), finished('s1', T0 - 60_000)]);
    h.retireDeletions.mockClear();
    renderHook(() => useTasks());
    await tick();
    expect(h.retireDeletions).toHaveBeenCalledWith(1, expect.any(Set));
  });

  it('leaves an archived task alone, and stops listening on unmount', async () => {
    h.rows = [task({ status: 'archived' })];
    const { result, unmount } = renderHook(() => useTasks());
    await tick();
    act(() => sources.prompt(1, true));
    act(() => sources.trust(1, true));
    act(() => sources.preview(1, true));
    act(() => sources.deletion(1, true));
    expect(result.current.tasks[0]?.status).toBe('archived');
    expect(noteStatusChange).not.toHaveBeenCalled();
    unmount();
    expect(h.promptListeners.size + h.trustListeners.size + h.previewListeners.size + h.deletionListeners.size).toBe(0);
  });
});

describe('per-task state of an archived task (#367)', () => {
  it('archivedAndGone: archived and no longer listed, nothing else', () => {
    const a = task({ id: 1, status: 'archived' });
    const b = task({ id: 2 });
    const c = task({ id: 3, status: 'archived' });
    expect(archivedAndGone([a, b, c], [b, c])).toEqual([1]);
    // Missing but not archived: a reload that began before it existed (#184).
    expect(archivedAndGone([a, b, c], [a, c])).toEqual([]);
    expect(archivedAndGone([], [b])).toEqual([]);
  });

  it('keeps what an archived task shows while it is listed, and drops it once a reload no longer lists it', async () => {
    h.rows = [task(), task({ id: 2, sessionId: 's2', worktreePath: '/wt/2' })];
    h.messages.set('s1', [prompt('s1', T0 - 90_000), finished('s1', T0 - 60_000)]);
    h.messages.set('s2', [prompt('s2', T0 - 90_000), finished('s2', T0 - 30_000)]);
    const { result } = renderHook(() => useTasks());
    await tick();
    expect(result.current.signals.get(1)?.finishedAt).toBe(T0 - 60_000);
    await act(async () => {
      await result.current.archive(1);
    });
    expect(result.current.tasks.find((t) => t.id === 1)?.status).toBe('archived');
    expect(result.current.signals.get(1)?.finishedAt).toBe(T0 - 60_000);
    // The database no longer lists it, as listTasks does for an archived row.
    h.rows = h.rows.filter((r) => r.id !== 1);
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.tasks.map((t) => t.id)).toEqual([2]);
    expect(result.current.signals.has(1)).toBe(false);
    expect(result.current.signals.get(2)?.finishedAt).toBe(T0 - 30_000);
  });

  it('keeps the state of a task one reload missed, when it was not archived (#184)', async () => {
    h.rows = [task()];
    h.messages.set('s1', [prompt('s1', T0 - 90_000), finished('s1', T0 - 60_000)]);
    const { result } = renderHook(() => useTasks());
    await tick();
    const signals = result.current.signals;
    const rows = h.rows;
    h.rows = [];
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.tasks).toEqual([]);
    expect(result.current.signals).toBe(signals);
    h.rows = rows;
    await act(async () => {
      await result.current.refresh();
    });
    expect(result.current.signals.get(1)?.finishedAt).toBe(T0 - 60_000);
  });
});

describe('pinned tasks (#469)', () => {
  it('pins at the end of Pinned, and unpins, storing each', async () => {
    h.rows = [task({ id: 1, pinnedPosition: 1 }), task({ id: 2, pinnedPosition: 2.5, worktreePath: '/wt/2', sessionId: 's2' }), task({ id: 3, worktreePath: '/wt/3', sessionId: 's3' })];
    const { result } = renderHook(() => useTasks());
    await tick();
    await act(async () => {
      await result.current.setPinned(3, true);
    });
    expect(result.current.tasks.find((t) => t.id === 3)?.pinnedPosition).toBe(3);
    expect(h.rows.find((t) => t.id === 3)?.pinnedPosition).toBe(3);
    await act(async () => {
      await result.current.setPinned(1, false);
    });
    expect(result.current.tasks.find((t) => t.id === 1)?.pinnedPosition).toBeNull();
    expect(h.rows.find((t) => t.id === 1)?.pinnedPosition).toBeNull();
  });

  it('writes nothing for a pin already there, or on a Done task', async () => {
    h.rows = [task({ id: 1, pinnedPosition: 1 }), task({ id: 2, status: 'done', worktreePath: '/wt/2', sessionId: 's2' })];
    h.messages.set('s2', [finished('s2', T0 - 60_000)]);
    const { result } = renderHook(() => useTasks());
    await tick();
    vi.mocked(db.updateTask).mockClear();
    await act(async () => {
      await result.current.setPinned(1, true);
      await result.current.setPinned(2, true);
    });
    expect(db.updateTask).not.toHaveBeenCalled();
    expect(result.current.tasks.find((t) => t.id === 2)?.pinnedPosition).toBeNull();
  });

  it('Move Up and Move Down write the one row that moves; none past the ends', async () => {
    h.rows = [1, 2, 3].map((id) => task({ id, pinnedPosition: id, worktreePath: `/wt/${id}`, sessionId: `s${id}` }));
    const { result } = renderHook(() => useTasks());
    await tick();
    expect(result.current.pinMove(1, -1, [1, 2, 3])).toBeNull();
    expect(result.current.pinMove(3, 1, [1, 2, 3])).toBeNull();
    vi.mocked(db.updateTask).mockClear();
    await act(async () => {
      result.current.pinMove(3, -1, [1, 2, 3])!();
      await Promise.resolve();
    });
    expect(db.updateTask).toHaveBeenCalledTimes(1);
    expect(db.updateTask).toHaveBeenCalledWith(3, { pinnedPosition: 1.5 });
    const order = () => [...result.current.tasks].sort((a, b) => a.pinnedPosition! - b.pinnedPosition!).map((t) => t.id);
    expect(order()).toEqual([1, 3, 2]);
    await act(async () => {
      result.current.pinMove(1, 1, [1, 3, 2])!();
      await Promise.resolve();
    });
    expect(order()).toEqual([3, 1, 2]);
  });

  it('a drop writes the row dropped, before the row it landed on or at the end', async () => {
    h.rows = [1, 2, 3].map((id) => task({ id, pinnedPosition: id, worktreePath: `/wt/${id}`, sessionId: `s${id}` }));
    const { result } = renderHook(() => useTasks());
    await tick();
    vi.mocked(db.updateTask).mockClear();
    await act(async () => {
      result.current.dropPin(1, null);
      await Promise.resolve();
    });
    expect(db.updateTask).toHaveBeenCalledWith(1, { pinnedPosition: 4 });
    await act(async () => {
      result.current.dropPin(3, 2);
      await Promise.resolve();
    });
    expect(db.updateTask).toHaveBeenLastCalledWith(3, { pinnedPosition: 1 });
    expect(h.rows.map((r) => [r.id, r.pinnedPosition])).toEqual([[1, 4], [2, 2], [3, 1]]);
  });

  it('orders tasks of different projects against each other, as the Other tab lists them', async () => {
    h.rows = [
      task({ id: 1, projectId: 1, pinnedPosition: 1 }),
      task({ id: 2, projectId: 2, pinnedPosition: 2, worktreePath: '/wt/2', sessionId: 's2' }),
      task({ id: 3, projectId: null, pinnedPosition: 3, worktreePath: '/wt/3', sessionId: 's3' }),
    ];
    const { result } = renderHook(() => useTasks());
    await tick();
    await act(async () => {
      result.current.dropPin(3, 2);
      await Promise.resolve();
    });
    expect(h.rows.find((r) => r.id === 3)?.pinnedPosition).toBe(1.5);
    // Move Up past a row of another project, as shown.
    await act(async () => {
      result.current.pinMove(3, -1, [1, 3, 2])!();
      await Promise.resolve();
    });
    expect(h.rows.find((r) => r.id === 3)?.pinnedPosition).toBe(0);
  });

  it('a pinned task in Needs You for now is stepped over by Move Up, and the top shown row offers none', async () => {
    h.rows = [1, 9, 2].map((id, i) => task({ id, pinnedPosition: i + 1, worktreePath: `/wt/${id}`, sessionId: `s${id}` }));
    const { result } = renderHook(() => useTasks());
    await tick();
    // Pinned shows 1, 2; 9 is in Needs You.
    expect(result.current.pinMove(1, -1, [1, 2])).toBeNull();
    await act(async () => {
      result.current.pinMove(2, -1, [1, 2])!();
      await Promise.resolve();
    });
    const order = [...h.rows].sort((a, b) => a.pinnedPosition! - b.pinnedPosition!).map((r) => r.id);
    expect(order.filter((id) => id !== 9)).toEqual([2, 1]);
  });

  it('Mark as Done unpins, and Not Done does not pin again', async () => {
    h.rows = [task({ pinnedPosition: 2 })];
    const { result } = renderHook(() => useTasks());
    await tick();
    await act(async () => {
      await result.current.setDone(1, true);
    });
    expect(result.current.tasks[0]).toMatchObject({ status: 'done', pinnedPosition: null });
    expect(h.rows[0]).toMatchObject({ status: 'done', pinnedPosition: null });
    await act(async () => {
      await result.current.setDone(1, false);
    });
    expect(result.current.tasks[0]).toMatchObject({ status: 'idle', pinnedPosition: null });
  });

  it('Archive unpins', async () => {
    h.rows = [task({ pinnedPosition: 2 })];
    const { result } = renderHook(() => useTasks());
    await tick();
    await act(async () => {
      await result.current.archive(1);
    });
    expect(result.current.tasks[0]).toMatchObject({ status: 'archived', pinnedPosition: null });
    expect(db.archiveTask).toHaveBeenCalledWith(1);
  });
});

describe('a pinned task whose PR merges leaves Pinned (#474)', () => {
  let stored: Map<string, string>;
  beforeEach(() => {
    stored = new Map();
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      value: {
        getItem: (k: string) => stored.get(k) ?? null,
        setItem: (k: string, v: string) => void stored.set(k, v),
        removeItem: (k: string) => void stored.delete(k),
      },
    });
    resetMergeUnpinForTests();
  });
  afterEach(() => setPrFetcherForTests(async () => null));

  /** useTasks with the watch wired as App wires it: the menu's own unpin. */
  function renderWithWatch() {
    return renderHook(() => {
      const t = useTasks();
      useUnpinOnMerge(t.tasks, (id) => void t.setPinned(id, false));
      return t;
    });
  }

  async function prAnswer(state: 'open' | 'merged' | 'closed'): Promise<void> {
    setPrFetcherForTests(async () => prOf({ state }));
    await act(async () => {
      await refreshPrStatus(task({ id: 1 }), { force: true });
    });
    await tick();
  }

  it('unpins on the merge through setPinned and updateTask; a pin again sticks; Not Done does not pin', async () => {
    h.rows = [task({ id: 1, pinnedPosition: 1 })];
    const { result } = renderWithWatch();
    await tick();
    await prAnswer('open');
    expect(h.rows[0]?.pinnedPosition).toBe(1);
    vi.mocked(db.updateTask).mockClear();
    await prAnswer('merged');
    expect(db.updateTask).toHaveBeenCalledWith(1, { pinnedPosition: null });
    expect(h.rows[0]?.pinnedPosition).toBeNull();
    expect(result.current.tasks[0]?.pinnedPosition).toBeNull();
    // Pinned again by hand: later answers leave it.
    await act(async () => {
      await result.current.setPinned(1, true);
    });
    await prAnswer('merged');
    await prAnswer('merged');
    expect(h.rows[0]?.pinnedPosition).toBe(1);
    // Done unpins (#469); Not Done never pins again.
    await act(async () => {
      await result.current.setDone(1, true);
    });
    await act(async () => {
      await result.current.setDone(1, false);
    });
    expect(h.rows[0]?.pinnedPosition).toBeNull();
  });

  it('a PR closed without merging leaves the pin', async () => {
    h.rows = [task({ id: 1, pinnedPosition: 1 })];
    renderWithWatch();
    await tick();
    await prAnswer('open');
    await prAnswer('closed');
    expect(h.rows[0]?.pinnedPosition).toBe(1);
  });
});
