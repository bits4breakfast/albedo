/**
 * The shared `~/.albedo/logs` appender: one JSON line per call, the folder made
 * first (the fs plugin creates none), and a failure never thrown at the caller.
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';

const fs = vi.hoisted(() => ({
  dirs: [] as string[],
  writes: [] as { path: string; text: string; append: boolean | undefined }[],
  fail: false,
}));

vi.mock('@tauri-apps/api/path', () => ({ homeDir: async () => '/home/u/' }));
vi.mock('@tauri-apps/plugin-fs', () => ({
  mkdir: async (p: string) => {
    fs.dirs.push(p);
  },
  writeTextFile: async (path: string, text: string, opts?: { append?: boolean }) => {
    if (fs.fail) throw new Error('forbidden path');
    fs.writes.push({ path, text, append: opts?.append });
  },
}));
vi.mock('../capture/hookEvents', () => ({ ALBEDO_DIR: '.albedo' }));

import { __resetAlbedoLog, appendAlbedoLog } from './albedoLog';

beforeEach(() => {
  __resetAlbedoLog();
  fs.dirs = [];
  fs.writes = [];
  fs.fail = false;
});

describe('appendAlbedoLog', () => {
  it('appends one JSON line under ~/.albedo/logs, making the folder first', async () => {
    await appendAlbedoLog('task-end.jsonl', { taskId: 3, action: 'delete', ok: false, message: 'database is locked' });
    expect(fs.dirs).toEqual(['/home/u/.albedo/logs']);
    expect(fs.writes).toHaveLength(1);
    const [w] = fs.writes;
    expect(w?.path).toBe('/home/u/.albedo/logs/task-end.jsonl');
    expect(w?.append).toBe(true);
    expect(w?.text.endsWith('\n')).toBe(true);
    const line = JSON.parse(w?.text ?? '') as Record<string, unknown>;
    expect(line).toMatchObject({ taskId: 3, action: 'delete', ok: false, message: 'database is locked' });
    expect(typeof line.at).toBe('string');
  });

  it('never throws when the file cannot be written', async () => {
    fs.fail = true;
    await expect(appendAlbedoLog('task-end.jsonl', { taskId: 3 })).resolves.toBeUndefined();
  });
});
