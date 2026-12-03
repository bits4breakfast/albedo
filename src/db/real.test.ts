/**
 * Queries executed against a REAL SQLite, on the shipped schema.
 *
 * Structural tests assert on the SQL string. That caught nothing when
 * listPastSessions counted matching rows instead of whole sessions (37 sessions
 * reported ~3 messages each instead of ~559), and nothing when the usage window
 * summed cache_read across turns (5.9M reported as 227M). Both look like
 * plausible numbers in the UI. These tests run the queries and check the
 * arithmetic.
 *
 * Fixtures deliberately seed the SHAPE that breaks these aggregates: one JSONL
 * line expanding into several `messages` rows carrying identical raw_json, and
 * a session whose id appears in more than one transcript file.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import BetterSqlite3 from 'better-sqlite3';

import schemaSql from './schema.sql?raw';
import { createTestDb, migrationsInOrder, seedTranscriptFile, seedTurn, toPositional, type TestDb } from './testkit';

const harness = vi.hoisted(() => ({ db: null as unknown }));

vi.mock('@tauri-apps/plugin-sql', () => ({
  default: { load: async () => harness.db },
}));

import {
  adoptSessionIntoTask,
  archiveTask,
  compactHistory,
  createTask,
  deleteTask,
  findTaskBySessionId,
  findTaskByWorktreePath,
  hasTranscriptForSession,
  repairSelfBasedTasks,
  getMessages,
  insertMessages,
  listTranscriptFiles,
  listTranscriptFilesNeedingTitle,
  listTasks,
  getTask,
  onTasksChanged,
  resetDb,
  setTranscriptTitle,
  renameTask,
  touchTaskActivity,
  updateTask,
  setTaskSummary,
} from './index';
import { listPastSessions, PROMPT_CHARS } from './sessions';
import { deriveStatus } from '../capture/status';
import { windowUsage } from '../capture/usage';
import { contextUsage } from '../capture/context';
import { touchedFiles } from './touched';
import { DEFAULT_CAREFUL, DEFAULT_SET_ASIDE, projectFocus } from '../guide/focus';
import {
  backfillProjectsFromTasks,
  createProject,
  findWorktreeProjects,
  getProject,
  updateProject,
  listUnclaimedRepos,
} from './projects';

let db: TestDb;

beforeEach(() => {
  resetDb();
  db = createTestDb();
  harness.db = db;
});

// ---------------------------------------------------------------------------

describe('the harness itself', () => {
  it('applies the shipped schema and every real migration, in order', () => {
    const names = migrationsInOrder().map((m) => m.name);
    expect(names.length).toBeGreaterThan(0);
    expect([...names].sort()).toEqual(names); // filename order

    const tables = db.raw
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all() as { name: string }[];
    const set = new Set(tables.map((t) => t.name));
    for (const t of ['messages', 'tasks', 'transcript_files', 'projects', 'messages_fts']) {
      expect(set.has(t), `missing table ${t}`).toBe(true);
    }
    // columns added by later migrations really are present
    const taskCols = (db.raw.prepare('PRAGMA table_info(tasks)').all() as { name: string }[]).map(
      (c) => c.name,
    );
    expect(taskCols).toContain('project_id');
    expect(taskCols).toContain('owns_worktree');
    expect(taskCols).toContain('kind');
    expect(taskCols).toContain('seen_at');
    expect(taskCols).toContain('summary');
    expect(taskCols).toContain('api_error');
    expect(taskCols).toContain('api_error_text');
    expect(taskCols).toContain('pinned_position');
  });

  it('rewrites $n placeholders positionally, including reuse and reordering', () => {
    expect(toPositional('a=$1 AND b=$2', ['x', 'y'])).toEqual({ sql: 'a=? AND b=?', binds: ['x', 'y'] });
    expect(toPositional('a=$2 AND b=$1', ['x', 'y'])).toEqual({ sql: 'a=? AND b=?', binds: ['y', 'x'] });
    expect(toPositional('a=$1 OR b=$1', ['x'])).toEqual({ sql: 'a=? OR b=?', binds: ['x', 'x'] });
  });

  it('leaves JSON paths alone — `$.` is not a placeholder', () => {
    const out = toPositional(`json_extract(raw_json,'$.message.usage.input_tokens') > $1`, [5]);
    expect(out.sql).toContain("'$.message.usage.input_tokens'");
    expect(out.binds).toEqual([5]);
  });

  it('coerces booleans the way sqlx does', () => {
    expect(toPositional('a=$1 AND b=$2', [true, false]).binds).toEqual([1, 0]);
  });

  it('drives the messages_fts triggers for real', async () => {
    await insertMessages([
      {
        taskId: null, sessionId: 's', seq: 0, role: 'user',
        toolName: null, targetPath: null, body: 'retry the uploader',
        rawJson: '{}', agentId: null, ts: 1,
      },
    ]);
    const hits = db.raw.prepare("SELECT rowid FROM messages_fts WHERE messages_fts MATCH ?").all('"retry"');
    expect(hits).toHaveLength(1); // the AFTER INSERT trigger fired
  });
});

// ---------------------------------------------------------------------------

describe('listPastSessions — executed', () => {
  function seedSession(sessionId: string, turns: number, ts0: number): void {
    for (let i = 0; i < turns; i++) {
      seedTurn(db, {
        sessionId,
        line: i,
        ts: ts0 + i,
        blocks: [
          { role: 'assistant', body: `thinking ${i}`, toolName: 'thinking' },
          { role: 'assistant', body: `answer ${i} mentions widget` },
          { role: 'tool_use', body: `Bash: echo ${i}`, toolName: 'Bash' },
        ],
      });
    }
  }

  it('counts the WHOLE session, not the rows that matched the query', async () => {
    // The 168x bug, in miniature. 30 rows in the session; exactly one of them
    // contains "needle".
    seedSession('s1', 10, 1_000);
    seedTurn(db, {
      sessionId: 's1', line: 99, ts: 2_000,
      blocks: [{ role: 'user', body: 'the needle is here' }],
    });
    seedTranscriptFile(db, { path: '/p/s1.jsonl', sessionId: 's1', cwd: '/w', title: 'Widgets' });

    const unfiltered = await listPastSessions();
    expect(unfiltered[0]?.messageCount).toBe(31);

    const filtered = await listPastSessions({ query: 'needle' });
    expect(filtered).toHaveLength(1);
    // The wrong implementation reports 1 here.
    expect(filtered[0]?.messageCount).toBe(31);
  });

  it('counts the main thread only, but takes activity times from subagents too (#74)', async () => {
    seedSession('s1', 2, 1_000); // 6 main-thread rows
    db.raw
      .prepare(
        `INSERT INTO messages (task_id, session_id, agent_id, seq, role, body, raw_json, ts)
         VALUES (NULL, 's1', 'agent-a1', ?, 'assistant', 'subagent row', '{}', ?)`,
      )
      .run(0, 5_000);
    seedTranscriptFile(db, { path: '/p/s1.jsonl', sessionId: 's1', cwd: '/w' });
    const [s] = await listPastSessions();
    expect(s?.messageCount).toBe(6);
    expect(s?.firstTs).toBe(1_000);
    expect(s?.lastTs).toBe(5_000);
  });

  it("takes cwd and title from the main transcript, even when a subagent file is newer (#74)", async () => {
    // Subagent files are registered under the parent's session id with an
    // empty-title sentinel and their own cwd; the newest-file rule picked it.
    seedSession('s1', 2, 1_000);
    seedTranscriptFile(db, { path: '/p/proj/s1.jsonl', sessionId: 's1', cwd: '/w', title: 'Real title', updatedAt: 1 });
    seedTranscriptFile(db, {
      path: '/p/proj/s1/subagents/agent-a1.jsonl', sessionId: 's1', cwd: '/w/.claude/worktrees/a1', title: '', updatedAt: 9,
    });
    const [s] = await listPastSessions();
    expect(s?.title).toBe('Real title');
    expect(s?.cwd).toBe('/w');
    expect(s?.messageCount).toBe(6);
    expect(await listPastSessions({ cwd: '/w/.claude/worktrees/a1' })).toEqual([]);
  });

  it("reports a titleless main transcript's '' sentinel as no title", async () => {
    seedSession('s1', 1, 1_000);
    seedTranscriptFile(db, { path: '/p/s1.jsonl', sessionId: 's1', cwd: '/w', title: '' });
    expect((await listPastSessions())[0]?.title).toBeNull();
  });

  it('does NOT multiply counts when a session spans several transcript files', async () => {
    // Invisible until the first resume or compaction, and then it looks like
    // data corruption. No session is multi-file on the user's machine yet.
    seedSession('s1', 4, 1_000); // 12 rows
    seedTranscriptFile(db, { path: '/p/a.jsonl', sessionId: 's1', cwd: '/w', title: 'older', updatedAt: 1 });
    seedTranscriptFile(db, { path: '/p/b.jsonl', sessionId: 's1', cwd: '/w2', title: 'newer', updatedAt: 9 });
    seedTranscriptFile(db, { path: '/p/c.jsonl', sessionId: 's1', cwd: '/w3', title: 'newest', updatedAt: 99 });

    const [s] = await listPastSessions();
    expect(s?.messageCount).toBe(12); // not 36
    // and the bare columns come from the most recently updated file
    expect(s?.title).toBe('newest');
    expect(s?.cwd).toBe('/w3');
  });

  it('returns one row per session, newest activity first', async () => {
    seedSession('old', 2, 1_000);
    seedSession('new', 2, 50_000);
    seedSession('mid', 2, 20_000);
    for (const id of ['old', 'new', 'mid']) {
      seedTranscriptFile(db, { path: `/p/${id}.jsonl`, sessionId: id, cwd: '/w' });
    }
    expect((await listPastSessions()).map((s) => s.sessionId)).toEqual(['new', 'mid', 'old']);
  });

  it('reports first and last timestamps across the whole session', async () => {
    seedSession('s1', 5, 1_000);
    seedTranscriptFile(db, { path: '/p/s1.jsonl', sessionId: 's1' });
    const [s] = await listPastSessions();
    expect(s?.firstTs).toBe(1_000);
    expect(s?.lastTs).toBe(1_004);
  });

  it('applies `since` to the session, not to its rows', async () => {
    seedSession('long', 3, 1_000); // starts old...
    seedTurn(db, { sessionId: 'long', line: 50, ts: 90_000 }); // ...but is still active
    seedSession('stale', 3, 1_000);
    for (const id of ['long', 'stale']) seedTranscriptFile(db, { path: `/p/${id}.jsonl`, sessionId: id });

    const recent = await listPastSessions({ since: 50_000 });
    expect(recent.map((s) => s.sessionId)).toEqual(['long']);
    // and its count is still the full session, not just its recent rows
    expect(recent[0]?.messageCount).toBe(10);
  });

  const taskBase = {
    projectId: null, repoPath: '/repo', baseBranch: 'main', branch: 'b',
    worktreePath: '/wt/b', ownsWorktree: true, createdBranch: true, kind: 'work' as const,
  };

  it('surfaces taskId when any row of the session was adopted', async () => {
    const t = await createTask({ ...taskBase, title: 't' });
    seedTurn(db, { sessionId: 's1', line: 0, ts: 1, taskId: null });
    seedTurn(db, { sessionId: 's1', line: 1, ts: 2, taskId: t.id });
    seedTranscriptFile(db, { path: '/p/s1.jsonl', sessionId: 's1' });
    expect((await listPastSessions())[0]?.taskId).toBe(t.id);
  });

  // Archiving keeps the task row and its session id, so a session imported
  // back from History was tagged with it: "Open Task" then opened nothing.
  it('treats rows of an archived task as held by no task, and lets a new task adopt them', async () => {
    const old = await createTask({ ...taskBase, title: 'old' });
    await updateTask(old.id, { sessionId: 's1' });
    await archiveTask(old.id);
    seedTurn(db, { sessionId: 's1', line: 0, ts: 1, taskId: old.id });
    seedTranscriptFile(db, { path: '/p/s1.jsonl', sessionId: 's1' });
    expect((await listPastSessions())[0]?.taskId).toBeNull();

    const resumed = await createTask({ ...taskBase, title: 'resumed', ownsWorktree: false });
    await adoptSessionIntoTask('s1', resumed.id);
    expect((await listPastSessions())[0]?.taskId).toBe(resumed.id);
  });

  it('survives punctuation in the query instead of raising an FTS5 syntax error', async () => {
    seedTurn(db, { sessionId: 's1', line: 0, ts: 1, blocks: [{ role: 'user', body: "it's broken" }] });
    seedTranscriptFile(db, { path: '/p/s1.jsonl', sessionId: 's1' });
    await expect(listPastSessions({ query: `it's` })).resolves.toHaveLength(1);
    await expect(listPastSessions({ query: 'NEAR(a b) OR -x:' })).resolves.toEqual([]);
  });

  it('honours the limit', async () => {
    for (let i = 0; i < 5; i++) {
      seedTurn(db, { sessionId: `s${i}`, line: 0, ts: 1_000 + i });
      seedTranscriptFile(db, { path: `/p/s${i}.jsonl`, sessionId: `s${i}` });
    }
    expect(await listPastSessions({ limit: 2 })).toHaveLength(2);
  });
});

// ---------------------------------------------------------------------------

describe('usage and context aggregates — executed', () => {
  const NOW = 10_000_000;
  const CACHE = 186_000;

  /** N turns of one long session, each re-reading the same cached context. */
  function seedRepeatedTurns(n: number, sessionId = 's1'): void {
    for (let i = 0; i < n; i++) {
      seedTurn(db, {
        sessionId,
        line: i,
        ts: NOW - 3_600_000 + i,
        // three rows per line, all sharing raw_json — the shape that made the
        // naive per-row sum triple every figure
        blocks: [
          { role: 'assistant', body: 't', toolName: 'thinking' },
          { role: 'assistant', body: 'a' },
          { role: 'tool_use', body: 'Bash: x', toolName: 'Bash' },
        ],
        usage: { input: 10, output: 50, cacheCreation: 100, cacheRead: CACHE },
      });
    }
  }

  it('does not let cache_read grow the window total with turn count', async () => {
    seedRepeatedTurns(50);
    const a = await windowUsage('5h', NOW);
    expect(a.inputTokens).toBe(50 * 110); // input + cache_creation only
    expect(a.outputTokens).toBe(50 * 50);
    expect(a.cacheReadTokens).toBe(50 * CACHE);
    // the bug: 50 * 186,000 folded into the headline
    expect(a.inputTokens).toBeLessThan(CACHE);
  });

  it('scales spend with turns while cache_read stays out of it', async () => {
    seedRepeatedTurns(10, 'a');
    seedRepeatedTurns(40, 'b');
    const all = await windowUsage('5h', NOW);
    expect(all.inputTokens).toBe(50 * 110); // counted across sessions
    expect(all.cacheReadTokens).toBe(50 * CACHE);
  });

  it('de-duplicates the three rows each turn expanded into', async () => {
    seedRepeatedTurns(7);
    const w = await windowUsage('5h', NOW);
    expect(w.inputTokens).toBe(7 * 110); // input + cache_creation, once per line, not 21 times
    expect(w.outputTokens).toBe(7 * 50);
    expect(w.cacheReadTokens).toBe(7 * CACHE);
  });

  it('keeps the burn rate free of the same inflation', async () => {
    seedRepeatedTurns(50);
    const w = await windowUsage('5h', NOW);
    expect(w.cacheReadTokens).toBe(50 * CACHE);
    // (5500 + 2500) spent over ~1h
    expect(w.burnRate).toBeLessThan(20_000);
  });

  it('excludes turns outside the window', async () => {
    seedTurn(db, { sessionId: 's1', line: 0, ts: NOW - 6 * 3_600_000, usage: { input: 999_999 } });
    seedTurn(db, { sessionId: 's1', line: 1, ts: NOW - 60_000, usage: { input: 7 } });
    expect((await windowUsage('5h', NOW)).inputTokens).toBe(7);
  });

  it('contextUsage sums ALL THREE counters — the opposite rule, on one turn', async () => {
    seedTurn(db, {
      sessionId: 's1', line: 0, ts: NOW - 1_000,
      usage: { input: 2, cacheCreation: 10_889, cacheRead: 186_919 },
    });
    const u = await contextUsage('s1');
    expect(u?.used).toBe(197_810); // occupancy, not consumption
    expect(u?.limit).toBe(200_000);
    expect(u?.limitBasis).toBe('inferred');
  });

  it('contextUsage takes the LATEST turn and the session PEAK', async () => {
    seedTurn(db, { sessionId: 's1', line: 0, ts: 1, usage: { cacheRead: 250_000 } });
    seedTurn(db, { sessionId: 's1', line: 1, ts: 2, usage: { cacheRead: 50_000 } }); // compacted
    const u = await contextUsage('s1');
    expect(u?.used).toBe(50_000); // latest turn
    expect(u?.limit).toBe(1_000_000); // peak proves it is not a 200k session
    expect(u?.limitBasis).toBe('known');
  });

  it('returns null for a session with no usage record', async () => {
    expect(await contextUsage('nope')).toBeNull();
  });
});

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------

