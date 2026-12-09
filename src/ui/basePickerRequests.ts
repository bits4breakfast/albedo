/**
 * "Change Base…" from a task's ⋯ menu (#487): open the branch chip's popover
 * for that task. The menu selects the task first; the chip in the task bar
 * then takes the request, on its next render or when it mounts. One request
 * at a time; one taken is gone.
 */

import { useSyncExternalStore } from 'react';

let wanted: number | null = null;
let version = 0;
const listeners = new Set<() => void>();

export function requestBasePicker(taskId: number): void {
  wanted = taskId;
  version++;
  for (const l of [...listeners]) l();
}

/** True once, for the task the request was for. */
export function takeBasePickerRequest(taskId: number): boolean {
  if (wanted !== taskId) return false;
  wanted = null;
  return true;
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
