/**
 * `remoteControlLineSince` on a real SQLite: on means an "is active" row in
 * the session written at or after the pty was spawned (#114).
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { createTestDb, type TestDb, seedTaskRows } from './testkit';

const harness = vi.hoisted(() => ({ db: null as unknown }));

vi.mock('@tauri-apps/plugin-sql', () => ({
  default: { load: async () => harness.db },
}));

import { insertMessages, remoteControlLineSince, resetDb } from './index';
import { parseLine } from '../capture/adapter';

const URL = 'https://claude.ai/code/session_example';
/** The link alone, as the on/off cases ask it. */
const urlSince = async (sessionId: string, sinceTs: number) => (await remoteControlLineSince(sessionId, sinceTs))?.url ?? null;
const SPAWNED = Date.parse('2026-10-28T10:00:00.000Z');

let db: TestDb;

beforeEach(() => {
  resetDb();
  db = createTestDb();
  seedTaskRows(db, 1); // foreign keys are on: the rows below reference these tasks
  harness.db = db;
});

function at(ms: number): string {
  return new Date(ms).toISOString();
}

async function seed(lines: Record<string, unknown>[], sessionId = 's1', agentId: string | null = null): Promise<void> {
  await insertMessages(
    lines.flatMap((line, i) =>
      parseLine(JSON.stringify({ sessionId, ...line }), i).map((m) => ({ ...m, agentId, taskId: 1 })),
    ),
  );
}

function active(ms: number, url = URL): Record<string, unknown> {
  return {
    type: 'system',
    subtype: 'bridge_status',
    content: `/remote-control is active · Continue here, on your phone, or at ${url}`,
    url,
    timestamp: at(ms),
    uuid: `u${ms}`,
  };
}

describe('remoteControlLineSince: on or off', () => {
  it('is on for a row written after the pty was spawned', async () => {
    await seed([{ type: 'user', message: { role: 'user', content: 'hi' }, timestamp: at(SPAWNED + 500), uuid: 'a' }, active(SPAWNED + 1_000)]);
    expect(await urlSince('s1', SPAWNED)).toBe(URL);
  });

  it('is off for a row from before the spawn: that process is gone', async () => {
    await seed([active(SPAWNED - 60_000)]);
    expect(await urlSince('s1', SPAWNED)).toBeNull();
  });

  it('takes the newest row when it came on more than once', async () => {
    await seed([active(SPAWNED + 1_000, 'https://claude.ai/code/session_old'), active(SPAWNED + 2_000)]);
    expect(await urlSince('s1', SPAWNED)).toBe(URL);
  });

  it("reads the task's session only, and never a subagent's rows", async () => {
    await seed([active(SPAWNED + 1_000)], 's2');
    await seed([active(SPAWNED + 1_000)], 's1', 'agent-1');
    expect(await urlSince('s1', SPAWNED)).toBeNull();
  });

  it('is off with no such row at all', async () => {
    await seed([{ type: 'system', subtype: 'turn_duration', durationMs: 5, timestamp: at(SPAWNED + 1_000), uuid: 't' }]);
    expect(await urlSince('s1', SPAWNED)).toBeNull();
  });
});

describe('remoteControlLineSince', () => {
  it('gives the row’s time with its link, to weigh it against the link attachment (#343)', async () => {
    await seed([active(SPAWNED + 1_000, 'https://claude.ai/code/session_old'), active(SPAWNED + 2_000)]);
    expect(await remoteControlLineSince('s1', SPAWNED)).toEqual({ url: URL, ts: SPAWNED + 2_000 });
    expect(await remoteControlLineSince('s1', SPAWNED + 5_000)).toBeNull();
  });
});