describe('touchedFiles — executed', () => {
  it('merges transcript touches per worktree-relative path without duplicating', async () => {
    const project = await createProject({
      name: 'p', repoPath: '/repo', worktreeRoot: '/wt', defaultBaseBranch: null,
    });
    const task = await createTask({
      title: 't', projectId: project.id, repoPath: '/repo', baseBranch: 'main',
      branch: 'b', worktreePath: '/wt/slug', ownsWorktree: true, createdBranch: true, kind: 'work',
    });

    // The same file, written three times, named absolutely and relatively.
    await insertMessages([
      { taskId: task.id, sessionId: 's1', seq: 0, role: 'tool_use', toolName: 'Edit',
        targetPath: '/wt/slug/src/a.ts', body: 'Edit', rawJson: '{}', agentId: null, ts: 10 },
      { taskId: task.id, sessionId: 's1', seq: 100, role: 'tool_use', toolName: 'Write',
        targetPath: '/wt/slug/src/a.ts', body: 'Write', rawJson: '{}', agentId: null, ts: 20 },
      { taskId: task.id, sessionId: 's1', seq: 200, role: 'tool_use', toolName: 'Edit',
        targetPath: 'src/a.ts', body: 'Edit', rawJson: '{}', agentId: null, ts: 30 },
      { taskId: task.id, sessionId: 's1', seq: 300, role: 'tool_use', toolName: 'Edit',
        targetPath: '/wt/slug/src/b.ts', body: 'Edit', rawJson: '{}', agentId: null, ts: 40 },
      // a read must not count as a touch
      { taskId: task.id, sessionId: 's1', seq: 400, role: 'tool_use', toolName: 'Read',
        targetPath: '/wt/slug/src/c.ts', body: 'Read', rawJson: '{}', agentId: null, ts: 50 },
    ]);

    const files = await touchedFiles(task.id);
    const paths = files.map((f) => f.path);
    expect(new Set(paths).size, `duplicate rows: ${paths.join(', ')}`).toBe(paths.length);
    expect(paths).toContain('src/a.ts');
    expect(paths).toContain('src/b.ts');
    expect(paths).not.toContain('src/c.ts');
  });
});


// ---------------------------------------------------------------------------

