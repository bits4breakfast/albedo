/**
 * "Change Base…" from a task's ⋯ menu (#487): open the branch chip's popover
 * for that task. The menu selects the task first; the chip in the task bar
 * then takes the request, on its next render or when it mounts. One request
 * at a time; one taken is gone, and one not taken within
 * {@link REQUEST_WINDOW_MS} lapses, so a chip that appears much later (the
 * task bar hidden meanwhile) never opens a popover nobody just asked for.
 */

import { useSyncExternalStore } from 'react';

/** How long a request waits for the task's chip. */
export const REQUEST_WINDOW_MS = 5_000;

let wanted: { taskId: number; at: number } | null = null;
let version = 0;
const listeners = new Set<() => void>();

export function requestBasePicker(taskId: number, now = Date.now()): void {
  wanted = { taskId, at: now };
  version++;
  for (const l of [...listeners]) l();
}

/** True once, for the task the request was for, while it is fresh. */
export function takeBasePickerRequest(taskId: number, now = Date.now()): boolean {
  if (wanted === null || wanted.taskId !== taskId) return false;
  const fresh = now - wanted.at <= REQUEST_WINDOW_MS;
  wanted = null;
  return fresh;
}

/** Changes on every request: an effect that depends on it looks again. */
export function useBasePickerRequests(): number {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => {
        listeners.delete(l);
      };
    },
    () => version,
  );
}

/** Tests only. */
export function resetBasePickerRequestsForTests(): void {
  wanted = null;
}
