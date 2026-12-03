/**
 * Append one JSON line to a log under `~/.albedo/logs`, beside
 * `sessions.jsonl` and `pr-ready.jsonl` (which still carry their own copy of
 * this; new logs use this one).
 *
 * The returned promise never rejects, so a log that cannot be written cannot
 * fail the action it records; callers that should not wait for the write
 * leave it un-awaited (`void appendAlbedoLog(...)`). When the file cannot be
 * written the caller's console line is the only record, and the folder is
 * looked for again on the next call.
 */

import { homeDir } from '@tauri-apps/api/path';
import { mkdir, writeTextFile } from '@tauri-apps/plugin-fs';
import { ALBEDO_DIR } from '../capture/hookEvents';

let logDir: Promise<string> | null = null;

/** Appends `{ at, ...entry }` to `~/.albedo/logs/<file>`. Resolves once written or given up. */
export function appendAlbedoLog(file: string, entry: Record<string, unknown>): Promise<void> {
  const at = new Date().toISOString();
  return (async () => {
    try {
      logDir ??= (async () => {
        const dir = `${(await homeDir()).replace(/\/+$/, '')}/${ALBEDO_DIR}/logs`;
        // The fs plugin does not create missing folders on write.
        await mkdir(dir, { recursive: true });
        return dir;
      })();
      const dir = await logDir;
      await writeTextFile(`${dir}/${file}`, `${JSON.stringify({ at, ...entry })}\n`, { append: true });
    } catch {
      logDir = null;
    }
  })();
}

/** Test hook: forget the resolved folder. */
export function __resetAlbedoLog(): void {
  logDir = null;
}