describe('branch and first prompt — the discriminators', () => {
  /** Seed a line with a git branch on the envelope, as the adapter would. */
  function seedBranchedTurn(
    sessionId: string,
    line: number,
    ts: number,
    branch: string | null,
    body: string,
    role = 'user',
    agentId: string | null = null,
  ): void {
    const raw = JSON.stringify({
      type: role === 'user' ? 'user' : 'assistant',
      sessionId, timestamp: new Date(ts).toISOString(), cwd: '/w',
      ...(branch === null ? {} : { gitBranch: branch }),
      ...(agentId === null ? {} : { agentId, isSidechain: true }),
      message: { role, content: body },
    });
    db.raw
      .prepare(
        `INSERT INTO messages (task_id, session_id, agent_id, seq, role, tool_name, target_path, body, raw_json, ts)
         VALUES (NULL, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)`,
      )
      .run(sessionId, agentId, line * 100, role, body, raw, ts);
  }

  it('reports the branch the session ENDED on', async () => {
    seedBranchedTurn('s1', 0, 1, 'master', 'start here');
    seedBranchedTurn('s1', 1, 2, 'ACME-2346', 'switched');
    seedBranchedTurn('s1', 2, 3, 'PLATFORM-1NF', 'switched again');
    seedTranscriptFile(db, { path: '/p/s1.jsonl', sessionId: 's1', cwd: '/w' });
    expect((await listPastSessions())[0]?.branch).toBe('PLATFORM-1NF');
  });

  it('skips rows with no branch rather than reporting null', async () => {
    seedBranchedTurn('s1', 0, 1, 'ACME-2346', 'real work');
    seedBranchedTurn('s1', 1, 2, null, 'a line with no envelope branch');
    seedTranscriptFile(db, { path: '/p/s1.jsonl', sessionId: 's1', cwd: '/w' });
    expect((await listPastSessions())[0]?.branch).toBe('ACME-2346');
  });

  it('is null when the session never recorded one', async () => {
    seedBranchedTurn('s1', 0, 1, null, 'no branch anywhere');
    seedTranscriptFile(db, { path: '/p/s1.jsonl', sessionId: 's1', cwd: '/w' });
    expect((await listPastSessions())[0]?.branch).toBeNull();
  });

  it('SKIPS injected openers and takes the first prompt the human typed', async () => {
    // 75 of the user's 115 sessions open with one of these. Taking the naive
    // first user row collapses 115 sessions onto 43 distinct labels.
    seedBranchedTurn('s1', 0, 1, 'master', '<command-name>/resume</command-name>');
    seedBranchedTurn('s1', 1, 2, 'master', '[Request interrupted by user]');
    seedBranchedTurn('s1', 2, 3, 'master', 'fix the uploader retry logic');
    seedTranscriptFile(db, { path: '/p/s1.jsonl', sessionId: 's1', cwd: '/w' });
    expect((await listPastSessions())[0]?.firstPrompt).toBe('fix the uploader retry logic');
  });

  it('differentiates sessions that share a branch and a cwd', async () => {
    // The actual complaint: 18 sessions on `master`, all in the same checkout.
    for (const [i, prompt] of ['add retry to uploader', 'investigate the slow query', 'rename the config keys'].entries()) {
      seedBranchedTurn(`s${i}`, 0, 100 + i, 'master', '<command-name>/clear</command-name>');
      seedBranchedTurn(`s${i}`, 1, 200 + i, 'master', prompt);
      seedTranscriptFile(db, { path: `/p/s${i}.jsonl`, sessionId: `s${i}`, cwd: '/Users/x/www/acme' });
    }
    const rows = await listPastSessions();
    expect(rows).toHaveLength(3);
    expect(new Set(rows.map((r) => r.cwd)).size).toBe(1); // cwd tells them apart: no
    expect(new Set(rows.map((r) => r.branch)).size).toBe(1); // branch: also no
    expect(new Set(rows.map((r) => r.firstPrompt)).size).toBe(3); // prompt: yes
  });

  it('collapses newlines and truncates a long opening prompt', async () => {
    seedBranchedTurn('s1', 0, 1, 'master', `first line\n\n\tsecond   line ${'x'.repeat(600)}`);
    seedTranscriptFile(db, { path: '/p/s1.jsonl', sessionId: 's1', cwd: '/w' });
    const p = (await listPastSessions())[0]?.firstPrompt ?? '';
    expect(p).not.toContain('\n');
    expect(p).not.toContain('  ');
    expect(p.length).toBeLessThanOrEqual(PROMPT_CHARS);
    expect(p.startsWith('first line second line')).toBe(true);
  });

  it('is null when a session has only injected openers', async () => {
    seedBranchedTurn('s1', 0, 1, 'master', '<command-name>/status</command-name>');
    seedTranscriptFile(db, { path: '/p/s1.jsonl', sessionId: 's1', cwd: '/w' });
    expect((await listPastSessions())[0]?.firstPrompt).toBeNull();
  });

  it('ignores assistant rows when looking for the opening prompt', async () => {
    seedBranchedTurn('s1', 0, 1, 'master', 'I will start now', 'assistant');
    seedBranchedTurn('s1', 1, 2, 'master', 'the human question', 'user');
    seedTranscriptFile(db, { path: '/p/s1.jsonl', sessionId: 's1', cwd: '/w' });
    expect((await listPastSessions())[0]?.firstPrompt).toBe('the human question');
  });

  it("takes the main thread's opener, not a subagent's seq-0 prompt (#74)", async () => {
    // The live shape: subagent rows carry the parent's session id and restart
    // seq at 0, so the review subagent's prompt sorted before the real opener.
    seedBranchedTurn('s1', 0, 50, 'master', 'Review the committed change in the worktree', 'user', 'agent-a1');
    seedBranchedTurn('s1', 0, 1, 'master', '<command-name>/clear</command-name>');
    seedBranchedTurn('s1', 4, 2, 'master', 'help me investigate this ticket');
    seedTranscriptFile(db, { path: '/p/s1.jsonl', sessionId: 's1', cwd: '/w' });
    expect((await listPastSessions())[0]?.firstPrompt).toBe('help me investigate this ticket');
  });

  it('skips a line Claude Code wrote itself, such as a /loop prompt it re-sent (#138)', async () => {
    const meta = JSON.stringify({
      type: 'user', isMeta: true, promptSource: 'system', turnOrigin: 'scheduled',
      sessionId: 's1', timestamp: new Date(1).toISOString(), cwd: '/w', gitBranch: 'master',
      message: { role: 'user', content: 'Check the build and report what changed.' },
    });
    db.raw
      .prepare(
        `INSERT INTO messages (task_id, session_id, agent_id, seq, role, tool_name, target_path, body, raw_json, ts)
         VALUES (NULL, 's1', NULL, 0, 'user', NULL, NULL, ?, ?, 1)`,
      )
      .run('Check the build and report what changed.', meta);
    seedBranchedTurn('s1', 1, 2, 'master', 'the human question');
    seedTranscriptFile(db, { path: '/p/s1.jsonl', sessionId: 's1', cwd: '/w' });
    expect((await listPastSessions())[0]?.firstPrompt).toBe('the human question');
  });

  it("reports the main thread's branch, not a later subagent's (#74)", async () => {
    // A subagent run in a worktree records that worktree's branch, and its
    // seq can exceed the main thread's last.
    seedBranchedTurn('s1', 0, 1, 'feature-x', 'start here');
    seedBranchedTurn('s1', 1, 2, 'feature-x', 'carry on');
    seedBranchedTurn('s1', 9, 3, 'worktree-agent-a1', 'subagent work', 'user', 'agent-a1');
    seedTranscriptFile(db, { path: '/p/s1.jsonl', sessionId: 's1', cwd: '/w' });
    expect((await listPastSessions())[0]?.branch).toBe('feature-x');
  });
});

// ---------------------------------------------------------------------------

describe('transcript title sentinel', () => {
  it("distinguishes 'not scanned' from 'scanned, no title'", async () => {
    seedTranscriptFile(db, { path: '/p/a.jsonl', sessionId: 'a', title: null });
    seedTranscriptFile(db, { path: '/p/b.jsonl', sessionId: 'b', title: '' });
    seedTranscriptFile(db, { path: '/p/c.jsonl', sessionId: 'c', title: 'Real Title' });

    // only the unscanned file is offered to the backfill
    expect((await listTranscriptFilesNeedingTitle()).map((f) => f.path)).toEqual(['/p/a.jsonl']);

    // and the sentinel never leaks out as a title
    const files = await listTranscriptFiles();
    const byPath = new Map(files.map((f) => [f.path, f.title]));
    expect(byPath.get('/p/a.jsonl')).toBeNull();
    expect(byPath.get('/p/b.jsonl')).toBeNull();
    expect(byPath.get('/p/c.jsonl')).toBe('Real Title');
  });

  it('marks a titleless file so it is never re-read', async () => {
    seedTranscriptFile(db, { path: '/p/a.jsonl', sessionId: 'a', title: null });
    await setTranscriptTitle('/p/a.jsonl', null);
    expect(await listTranscriptFilesNeedingTitle()).toEqual([]);
  });

  it('records a found title and surfaces it in the session browser', async () => {
    seedTurn(db, { sessionId: 'a', line: 0, ts: 1 });
    seedTranscriptFile(db, { path: '/p/a.jsonl', sessionId: 'a', cwd: '/w', title: null });
    await setTranscriptTitle('/p/a.jsonl', 'Refactor the uploader');
    expect((await listPastSessions())[0]?.title).toBe('Refactor the uploader');
    expect(await listTranscriptFilesNeedingTitle()).toEqual([]);
  });
});


describe('topFiles', () => {
  function seedWrite(sessionId: string, seq: number, tool: string, path: string | null): void {
    db.raw
      .prepare(
        `INSERT INTO messages (task_id, session_id, seq, role, tool_name, target_path, body, raw_json, ts)
         VALUES (NULL, ?, ?, 'tool_use', ?, ?, 'x', '{}', ?)`,
      )
      .run(sessionId, seq, tool, path, 1000 + seq);
  }

  it('returns BASENAMES, most-touched first', async () => {
    seedWrite('s1', 0, 'Edit', '/wt/slug/src/uploader.ts');
    seedWrite('s1', 100, 'Edit', '/wt/slug/src/uploader.ts');
    seedWrite('s1', 200, 'Write', '/wt/slug/src/uploader.ts');
    seedWrite('s1', 300, 'Edit', '/wt/slug/src/config.ts');
    seedWrite('s1', 400, 'Edit', '/wt/slug/src/config.ts');
    seedWrite('s1', 500, 'Edit', '/wt/slug/README.md');
    seedTranscriptFile(db, { path: '/p/s1.jsonl', sessionId: 's1', cwd: '/w' });

    const [s] = await listPastSessions();
    // basenames, never full paths — full paths were the cwd problem again
    expect(s?.topFiles).toEqual(['uploader.ts', 'config.ts', 'README.md']);
    for (const f of s?.topFiles ?? []) expect(f).not.toContain('/');
  });

  it('shows at most three', async () => {
    for (let i = 0; i < 9; i++) seedWrite('s1', i * 100, 'Edit', `/wt/f${i}.ts`);
    seedTranscriptFile(db, { path: '/p/s1.jsonl', sessionId: 's1', cwd: '/w' });
    expect((await listPastSessions())[0]?.topFiles).toHaveLength(3);
  });

  it('is an empty array for a session that wrote nothing', async () => {
    seedTurn(db, { sessionId: 's1', line: 0, ts: 1 });
    seedTranscriptFile(db, { path: '/p/s1.jsonl', sessionId: 's1', cwd: '/w' });
    expect((await listPastSessions())[0]?.topFiles).toEqual([]);
  });

  it('counts only writing tools — reading a file is not touching it', async () => {
    seedWrite('s1', 0, 'Read', '/wt/read-only.ts');
    seedWrite('s1', 100, 'Grep', '/wt/searched.ts');
    seedWrite('s1', 200, 'Edit', '/wt/written.ts');
    seedTranscriptFile(db, { path: '/p/s1.jsonl', sessionId: 's1', cwd: '/w' });
    expect((await listPastSessions())[0]?.topFiles).toEqual(['written.ts']);
  });

  it('de-duplicates basenames that collide across directories', async () => {
    seedWrite('s1', 0, 'Edit', '/wt/src/index.ts');
    seedWrite('s1', 100, 'Edit', '/wt/src/index.ts');
    seedWrite('s1', 200, 'Edit', '/wt/test/index.ts');
    seedWrite('s1', 300, 'Edit', '/wt/src/other.ts');
    seedTranscriptFile(db, { path: '/p/s1.jsonl', sessionId: 's1', cwd: '/w' });
    const files = (await listPastSessions())[0]?.topFiles ?? [];
    expect(files).toEqual(['index.ts', 'other.ts']);
    expect(new Set(files).size).toBe(files.length);
  });

  it('ignores null and blank target paths', async () => {
    seedWrite('s1', 0, 'Edit', null);
    seedWrite('s1', 100, 'Edit', '   ');
    seedWrite('s1', 200, 'Edit', '/wt/real.ts');
    seedTranscriptFile(db, { path: '/p/s1.jsonl', sessionId: 's1', cwd: '/w' });
    expect((await listPastSessions())[0]?.topFiles).toEqual(['real.ts']);
  });

  it("includes files a subagent wrote: they are the session's work", async () => {
    seedWrite('s1', 0, 'Edit', '/wt/main.ts');
    db.raw
      .prepare(
        `INSERT INTO messages (task_id, session_id, agent_id, seq, role, tool_name, target_path, body, raw_json, ts)
         VALUES (NULL, 's1', 'agent-a1', ?, 'tool_use', 'Edit', ?, 'x', '{}', 2000)`,
      )
      .run(0, '/wt/by-agent.ts');
    seedTranscriptFile(db, { path: '/p/s1.jsonl', sessionId: 's1', cwd: '/w' });
    expect([...((await listPastSessions())[0]?.topFiles ?? [])].sort()).toEqual(['by-agent.ts', 'main.ts']);
  });

  it('keeps sessions separate', async () => {
    seedWrite('s1', 0, 'Edit', '/wt/a.ts');
    seedWrite('s2', 0, 'Edit', '/wt/b.ts');
    seedTranscriptFile(db, { path: '/p/s1.jsonl', sessionId: 's1', cwd: '/w' });
    seedTranscriptFile(db, { path: '/p/s2.jsonl', sessionId: 's2', cwd: '/w' });
    const rows = await listPastSessions();
    const byId = new Map(rows.map((r) => [r.sessionId, r.topFiles]));
    expect(byId.get('s1')).toEqual(['a.ts']);
    expect(byId.get('s2')).toEqual(['b.ts']);
  });
});


