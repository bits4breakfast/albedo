/**
 * src/lib/pageStart.ts -- when this page of Albedo started.
 *
 * No `claude` process Albedo started before this moment is still running.
 * Quitting ends every terminal's process group: SIGHUP, then SIGKILL after
 * QUIT_GRACE (`RunEvent::Exit` in lib.rs, `PtyRegistry::shutdown` in pty.rs,
 * #360). A reload kills the previous page's terminals before this page spawns
 * any (`pty_kill_stale`, swept from lib/pty.ts). A crash of the app itself
 * relies on the kernel hanging up each pty, and is not measured.
 *
 * Used for what can only outlive a process (#490): background work a
 * subagent was waiting on.
 *
 * Known limit: a session continued in a terminal outside Albedo is not one
 * of these processes. A wait there from before this page started reads as
 * ended while that outside process may still be running.
 */
export const PAGE_STARTED_AT: number = Date.now();