// ---------------------------------------------------------------------------

describe('backfillProjectsFromTasks — worktree resolution, and never creating', () => {
  /** git's answer: every `<repo>-<SUFFIX>` directory is a worktree of `<repo>`. */
  const resolveWorktrees = async (path: string): Promise<string> => {
    const m = /^(.*\/acme)-[A-Z0-9-]+$/.exec(path);
    return m ? (m[1] as string) : path;
  };

  async function seedTask(repoPath: string, projectId: number | null = null): Promise<number> {
    const res = await db.execute(
      `INSERT INTO tasks (title, project_id, repo_path, base_branch, branch, worktree_path,
                          session_id, owns_worktree, status, created_at, last_activity_at)
       VALUES ('t', $1, $2, 'main', 'b', $2, NULL, 1, 'idle', 1, NULL)`,
      [projectId, repoPath],
    );
    return res.lastInsertId as number;
  }

  it('links a task in a WORKTREE to the existing project, creating nothing', async () => {
    // Exactly the user's database: a task in /Users/dev/www/acme-ACME-2368
    // used to produce a second project named after the worktree folder.
    const real = await createProject({
      name: 'acme', repoPath: '/Users/dev/www/acme',
      worktreeRoot: '/Users/dev/www/worktrees', defaultBaseBranch: null,
    });
    const taskId = await seedTask('/Users/dev/www/acme-ACME-2368');

    const result = await backfillProjectsFromTasks(resolveWorktrees);

    const projects = await listProjectsRaw();
    expect(projects).toHaveLength(1); // not 2
    expect(projects[0]?.name).toBe('acme');
    expect(await projectIdOf(taskId)).toBe(real.id);
    expect(result.relinked).toBe(1);
  });

  it('CREATES NO PROJECTS, whatever the input — the invariant', async () => {
    await seedTask('/Users/dev/www/never-seen-before');
    await seedTask('/Users/dev/www/acme-ACME-9999');
    await seedTask('/some/other/repo');
    await seedTask('   ');

    const result = await backfillProjectsFromTasks(resolveWorktrees);

    expect(await listProjectsRaw()).toHaveLength(0);
    expect(result.relinked).toBe(0);
    expect(result).not.toHaveProperty('created');
  });

  it('leaves an unmatched task in "Other" rather than inventing a home', async () => {
    const taskId = await seedTask('/Users/dev/www/unknown-repo');
    await backfillProjectsFromTasks(resolveWorktrees);
    expect(await projectIdOf(taskId)).toBeNull();
    expect(await listProjectsRaw()).toHaveLength(0);
  });

  it('collapses several worktrees of one repo onto that one project', async () => {
    const real = await createProject({
      name: 'acme', repoPath: '/Users/dev/www/acme',
      worktreeRoot: '/wt', defaultBaseBranch: null,
    });
    const a = await seedTask('/Users/dev/www/acme-ACME-2368');
    const b = await seedTask('/Users/dev/www/acme-PLATFORM-1NF');
    const c = await seedTask('/Users/dev/www/acme');

    await backfillProjectsFromTasks(resolveWorktrees);

    expect(await listProjectsRaw()).toHaveLength(1);
    for (const id of [a, b, c]) expect(await projectIdOf(id)).toBe(real.id);
  });

  it('repairs a task already linked to a bogus worktree project', async () => {
    // The state the user is actually in right now.
    const real = await createProject({
      name: 'acme', repoPath: '/Users/dev/www/acme',
      worktreeRoot: '/wt', defaultBaseBranch: null,
    });
    const bogus = await createProject({
      name: 'acme-ACME-2368', repoPath: '/Users/dev/www/acme-ACME-2368',
      worktreeRoot: '/wt', defaultBaseBranch: null,
    });
    const taskId = await seedTask('/Users/dev/www/acme-ACME-2368', bogus.id);

    const result = await backfillProjectsFromTasks(resolveWorktrees);

    expect(await projectIdOf(taskId)).toBe(real.id);
    // the bogus project is REPORTED, never deleted or merged
    expect(result.worktreeProjects.map((w) => w.project.name)).toEqual(['acme-ACME-2368']);
    expect(result.worktreeProjects[0]?.parent.name).toBe('acme');
    expect(await listProjectsRaw()).toHaveLength(2);
  });

  it('is idempotent across launches', async () => {
    await createProject({
      name: 'acme', repoPath: '/Users/dev/www/acme',
      worktreeRoot: '/wt', defaultBaseBranch: null,
    });
    await seedTask('/Users/dev/www/acme-ACME-2368');

    const first = await backfillProjectsFromTasks(resolveWorktrees);
    const second = await backfillProjectsFromTasks(resolveWorktrees);
    const third = await backfillProjectsFromTasks(resolveWorktrees);

    expect(first.relinked).toBe(1);
    expect(second.relinked).toBe(0); // nothing left to do
    expect(third.relinked).toBe(0);
    expect(await listProjectsRaw()).toHaveLength(1);
  });

  it('survives a resolver that throws, falling back to the raw path', async () => {
    const real = await createProject({
      name: 'acme', repoPath: '/Users/dev/www/acme',
      worktreeRoot: '/wt', defaultBaseBranch: null,
    });
    const taskId = await seedTask('/Users/dev/www/acme');
    const angry = async (): Promise<string> => {
      throw new Error('not a git repository');
    };
    await expect(backfillProjectsFromTasks(angry)).resolves.toBeDefined();
    // the raw path still matched a project, so the link still happened
    expect(await projectIdOf(taskId)).toBe(real.id);
  });

  it('detects a worktree project without touching it', async () => {
    await createProject({
      name: 'acme', repoPath: '/Users/dev/www/acme',
      worktreeRoot: '/wt', defaultBaseBranch: null,
    });
    await createProject({
      name: 'acme-ACME-2368', repoPath: '/Users/dev/www/acme-ACME-2368',
      worktreeRoot: '/wt', defaultBaseBranch: null,
    });
    const found = await findWorktreeProjects(resolveWorktrees);
    expect(found).toHaveLength(1);
    expect(found[0]?.project.repoPath).toBe('/Users/dev/www/acme-ACME-2368');
    expect(found[0]?.parent.repoPath).toBe('/Users/dev/www/acme');
    expect(await listProjectsRaw()).toHaveLength(2); // nothing merged or deleted
  });

  it('does not flag unrelated projects as worktrees of one another', async () => {
    await createProject({ name: 'a', repoPath: '/w/a', worktreeRoot: '/wt', defaultBaseBranch: null });
    await createProject({ name: 'b', repoPath: '/w/b', worktreeRoot: '/wt', defaultBaseBranch: null });
    expect(await findWorktreeProjects(resolveWorktrees)).toEqual([]);
  });

  async function listProjectsRaw() {
    return db.raw.prepare('SELECT id, name, repo_path FROM projects ORDER BY id').all() as {
      id: number; name: string; repo_path: string;
    }[];
  }
  async function projectIdOf(taskId: number): Promise<number | null> {
    const row = db.raw.prepare('SELECT project_id FROM tasks WHERE id = ?').get(taskId) as
      | { project_id: number | null }
      | undefined;
    return row?.project_id ?? null;
  }
});

describe('listUnclaimedRepos — the import candidates', () => {
  const resolveWorktrees = async (path: string): Promise<string> => {
    const m = /^(.*\/acme)-[A-Z0-9-]+$/.exec(path);
    return m ? (m[1] as string) : path;
  };

  it('offers a repo with captured history that no project claims', async () => {
    seedTurn(db, { sessionId: 's1', line: 0, ts: 5_000 });
    seedTurn(db, { sessionId: 's1', line: 1, ts: 6_000 });
    seedTranscriptFile(db, { path: '/p/s1.jsonl', sessionId: 's1', cwd: '/Users/dev/www/acme' });

    const [repo] = await listUnclaimedRepos(resolveWorktrees);
    expect(repo?.repoRoot).toBe('/Users/dev/www/acme');
    expect(repo?.suggestedName).toBe('acme');
    expect(repo?.sessionCount).toBe(1);
    expect(repo?.messageCount).toBe(2);
    expect(repo?.lastActivityAt).toBe(6_000);
  });

  it('collapses worktree directories onto the repository, listing both', async () => {
    seedTurn(db, { sessionId: 'a', line: 0, ts: 1_000 });
    seedTurn(db, { sessionId: 'b', line: 0, ts: 9_000 });
    seedTranscriptFile(db, { path: '/p/a.jsonl', sessionId: 'a', cwd: '/Users/dev/www/acme' });
    seedTranscriptFile(db, { path: '/p/b.jsonl', sessionId: 'b', cwd: '/Users/dev/www/acme-ACME-2368' });

    const repos = await listUnclaimedRepos(resolveWorktrees);
    expect(repos).toHaveLength(1);
    expect(repos[0]?.sessionCount).toBe(2);
    expect(repos[0]?.lastActivityAt).toBe(9_000);
    expect(repos[0]?.directories.sort()).toEqual([
      '/Users/dev/www/acme',
      '/Users/dev/www/acme-ACME-2368',
    ]);
  });

  it('does not offer a repo a project already claims', async () => {
    await createProject({
      name: 'acme', repoPath: '/Users/dev/www/acme',
      worktreeRoot: '/wt', defaultBaseBranch: null,
    });
    seedTurn(db, { sessionId: 's1', line: 0, ts: 1 });
    seedTranscriptFile(db, { path: '/p/s1.jsonl', sessionId: 's1', cwd: '/Users/dev/www/acme-ACME-2368' });
    expect(await listUnclaimedRepos(resolveWorktrees)).toEqual([]);
  });

  it('treats an ARCHIVED project as claimed — re-offering it would be nagging', async () => {
    const p = await createProject({
      name: 'gone', repoPath: '/w/gone', worktreeRoot: '/wt', defaultBaseBranch: null,
    });
    await archiveProjectRaw(p.id);
    seedTurn(db, { sessionId: 's1', line: 0, ts: 1 });
    seedTranscriptFile(db, { path: '/p/s1.jsonl', sessionId: 's1', cwd: '/w/gone' });
    expect(await listUnclaimedRepos(resolveWorktrees)).toEqual([]);
  });

  it('counts tasks with no project', async () => {
    await db.execute(
      `INSERT INTO tasks (title, project_id, repo_path, base_branch, branch, worktree_path,
                          session_id, owns_worktree, status, created_at, last_activity_at)
       VALUES ('t', NULL, '/w/solo', 'main', 'b', '/w/solo', NULL, 1, 'idle', 1, NULL)`,
    );
    const [repo] = await listUnclaimedRepos(resolveWorktrees);
    expect(repo?.repoRoot).toBe('/w/solo');
    expect(repo?.taskCount).toBe(1);
    expect(repo?.sessionCount).toBe(0);
  });

  it('orders by most recent activity', async () => {
    for (const [id, ts] of [['old', 1_000], ['new', 9_000], ['mid', 5_000]] as const) {
      seedTurn(db, { sessionId: id, line: 0, ts });
      seedTranscriptFile(db, { path: `/p/${id}.jsonl`, sessionId: id, cwd: `/w/${id}` });
    }
    expect((await listUnclaimedRepos(resolveWorktrees)).map((r) => r.repoRoot)).toEqual([
      '/w/new', '/w/mid', '/w/old',
    ]);
  });

  async function archiveProjectRaw(id: number): Promise<void> {
    db.raw.prepare('UPDATE projects SET archived_at = 1 WHERE id = ?').run(id);
  }
});


// ---------------------------------------------------------------------------

describe('deleteTask — removes the task and the conversation copy Albedo holds', () => {
  /**
   * The delete dialog tells the user the conversation is removed from Albedo
   * and Claude Code's own file is untouched. These assert that sentence.
   */
  async function seedTaskWithSession(): Promise<{ taskId: number; sessionId: string }> {
    const project = await createProject({
      name: 'p', repoPath: '/repo', worktreeRoot: '/wt', defaultBaseBranch: null,
    });
    const task = await createTask({
      title: 'add retry', projectId: project.id, repoPath: '/repo', baseBranch: 'main',
      branch: 'feat/retry', worktreePath: '/wt/retry', ownsWorktree: true, createdBranch: true, kind: 'work',
    });
    await insertMessages([
      { taskId: task.id, sessionId: 'sess-keep', seq: 0, role: 'user', toolName: null,
        targetPath: null, body: 'please add a retry to the uploader', rawJson: '{}', agentId: null, ts: 1_000 },
      { taskId: task.id, sessionId: 'sess-keep', seq: 100, role: 'assistant', toolName: null,
        targetPath: null, body: 'adding backoff now', rawJson: '{}', agentId: null, ts: 2_000 },
      { taskId: task.id, sessionId: 'sess-keep', seq: 200, role: 'tool_use', toolName: 'Edit',
        targetPath: '/wt/retry/src/uploader.ts', body: 'Edit: uploader.ts', rawJson: '{}', agentId: null, ts: 3_000 },
    ]);
    seedTranscriptFile(db, {
      path: '/p/sess-keep.jsonl', sessionId: 'sess-keep', cwd: '/wt/retry', title: 'Add a retry',
    });
    return { taskId: task.id, sessionId: 'sess-keep' };
  }

  it('removes the task row and every message of its session', async () => {
    const { taskId } = await seedTaskWithSession();
    expect(await getTask(taskId)).not.toBeNull();

    await deleteTask(taskId);

    expect(await getTask(taskId)).toBeNull();
    expect(await listTasks({ includeArchived: true })).toEqual([]);
    expect(db.raw.prepare('SELECT COUNT(*) c FROM messages').get()).toEqual({ c: 0 });
  });

  it('removes subagent rows too: they carry the parent session id and no task id', async () => {
    const { taskId, sessionId } = await seedTaskWithSession();
    await insertMessages([
      { taskId: null, sessionId, seq: 0, role: 'user', toolName: null, targetPath: null,
        body: 'subagent prompt', rawJson: '{}', agentId: 'agent-1', ts: 1_500 },
    ]);

    await deleteTask(taskId);

    expect(db.raw.prepare('SELECT COUNT(*) c FROM messages').get()).toEqual({ c: 0 });
  });

  it('empties the search index and the session browser for that session', async () => {
    const { taskId } = await seedTaskWithSession();
    expect(db.raw.prepare('SELECT COUNT(*) c FROM messages_fts').get()).not.toEqual({ c: 0 });

    await deleteTask(taskId);

    expect(db.raw.prepare('SELECT COUNT(*) c FROM messages_fts').get()).toEqual({ c: 0 });
    expect(await listPastSessions()).toHaveLength(0);
  });

  it('removes the transcript_files row, so the watcher no longer holds the session', async () => {
    const { taskId } = await seedTaskWithSession();
    await deleteTask(taskId);
    expect(db.raw.prepare('SELECT COUNT(*) c FROM transcript_files').get()).toEqual({ c: 0 });
  });

  it('touches only the deleted task', async () => {
    const { taskId } = await seedTaskWithSession();
    const other = await createTask({
      title: 'other', projectId: null, repoPath: '/repo', baseBranch: 'main',
      branch: 'b', worktreePath: '/wt/other', ownsWorktree: true, createdBranch: true, kind: 'work',
    });
    await insertMessages([
      { taskId: other.id, sessionId: 'sess-other', seq: 0, role: 'user', toolName: null,
        targetPath: null, body: 'unrelated work', rawJson: '{}', agentId: null, ts: 5_000 },
    ]);

    await deleteTask(taskId);

    expect(await getTask(other.id)).not.toBeNull();
    const kept = await getMessagesForTask(other.id);
    expect(kept).toBe(1);
  });

  it('is a harmless no-op for a task that does not exist', async () => {
    await seedTaskWithSession();
    await expect(deleteTask(9_999)).resolves.toBeUndefined();
    expect(await listTasks()).toHaveLength(1);
    expect(db.raw.prepare('SELECT COUNT(*) c FROM messages').get()).toEqual({ c: 3 });
  });

  it('fires onTasksChanged after the write', async () => {
    const { taskId } = await seedTaskWithSession();
    const cb = vi.fn();
    const off = onTasksChanged(cb);
    await deleteTask(taskId);
    expect(cb).toHaveBeenCalledTimes(1);
    off();
  });

  function getMessagesForTask(taskId: number): number {
    const row = db.raw
      .prepare('SELECT COUNT(*) c FROM messages WHERE task_id = ?')
      .get(taskId) as { c: number };
    return row.c;
  }
});

/**
 * The collision that silently discarded 89% of every subagent transcript.
 *
 * Claude Code writes a subagent's transcript under the PARENT's `sessionId`,
 * and `seq` is file-local, so the subagent's first line claims the same
 * (session_id, seq) as the parent's first line. `INSERT OR IGNORE` against the
 * old two-column unique index then did exactly what it says.
 *
 * Nothing in the app reported an error, and 787 tests were green throughout --
 * because every fixture seeded one file per session, which is the one shape
 * that cannot collide. These run on the shipped schema, with migration 5.
 */
describe('subagent rows do not collide with their parent session', () => {
  let db: TestDb;
  beforeEach(async () => {
    db = createTestDb();
    harness.db = db;
    resetDb();
  });

  const row = (seq: number, agentId: string | null, body: string) => ({
    taskId: null,
    sessionId: 'parent-session',
    seq,
    role: 'assistant' as const,
    toolName: null,
    targetPath: null,
    body,
    rawJson: JSON.stringify({ agentId }),
    agentId,
    ts: 1_000 + seq,
  });

  it('keeps a parent row and a subagent row that share (session_id, seq)', async () => {
    const written = await insertMessages([
      row(0, null, 'parent line 0'),
      row(0, 'a039663833faf1918', 'subagent line 0'),
    ]);
    expect(written).toBe(2);
    const bodies = (
      db.raw.prepare('SELECT body FROM messages ORDER BY agent_id IS NULL DESC, body').all() as {
        body: string;
      }[]
    ).map((r) => r.body);
    expect(bodies).toEqual(['parent line 0', 'subagent line 0']);
  });

  it('keeps two sibling subagents that both restart seq at 0', async () => {
    // Several subagents run under one parent session, each with its own file,
    // each starting at line 0. They collided with each other as well as with
    // the parent -- which is why the loss exceeded the parent-only count.
    await insertMessages([
      row(0, 'agent-aaa', 'from aaa'),
      row(0, 'agent-bbb', 'from bbb'),
      row(0, null, 'from parent'),
    ]);
    expect(db.raw.prepare('SELECT COUNT(*) n FROM messages').get()).toEqual({ n: 3 });
  });

  it('still de-duplicates a re-ingested byte range, agent or not', async () => {
    // The whole point of INSERT OR IGNORE: the watcher re-reads a tail on
    // restart. COALESCE in the index is what keeps this true for NULL agent_id
    // -- SQLite treats NULLs as distinct, so a plain three-column unique index
    // would have let every main-session row duplicate on re-ingest.
    await insertMessages([row(5, null, 'parent'), row(5, 'agent-aaa', 'sub')]);
    const again = await insertMessages([row(5, null, 'parent'), row(5, 'agent-aaa', 'sub')]);
    expect(again).toBe(0);
    expect(db.raw.prepare('SELECT COUNT(*) n FROM messages').get()).toEqual({ n: 2 });
  });

  it('rewinds every subagents/ transcript so the lost rows are re-read', async () => {
    // bytes_ingested is what stops a completed file being read again, so the
    // migration has to rewind them or the recovered rows never arrive.
    const rewound = db.raw
      .prepare("SELECT bytes_ingested, last_seq FROM transcript_files WHERE path LIKE '%/subagents/%'")
      .all() as { bytes_ingested: number }[];
    expect(rewound.every((r) => r.bytes_ingested === 0)).toBe(true);
  });
});

describe('getMessages parentOnly: a subagent mid-tool-call is not the parent waiting', () => {
  let db: TestDb;
  beforeEach(async () => {
    db = createTestDb();
    harness.db = db;
    resetDb();
  });

  const line = (seq: number, agentId: string | null, role: 'assistant' | 'tool_use', ts: number, id?: string) => ({
    taskId: null,
    sessionId: 'sess',
    seq,
    role,
    toolName: role === 'tool_use' ? 'Bash' : null,
    targetPath: null,
    body: 'x',
    rawJson: JSON.stringify(
      role === 'tool_use'
        ? { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id }] } }
        : { type: 'assistant', message: { role: 'assistant', stop_reason: 'end_turn', content: [{ type: 'text', text: 'done' }] } },
    ),
    agentId,
    ts,
  });

  it('reads blocked from the whole session, idle from the parent alone', async () => {
    await insertMessages([
      line(0, null, 'assistant', 1_000), // the parent's turn ended
      line(0, 'agent-1', 'tool_use', 2_000, 'toolu_running'), // a subagent's test run, still going
    ]);

    const all = await getMessages({ sessionId: 'sess', limit: 100 });
    expect(deriveStatus(all, 3_000)).toBe('blocked'); // the bug

    const parent = await getMessages({ sessionId: 'sess', limit: 100, parentOnly: true });
    expect(parent).toHaveLength(1);
    expect(deriveStatus(parent, 3_000)).toBe('idle');
  });

  it('returns agentId on rows, so callers can tell them apart', async () => {
    await insertMessages([line(0, null, 'assistant', 1_000), line(0, 'agent-1', 'tool_use', 2_000, 't')]);
    const all = await getMessages({ sessionId: 'sess', limit: 100 });
    expect(all.map((m) => m.agentId)).toEqual(expect.arrayContaining([null, 'agent-1']));
    expect(all).toHaveLength(2);
  });
});

describe('getMessages agentId: one subagent’s own rows, for the inspector', () => {
  let db: TestDb;
  beforeEach(async () => {
    db = createTestDb();
    harness.db = db;
    resetDb();
  });

  // Subagent rows carry the PARENT's session id and a file-local seq, so two
  // agents (and the parent) share seq values. Only agent_id tells them apart.
  const row = (seq: number, agentId: string | null, body: string, ts: number, sessionId = 'sess') => ({
    taskId: null,
    sessionId,
    seq,
    role: 'assistant' as const,
    toolName: null,
    targetPath: null,
    body,
    rawJson: JSON.stringify({ agentId, n: body }),
    agentId,
    ts,
  });

  beforeEach(async () => {
    await insertMessages([
      row(0, null, 'parent 0', 1_000),
      row(100, null, 'parent 1', 4_000),
      row(0, 'agent-a', 'a 0', 2_000),
      row(100, 'agent-a', 'a 1', 3_000),
      row(200, 'agent-a', 'a 2', 5_000),
      row(0, 'agent-b', 'b 0', 2_500),
      row(0, 'agent-a', 'other session', 2_000, 'sess-2'),
    ]);
  });

  it('returns only that agent’s rows in that session, in seq order', async () => {
    const rows = await getMessages({ sessionId: 'sess', agentId: 'agent-a', limit: 100 });
    expect(rows.map((m) => m.body)).toEqual(['a 0', 'a 1', 'a 2']);
    expect(rows.every((m) => m.agentId === 'agent-a')).toBe(true);
  });

  it('pages forward with afterSeq without picking up the parent or a sibling', async () => {
    const rows = await getMessages({ sessionId: 'sess', agentId: 'agent-a', afterSeq: 0, limit: 100 });
    expect(rows.map((m) => m.body)).toEqual(['a 1', 'a 2']);
  });

  it('keeps the newest rows when the window is smaller than the run', async () => {
    const rows = await getMessages({ sessionId: 'sess', agentId: 'agent-a', limit: 2 });
    expect(rows.map((m) => m.body)).toEqual(['a 1', 'a 2']);
  });

  it('wins over parentOnly rather than returning nothing', async () => {
    const rows = await getMessages({ sessionId: 'sess', agentId: 'agent-b', parentOnly: true, limit: 100 });
    expect(rows.map((m) => m.body)).toEqual(['b 0']);
  });
});

// ---------------------------------------------------------------------------

describe('archiving purges the conversation copy, keeping the task row', () => {
  async function seedArchivable(path = '/wt/retry'): Promise<number> {
    const project = await createProject({
      name: 'p', repoPath: '/repo', worktreeRoot: '/wt', defaultBaseBranch: null,
    });
    const task = await createTask({
      title: 'add retry', projectId: project.id, repoPath: '/repo', baseBranch: 'main',
      branch: 'feat/retry', worktreePath: path, ownsWorktree: true, createdBranch: true, kind: 'work',
    });
    await insertMessages([
      { taskId: task.id, sessionId: 'sess-a', seq: 0, role: 'user', toolName: null,
        targetPath: null, body: 'please add a retry', rawJson: '{}', agentId: null, ts: 1_000 },
      // A subagent row carries the parent's session and is not always tagged.
      { taskId: null, sessionId: 'sess-a', seq: 100, role: 'assistant', toolName: null,
        targetPath: null, body: 'sub', rawJson: '{}', agentId: 'ag1', ts: 2_000 },
      { taskId: null, sessionId: 'other', seq: 0, role: 'user', toolName: null,
        targetPath: null, body: 'unrelated', rawJson: '{}', agentId: null, ts: 3_000 },
    ]);
    seedTranscriptFile(db, { path: '/p/sess-a.jsonl', sessionId: 'sess-a', cwd: path, title: 't' });
    seedTranscriptFile(db, { path: '/p/other.jsonl', sessionId: 'other', cwd: '/elsewhere', title: 'o' });
    return task.id;
  }

  it('drops every message of its session and the transcript record, nothing else', async () => {
    const id = await seedArchivable();
    await archiveTask(id);

    expect((await getTask(id))?.status).toBe('archived');
    expect(await getMessages({ sessionId: 'sess-a', limit: 100 })).toEqual([]);
    expect((await getMessages({ sessionId: 'other', limit: 100 })).length).toBe(1);
    expect((await listTranscriptFiles()).map((f) => f.sessionId)).toEqual(['other']);
  });

  it('stops offering the archived worktree for adoption, so it is not re-captured', async () => {
    const id = await seedArchivable();
    expect(await findTaskByWorktreePath('/wt/retry', { liveOnly: true })).not.toBeNull();
    await archiveTask(id);
    expect(await findTaskByWorktreePath('/wt/retry', { liveOnly: true })).toBeNull();
    expect(await findTaskByWorktreePath('/wt/retry')).not.toBeNull();
  });

  it('compactHistory purges tasks archived before archiving purged', async () => {
    const id = await seedArchivable();
    db.raw.prepare(`UPDATE tasks SET status = 'archived' WHERE id = ?`).run(id);
    expect((await getMessages({ sessionId: 'sess-a', limit: 100 })).length).toBe(2);

    await compactHistory();

    expect(await getMessages({ sessionId: 'sess-a', limit: 100 })).toEqual([]);
    expect((await getMessages({ sessionId: 'other', limit: 100 })).length).toBe(1);
  });
});

describe('touchTaskActivity — notifies only when the row moved', () => {
  it('reports and emits a change, then stays quiet for a replay of the same or older activity', async () => {
    const task = await createTask({
      title: 't', projectId: null, repoPath: '/repo', baseBranch: 'main',
      branch: 'b', worktreePath: '/wt/t', ownsWorktree: true, createdBranch: true, kind: 'work',
    });
    const cb = vi.fn();
    const off = onTasksChanged(cb);
    try {
      expect(await touchTaskActivity(task.id, 5_000)).toBe(true);
      expect(cb).toHaveBeenCalledTimes(1);
      expect(await touchTaskActivity(task.id, 5_000)).toBe(false);
      expect(await touchTaskActivity(task.id, 4_000)).toBe(false);
      expect(cb).toHaveBeenCalledTimes(1);
      expect(await touchTaskActivity(task.id, 6_000)).toBe(true);
      expect(cb).toHaveBeenCalledTimes(2);
      const row = await getTask(task.id);
      expect(row?.lastActivityAt).toBe(6_000);
      // Activity never moves the task to another session (the restart bug).
      expect(row?.sessionId).toBeNull();
    } finally {
      off();
    }
  });
});

describe('renameTask (#152) — the title, and nothing else', () => {
  it('writes the title, keeps branch, folder and session, and notifies', async () => {
    const task = await createTask({
      title: 'Old name', projectId: null, repoPath: '/repo', baseBranch: 'main',
      branch: 'feat/old-name', worktreePath: '/wt/old-name', ownsWorktree: true, createdBranch: true, kind: 'work',
    });
    await updateTask(task.id, { sessionId: 's-1' });
    const other = await createTask({
      title: 'Other', projectId: null, repoPath: '/repo', baseBranch: 'main',
      branch: 'b2', worktreePath: '/wt/b2', ownsWorktree: true, createdBranch: true, kind: 'work',
    });
    const cb = vi.fn();
    const off = onTasksChanged(cb);
    try {
      await renameTask(task.id, 'New name — it’s “quoted”');
      expect(cb).toHaveBeenCalledTimes(1);
    } finally {
      off();
    }
    const row = await getTask(task.id);
    expect(row?.title).toBe('New name — it’s “quoted”');
    expect(row?.branch).toBe('feat/old-name');
    expect(row?.worktreePath).toBe('/wt/old-name');
    expect(row?.sessionId).toBe('s-1');
    expect((await getTask(other.id))?.title).toBe('Other');
  });
});

// ---------------------------------------------------------------------------

describe('created_branch (v6)', () => {
  const base = {
    title: 't', projectId: null, repoPath: '/repo', baseBranch: 'main', branch: 'fix',
    worktreePath: '/wt/fix', ownsWorktree: true, kind: 'work' as const,
  };

  it('round-trips what createTask was told, in both directions', async () => {
    const cut = await createTask({ ...base, createdBranch: true });
    const kept = await createTask({ ...base, worktreePath: '/wt/kept', createdBranch: false });
    expect((await getTask(cut.id))?.createdBranch).toBe(true);
    expect((await getTask(kept.id))?.createdBranch).toBe(false);
  });

  it('reads a row from before v6 as unknown, not as "created"', async () => {
    db.raw
      .prepare(
        `INSERT INTO tasks (title, repo_path, base_branch, branch, worktree_path, owns_worktree, status, created_at)
         VALUES ('old', '/repo', 'main', 'fix', '/wt/old', 1, 'idle', 0)`,
      )
      .run();
    const [old] = (await listTasks()).filter((t) => t.title === 'old');
    expect(old?.createdBranch).toBeNull();
  });
});

describe('tasks.kind (v8)', () => {
  const work = {
    title: 'fix', projectId: null, repoPath: '/repo', baseBranch: 'main', branch: 'fix',
    worktreePath: '/wt/fix', ownsWorktree: true, createdBranch: true, kind: 'work' as const,
  };
  // What New Task stores for a chat: the main checkout, no branch, not owned.
  const chat = {
    title: 'How does the retry work?', projectId: null, repoPath: '/repo', baseBranch: '', branch: '',
    worktreePath: '/repo', ownsWorktree: false, createdBranch: false, kind: 'chat' as const,
  };

  it('round-trips both kinds, with a chat keeping its empty branch and base', async () => {
    const w = await createTask(work);
    const c = await createTask(chat);
    expect(w.kind).toBe('work');
    expect(c.kind).toBe('chat');
    expect(await getTask(w.id)).toMatchObject({ kind: 'work', branch: 'fix', baseBranch: 'main' });
    expect(await getTask(c.id)).toMatchObject({ kind: 'chat', branch: '', baseBranch: '', ownsWorktree: false });
    const listed = await listTasks();
    expect(listed.find((t) => t.id === c.id)?.kind).toBe('chat');
  });

  it('writes the kind explicitly rather than leaning on the default', async () => {
    const c = await createTask(chat);
    const row = db.raw.prepare('SELECT kind FROM tasks WHERE id = ?').get(c.id) as { kind: string };
    expect(row.kind).toBe('chat');
    const insert = db.log.find((l) => l.sql.includes('INSERT INTO tasks'));
    expect(insert?.sql).toContain('kind');
  });

  it('reads a row from before v8 as work', async () => {
    db.raw
      .prepare(
        `INSERT INTO tasks (title, repo_path, base_branch, branch, worktree_path, owns_worktree, status, created_at)
         VALUES ('old', '/repo', 'main', 'fix', '/wt/old', 1, 'idle', 0)`,
      )
      .run();
    const [old] = (await listTasks()).filter((t) => t.title === 'old');
    expect(old?.kind).toBe('work');
  });

  it('reads an unknown value as work, the kind every task was before v8', async () => {
    db.raw
      .prepare(
        `INSERT INTO tasks (title, repo_path, base_branch, branch, worktree_path, owns_worktree, kind, status, created_at)
         VALUES ('odd', '/repo', 'main', 'fix', '/wt/odd', 1, 'something', 'idle', 0)`,
      )
      .run();
    const [odd] = (await listTasks()).filter((t) => t.title === 'odd');
    expect(odd?.kind).toBe('work');
  });

  it('updates the kind through updateTask', async () => {
    const w = await createTask(work);
    await updateTask(w.id, { kind: 'chat' });
    expect((await getTask(w.id))?.kind).toBe('chat');
  });
});

describe('tasks.seen_at (v9)', () => {
  const work = {
    title: 'fix', projectId: null, repoPath: '/repo', baseBranch: 'main', branch: 'fix',
    worktreePath: '/wt/fix', ownsWorktree: true, createdBranch: true, kind: 'work' as const,
  };

  it('starts null on a new task: never opened', async () => {
    const t = await createTask(work);
    expect(t.seenAt).toBeNull();
    expect((await getTask(t.id))?.seenAt).toBeNull();
  });

  it('round-trips through updateTask', async () => {
    const t = await createTask(work);
    await updateTask(t.id, { seenAt: 1_761_000_000_123 });
    expect((await getTask(t.id))?.seenAt).toBe(1_761_000_000_123);
    expect((await listTasks()).find((x) => x.id === t.id)?.seenAt).toBe(1_761_000_000_123);
  });

  it('backfills every existing row to the moment it applies, in epoch ms', () => {
    const raw = new BetterSqlite3(':memory:');
    raw.exec(schemaSql);
    const all = migrationsInOrder();
    const v9 = all.findIndex((m) => m.name.endsWith('0009_seen_at.sql'));
    expect(v9).toBeGreaterThan(-1);
    for (const m of all.slice(0, v9)) raw.exec(m.sql);
    raw
      .prepare(
        `INSERT INTO tasks (title, repo_path, base_branch, branch, worktree_path, owns_worktree, status, created_at)
         VALUES ('old', '/repo', 'main', 'fix', '/wt/old', 1, 'idle', 0)`,
      )
      .run();
    const before = Date.now();
    raw.exec((all[v9] as { sql: string }).sql);
    const row = raw.prepare(`SELECT seen_at FROM tasks WHERE title = 'old'`).get() as { seen_at: number };
    // Whole seconds: strftime('%s') has no milliseconds.
    expect(row.seen_at).toBeGreaterThanOrEqual(Math.floor(before / 1000) * 1000);
    expect(row.seen_at).toBeLessThanOrEqual(Date.now());
    raw.close();
  });
});

describe('projects.ci_details (v12, #280)', () => {
  const NEW = { name: 'recipe-app', repoPath: '/repo/recipe-app', worktreeRoot: '/wt/recipe-app', defaultBaseBranch: null };

  it('leaves every existing project on name and link only', () => {
    const raw = new BetterSqlite3(':memory:');
    raw.exec(schemaSql);
    const all = migrationsInOrder();
    const v12 = all.findIndex((m) => m.name.endsWith('0012_ci_details.sql'));
    expect(v12).toBeGreaterThan(-1);
    for (const m of all.slice(0, v12)) raw.exec(m.sql);
    raw
      .prepare(`INSERT INTO projects (name, repo_path, worktree_root, created_at) VALUES ('old', '/repo/old', '/wt/old', 0)`)
      .run();
    raw.exec((all[v12] as { sql: string }).sql);
    const row = raw.prepare(`SELECT ci_details, ci_details_command FROM projects WHERE name = 'old'`).get();
    expect(row).toEqual({ ci_details: null, ci_details_command: null });
    raw.close();
  });

  it('defaults a new project to name and link only, stored as NULL', async () => {
    const p = await createProject(NEW);
    expect(p.ciDetails).toBe('link');
    expect(p.ciDetailsCommand).toBeNull();
    expect(await getProject(p.id)).toEqual(p);
    expect(db.raw.prepare('SELECT ci_details FROM projects WHERE id = ?').get(p.id)).toEqual({ ci_details: null });
  });

  it('round-trips each mode and the command, trimmed, and keeps the command across a mode change', async () => {
    const p = await createProject({ ...NEW, ciDetails: 'command', ciDetailsCommand: '  ./scripts/ci-details.sh \n' });
    expect((await getProject(p.id))?.ciDetails).toBe('command');
    expect((await getProject(p.id))?.ciDetailsCommand).toBe('./scripts/ci-details.sh');
    await updateProject(p.id, { ciDetails: 'actions' });
    expect(await getProject(p.id)).toMatchObject({ ciDetails: 'actions', ciDetailsCommand: './scripts/ci-details.sh' });
    await updateProject(p.id, { ciDetails: 'link', ciDetailsCommand: '   ' });
    expect(await getProject(p.id)).toMatchObject({ ciDetails: 'link', ciDetailsCommand: null });
    expect(db.raw.prepare('SELECT ci_details, ci_details_command FROM projects WHERE id = ?').get(p.id)).toEqual({
      ci_details: null,
      ci_details_command: null,
    });
  });

  it('reads a value it does not know as name and link only', async () => {
    const p = await createProject(NEW);
    db.raw.prepare(`UPDATE projects SET ci_details = 'webhook' WHERE id = ?`).run(p.id);
    expect((await getProject(p.id))?.ciDetails).toBe('link');
  });
});

describe('projects.guide_set_aside / guide_careful (v14, #295)', () => {
  const NEW = { name: 'recipe-app', repoPath: '/repo/recipe-app', worktreeRoot: '/wt/recipe-app', defaultBaseBranch: null };

  it('leaves every existing project on Albedo’s starting set (NULL)', () => {
    const raw = new BetterSqlite3(':memory:');
    raw.exec(schemaSql);
    const all = migrationsInOrder();
    const v14 = all.findIndex((m) => m.name.endsWith('0014_guide_focus.sql'));
    expect(v14).toBeGreaterThan(-1);
    for (const m of all.slice(0, v14)) raw.exec(m.sql);
    raw
      .prepare(`INSERT INTO projects (name, repo_path, worktree_root, created_at) VALUES ('old', '/repo/old', '/wt/old', 0)`)
      .run();
    raw.exec((all[v14] as { sql: string }).sql);
    expect(raw.prepare(`SELECT guide_set_aside, guide_careful FROM projects WHERE name = 'old'`).get()).toEqual({
      guide_set_aside: null,
      guide_careful: null,
    });
    raw.close();
  });

  it('a new project has none of its own: null, which reads as Albedo’s set', async () => {
    const p = await createProject(NEW);
    expect(p).toMatchObject({ guideSetAside: null, guideCareful: null });
    expect(await getProject(p.id)).toEqual(p);
    expect(projectFocus(p)).toEqual({ setAside: [...DEFAULT_SET_ASIDE], careful: [...DEFAULT_CAREFUL] });
  });

  it('round-trips its own lists as JSON, cleaned; [] is none; the starting set is stored as NULL', async () => {
    const p = await createProject({ ...NEW, guideSetAside: [' *.css ', '', '*.css', '**/*.test.*'] });
    expect((await getProject(p.id))?.guideSetAside).toEqual(['*.css', '**/*.test.*']);
    expect(db.raw.prepare('SELECT guide_set_aside FROM projects WHERE id = ?').get(p.id)).toEqual({
      guide_set_aside: '["*.css","**/*.test.*"]',
    });
    await updateProject(p.id, { guideCareful: [] });
    expect(await getProject(p.id)).toMatchObject({ guideSetAside: ['*.css', '**/*.test.*'], guideCareful: [] });
    await updateProject(p.id, { guideSetAside: [...DEFAULT_SET_ASIDE], guideCareful: null });
    expect(db.raw.prepare('SELECT guide_set_aside, guide_careful FROM projects WHERE id = ?').get(p.id)).toEqual({
      guide_set_aside: null,
      guide_careful: null,
    });
  });

  it('reads a column that is not a list of strings as the starting set', async () => {
    const p = await createProject(NEW);
    db.raw.prepare(`UPDATE projects SET guide_careful = '{"x":1}' WHERE id = ?`).run(p.id);
    expect((await getProject(p.id))?.guideCareful).toBeNull();
  });
});

describe('tasks.summary (v11, #262)', () => {
  const work = {
    title: 'ABC-1234', projectId: null, repoPath: '/repo', baseBranch: 'main', branch: 'abc-1234',
    worktreePath: '/wt/abc-1234', ownsWorktree: true, createdBranch: true, kind: 'work' as const,
  };

  it('starts null on a new task', async () => {
    const t = await createTask(work);
    expect(t.summary).toBeNull();
    expect((await getTask(t.id))?.summary).toBeNull();
  });

  it('is written, replaced (last write wins) and cleared by setTaskSummary, and nothing else changes', async () => {
    const t = await createTask(work);
    const other = await createTask({ ...work, title: 'ABC-1235', branch: 'abc-1235', worktreePath: '/wt/abc-1235' });
    expect(await setTaskSummary(t.id, 'Import pictures from a URL')).toBe(true);
    expect((await getTask(t.id))?.summary).toBe('Import pictures from a URL');
    expect((await listTasks()).find((x) => x.id === t.id)?.summary).toBe('Import pictures from a URL');
    await setTaskSummary(t.id, 'Import pictures from a URL or a file');
    expect((await getTask(t.id))?.summary).toBe('Import pictures from a URL or a file');
    expect((await getTask(t.id))?.title).toBe('ABC-1234');
    expect((await getTask(other.id))?.summary).toBeNull();
    await setTaskSummary(t.id, null);
    expect((await getTask(t.id))?.summary).toBeNull();
  });

  it('says false for a task that is not there', async () => {
    expect(await setTaskSummary(9_999, 'Nobody')).toBe(false);
  });

  it('leaves every existing row without one', () => {
    const raw = new BetterSqlite3(':memory:');
    raw.exec(schemaSql);
    const all = migrationsInOrder();
    const v11 = all.findIndex((m) => m.name.endsWith('0011_task_summary.sql'));
    expect(v11).toBeGreaterThan(-1);
    for (const m of all.slice(0, v11)) raw.exec(m.sql);
    raw
      .prepare(
        `INSERT INTO tasks (title, repo_path, base_branch, branch, worktree_path, owns_worktree, status, created_at)
         VALUES ('old', '/repo', 'main', 'fix', '/wt/old', 1, 'idle', 0)`,
      )
      .run();
    raw.exec((all[v11] as { sql: string }).sql);
    const row = raw.prepare(`SELECT summary FROM tasks WHERE title = 'old'`).get() as { summary: string | null };
    expect(row.summary).toBeNull();
    raw.close();
  });
});

describe('tasks.api_error (v16, #338)', () => {
  const work = {
    title: 'Ticket triage', projectId: null, repoPath: '/repo', baseBranch: 'main', branch: 'triage',
    worktreePath: '/wt/triage', ownsWorktree: true, createdBranch: true, kind: 'work' as const,
  };
  const STOPPED = 'API Error: The response stopped arriving. The response above may be incomplete.';

  it('starts null on a new task', async () => {
    const t = await createTask(work);
    expect(t).toMatchObject({ apiError: null, apiErrorText: null });
    expect(await getTask(t.id)).toMatchObject({ apiError: null, apiErrorText: null });
  });

  it('is written and cleared by updateTask, and read back by every reader', async () => {
    const t = await createTask(work);
    await updateTask(t.id, { apiError: 'stopped', apiErrorText: STOPPED });
    expect(await getTask(t.id)).toMatchObject({ apiError: 'stopped', apiErrorText: STOPPED });
    expect((await listTasks()).find((x) => x.id === t.id)).toMatchObject({ apiError: 'stopped', apiErrorText: STOPPED });
    await updateTask(t.id, { apiError: null, apiErrorText: null });
    expect(await getTask(t.id)).toMatchObject({ apiError: null, apiErrorText: null });
  });

  it('reads a kind this build does not know as "other", and never a text without a kind', async () => {
    const t = await createTask(work);
    db.raw.prepare(`UPDATE tasks SET api_error = 'brand_new', api_error_text = 'API Error: new' WHERE id = ?`).run(t.id);
    expect(await getTask(t.id)).toMatchObject({ apiError: 'other', apiErrorText: 'API Error: new' });
    db.raw.prepare(`UPDATE tasks SET api_error = NULL WHERE id = ?`).run(t.id);
    expect(await getTask(t.id)).toMatchObject({ apiError: null, apiErrorText: null });
  });

  it('is cleared by archiving', async () => {
    const t = await createTask(work);
    await updateTask(t.id, { apiError: 'overloaded', apiErrorText: 'API Error: Overloaded' });
    await archiveTask(t.id);
    expect(await getTask(t.id)).toMatchObject({ status: 'archived', apiError: null, apiErrorText: null });
  });

  it('leaves every existing row without one', () => {
    const raw = new BetterSqlite3(':memory:');
    raw.exec(schemaSql);
    const all = migrationsInOrder();
    const v16 = all.findIndex((m) => m.name.endsWith('0016_api_error.sql'));
    expect(v16).toBeGreaterThan(-1);
    for (const m of all.slice(0, v16)) raw.exec(m.sql);
    raw
      .prepare(
        `INSERT INTO tasks (title, repo_path, base_branch, branch, worktree_path, owns_worktree, status, created_at)
         VALUES ('old', '/repo', 'main', 'fix', '/wt/old', 1, 'idle', 0)`,
      )
      .run();
    raw.exec((all[v16] as { sql: string }).sql);
    const row = raw.prepare(`SELECT api_error, api_error_text FROM tasks WHERE title = 'old'`).get();
    expect(row).toEqual({ api_error: null, api_error_text: null });
    raw.close();
  });
});

describe('tasks.spun_from_task_id (v17, #332)', () => {
  const work = {
    title: 'Refund not applied', projectId: null, repoPath: '/repo', baseBranch: 'main', branch: 'refund',
    worktreePath: '/wt/refund', ownsWorktree: true, createdBranch: true, kind: 'work' as const,
  };

  it('is null on a task created without it', async () => {
    const t = await createTask(work);
    expect(t.spunFromTaskId).toBeNull();
    expect((await getTask(t.id))?.spunFromTaskId).toBeNull();
  });

  it('is written at creation and read back by every reader, the source archived or not', async () => {
    const source = await createTask({ ...work, title: 'Ticket triage', branch: 'triage', worktreePath: '/wt/triage' });
    const t = await createTask({ ...work, spunFromTaskId: source.id });
    expect(t.spunFromTaskId).toBe(source.id);
    expect((await getTask(t.id))?.spunFromTaskId).toBe(source.id);
    await archiveTask(source.id);
    expect((await listTasks()).find((x) => x.id === t.id)?.spunFromTaskId).toBe(source.id);
  });

  it('leaves every existing row not spun out', () => {
    const raw = new BetterSqlite3(':memory:');
    raw.exec(schemaSql);
    const all = migrationsInOrder();
    const v17 = all.findIndex((m) => m.name.endsWith('0017_spun_from.sql'));
    expect(v17).toBeGreaterThan(-1);
    for (const m of all.slice(0, v17)) raw.exec(m.sql);
    raw
      .prepare(
        `INSERT INTO tasks (title, repo_path, base_branch, branch, worktree_path, owns_worktree, status, created_at)
         VALUES ('old', '/repo', 'main', 'fix', '/wt/old', 1, 'idle', 0)`,
      )
      .run();
    raw.exec((all[v17] as { sql: string }).sql);
    const row = raw.prepare(`SELECT spun_from_task_id FROM tasks WHERE title = 'old'`).get();
    expect(row).toEqual({ spun_from_task_id: null });
    raw.close();
  });
});

describe('tasks.pinned_position (v21, #469)', () => {
  const work = {
    title: 'Retry queue', projectId: null, repoPath: '/repo', baseBranch: 'main', branch: 'retry',
    worktreePath: '/wt/retry', ownsWorktree: true, createdBranch: true, kind: 'work' as const,
  };

  it('is null on a new task, and a pin, a move and an unpin are written and read back by every reader', async () => {
    const t = await createTask(work);
    expect(t.pinnedPosition).toBeNull();
    expect((await getTask(t.id))?.pinnedPosition).toBeNull();
    await updateTask(t.id, { pinnedPosition: 3 });
    expect((await getTask(t.id))?.pinnedPosition).toBe(3);
    // A fraction survives the round trip: a move writes the midpoint.
    await updateTask(t.id, { pinnedPosition: 1.5 });
    expect((await listTasks()).find((x) => x.id === t.id)?.pinnedPosition).toBe(1.5);
    await updateTask(t.id, { pinnedPosition: null });
    expect((await getTask(t.id))?.pinnedPosition).toBeNull();
  });

  it('is cleared by Archive', async () => {
    const t = await createTask(work);
    await updateTask(t.id, { pinnedPosition: 2 });
    await archiveTask(t.id);
    expect((await getTask(t.id))?.pinnedPosition).toBeNull();
  });

  it('leaves every existing row not pinned', () => {
    const raw = new BetterSqlite3(':memory:');
    raw.exec(schemaSql);
    const all = migrationsInOrder();
    const v21 = all.findIndex((m) => m.name.endsWith('0021_pinned.sql'));
    expect(v21).toBeGreaterThan(-1);
    for (const m of all.slice(0, v21)) raw.exec(m.sql);
    raw
      .prepare(
        `INSERT INTO tasks (title, repo_path, base_branch, branch, worktree_path, owns_worktree, status, created_at)
         VALUES ('old', '/repo', 'main', 'fix', '/wt/old', 1, 'idle', 0)`,
      )
      .run();
    raw.exec((all[v21] as { sql: string }).sql);
    const row = raw.prepare(`SELECT pinned_position FROM tasks WHERE title = 'old'`).get();
    expect(row).toEqual({ pinned_position: null });
    const col = (raw.prepare('PRAGMA table_info(tasks)').all() as { name: string; type: string }[]).find(
      (c) => c.name === 'pinned_position',
    );
    expect(col?.type).toBe('REAL');
    raw.close();
  });
});

// ---------------------------------------------------------------------------

describe('which task a transcript belongs to — session first, never a shared folder', () => {
  const base = { projectId: null, repoPath: '/repo', baseBranch: 'main', createdBranch: false, kind: 'work' as const };

  it('finds a task by its session id, and not once it is archived when asked for live ones', async () => {
    const t = await createTask({ ...base, title: 'a', branch: 'a', worktreePath: '/wt/a', ownsWorktree: true });
    await updateTask(t.id, { sessionId: 'sess-a' });
    expect((await findTaskBySessionId('sess-a'))?.id).toBe(t.id);
    expect(await findTaskBySessionId('sess-other')).toBeNull();
    expect(await findTaskBySessionId('')).toBeNull();
    await archiveTask(t.id);
    expect(await findTaskBySessionId('sess-a', { liveOnly: true })).toBeNull();
  });

  it('matches a folder only for a worktree Albedo cut, when ownedOnly', async () => {
    // A task resumed in the main checkout: the folder is everyone's.
    const shared = await createTask({ ...base, title: 'main', branch: 'polishing', worktreePath: '/repo', ownsWorktree: false });
    const owned = await createTask({ ...base, title: 'wt', branch: 'x', worktreePath: '/wt/x', ownsWorktree: true });
    expect((await findTaskByWorktreePath('/repo'))?.id).toBe(shared.id);
    expect(await findTaskByWorktreePath('/repo', { ownedOnly: true })).toBeNull();
    expect((await findTaskByWorktreePath('/wt/x', { ownedOnly: true }))?.id).toBe(owned.id);
  });

  it('knows whether a transcript is held for a session', async () => {
    seedTranscriptFile(db, { path: '/p/held.jsonl', sessionId: 'held', cwd: '/repo', title: null });
    expect(await hasTranscriptForSession('held')).toBe(true);
    expect(await hasTranscriptForSession('never-written')).toBe(false);
  });

  it('the restart bug: replaying other sessions in the shared folder leaves the task on its own', async () => {
    const t = await createTask({ ...base, title: 'main', branch: 'polishing', worktreePath: '/repo', ownsWorktree: false });
    await updateTask(t.id, { sessionId: 'mine' });
    // Startup re-reads older and newer files from the same folder.
    await touchTaskActivity(t.id, 9_000);
    await touchTaskActivity(t.id, 1_000);
    const row = await getTask(t.id);
    expect(row?.sessionId).toBe('mine');
    expect(row?.lastActivityAt).toBe(9_000);
    // And nothing finds this task for a stranger's session in its folder.
    expect(await findTaskBySessionId('stranger')).toBeNull();
    expect(await findTaskByWorktreePath('/repo', { ownedOnly: true })).toBeNull();
  });
});

describe('repairSelfBasedTasks — a base equal to the branch measures nothing', () => {
  const base = { projectId: null, ownsWorktree: false, createdBranch: false, kind: 'work' as const };

  it('gives a self-based task the repo default, and leaves real bases and default-branch tasks alone', async () => {
    const broken = await createTask({ ...base, title: 'p', repoPath: '/repo', baseBranch: 'polishing', branch: 'polishing', worktreePath: '/repo' });
    const fine = await createTask({ ...base, title: 'f', repoPath: '/repo', baseBranch: 'main', branch: 'feat', worktreePath: '/wt/f' });
    const onMain = await createTask({ ...base, title: 'm', repoPath: '/repo', baseBranch: 'main', branch: 'main', worktreePath: '/repo' });

    expect(await repairSelfBasedTasks(async () => 'main')).toBe(1);
    expect((await getTask(broken.id))?.baseBranch).toBe('main');
    expect((await getTask(fine.id))?.baseBranch).toBe('main');
    expect((await getTask(onMain.id))?.baseBranch).toBe('main');
  });

  it('changes nothing when the default cannot be found', async () => {
    const t = await createTask({ ...base, title: 'p', repoPath: '/gone', baseBranch: 'x', branch: 'x', worktreePath: '/gone' });
    expect(await repairSelfBasedTasks(async () => { throw new Error('no repo'); })).toBe(0);
    expect((await getTask(t.id))?.baseBranch).toBe('x');
  });
});
