# Albedo

Personal desktop cockpit for running multiple Claude Code sessions. **Wraps**
Claude Code, never replaces it.

## Two channels, strictly separated

| Channel | Direction | Purpose |
| --- | --- | --- |
| pty (`src-tauri/src/pty.rs`) | bidirectional | Execution only. Output is **opaque** — never parsed. |
| transcript JSONL on disk | read only | All structured data: search, history, status, diffs. |

A third, narrow channel exists by the owner's decision: **hook events**
(`src/capture/hookEvents.ts`). Claude Code writes the turn it is waiting on to
the transcript only once the turn ends, so an approval question or permission
prompt is invisible there while it waits. Albedo spawns `claude` with a
`--settings` block whose hooks append one JSON line per event to
`~/.albedo/events/task-<id>.jsonl`; the app reads that file. It is structured
and never terminal bytes. It is used for exactly one thing -- "this task is
waiting on you, on what, and here is the user's answer" -- and nothing else may
be built on it without the same decision. `hookEvents.ts` is the only file that
knows the hook payload shape.

It is no longer purely read-only, and this is the whole of the widening: the
`PermissionRequest` hook waits (up to an hour) for
`answer-<task>-<request>.json` and prints it as its documented decision. Albedo
writes that file only from a click on the "waiting on you" card -- Allow, Deny,
"don't ask again" for a plain allow-rule suggestion, or AskUserQuestion answers
-- and only while that exact request is still pending. Measured on Claude Code
2.1.302: the terminal dialog is shown and usable the whole time, answering
there first kills the waiting hook (so a late card answer can never apply), and
a hook that times out decides nothing. Nothing writes an answer on its own, and
keystrokes are not used: the pty stays input-only and unread.

A second, equally narrow widening, by the owner's decision (2026-10-20): the
`SessionStart` line keeps `session_id` and `source`, and nothing else from that
payload. It exists so a task follows `/clear` and `/resume` typed inside Claude
Code. By the owner's decision (issue #439), its arrival also gates the first
write to a new process: nothing is typed into a pty spawned with the hooks
until that process's first `SessionStart` (`src/ui/transcript/startGate.ts`),
since whatever the shell runs before `claude` would read it. By the owner's
decision (2026-12-09, #490), a `startup`, `resume` or `clear` start in the
terminal of the task holding that session (or of the task about to follow it,
when no task holds it yet) also ends every subagent wait that began before it
in that session: background work does not outlive its
process. `compact` does not count (measured: a background shell outlived
one). No other field is read.

A third, by the owner's decision (2026-10-20): the `--settings` block also sets
Claude Code's `statusLine` to the same script in `status` mode. It keeps the
plan's five-hour and seven-day used percentage and reset time, the context used
percentage and window size, and the session id -- nothing else -- in one
`status-<id>.json` replaced on each refresh, and prints nothing (Albedo's
terminals have no status line). It feeds the status strip's plan meters and
the context window size; `hookEvents.ts` (STATUS_SNAPSHOT) is still the only
file that knows the shape.

A fourth, by the owner's decision (issue #42): Claude Code's workspace trust
dialog comes before any hook runs and before there is a transcript, so neither
channel sees it. Before spawning, Albedo reads
`projects[<path>].hasTrustDialogAccepted` from `~/.claude.json` -- that flag
and nothing else from that file, read only, never written -- to know the
dialog is coming. It shows "waiting on you" until the session's first
`SessionStart` hook event, which fires only once the folder is trusted, and
says the answer is in the terminal. Anything it cannot read means "unknown",
and unknown shows nothing. `src/capture/workspaceTrust.ts` is the only file
that knows this.

A fifth, by the owner's decision (issue #157): every session Albedo starts
also gets Albedo's own MCP server through `--mcp-config` (additive, never
`--strict-mcp-config`, so the user's servers still load). It is a small Rust
binary bundled beside the app (`src-tauri/mcp`, a sidecar; no Node, no
network, no port), and Albedo sets `ALBEDO_TASK_ID` in its environment: that
id, set at spawn, is the caller's whole identity, and nothing in a request
can name another task. It offers four tools and nothing else --
`create_reminder`, `request_session`, `notify_blocked`, `set_task_summary` --
for things only the agent starts; whatever the user starts goes through Albedo
directly. The fourth, `set_task_summary`, is by the owner's decision (issue
#262): its one line is written to `tasks.summary` and shown beside the task's
title, never acted on. A call that passes its checks is appended as one JSON
line to `~/.albedo/inbox/task-<id>.jsonl`, and the app checks every line again
(known tool, size caps, the task id in the line equal to the file's). A
session request is never acted on without the user: it waits in Requests
until they approve it, and approving only opens New Task filled in from it.
Nothing flows back to the session. `src/capture/inbox.ts` is the only file in the app
that knows the line's shape.

A widening of the fifth, by the owner's decision (issue #427): on a review
task, the session may read and remove the user's GitHub Drafts and read the
user's own comments posted on the task's PR, and ask for one to be deleted --
`list_github_drafts`, `delete_github_draft`, `list_posted_comments`,
`delete_posted_comment`, scoped to the calling task by `ALBEDO_TASK_ID` and
nothing else. Albedo also gives each spawn a random `ALBEDO_TASK_TOKEN`, which
the server writes into every line; these tools act only on lines carrying the
task's current token, so another session's line in this task's file does
nothing. The token is never logged. Unlike the rest of the fifth, these answer the session: the
server never opens the database or the network, but writes its line and waits
for `answer-<task>-<request>.json`, which the app writes. A list and a local
draft's removal are answered at once, with no click, and only while the call
can still be waiting (the server gives up after 30 s; the app never acts on a
line older than 15 s). A removed draft stays visible in the task, with what was
removed, the session's reason and Undo, which restores the exact row. A draft
open in an edit box, or while Submit Review is open or sending, is never
removed: the session is told to try again later. Deleting
a posted comment is a "waiting on you" card, and nothing is deleted on GitHub
without its click; right before deleting, Albedo checks with GitHub that the
comment's author is the signed-in user and that it is on this task's PR.
Nothing else: no adding, editing or submitting drafts, and nobody else's
comments. `src/capture/githubGate.ts` is the only file that answers them.

A sixth, by the owner's decision (2026-11-02, issue #186): for the Review
Guide only, Albedo may run `claude -p` itself -- one-shot, never in a pty and
never the task's own session, `--model haiku`, no tools (`--tools ""`), no MCP
servers, no hooks, no session persistence, a timeout, `ANTHROPIC_API_KEY`
stripped as for every spawn. It runs on demand only ("Write Guide" /
"Rewrite"), in `~/.albedo/guide` (so no project's CLAUDE.md or hooks reach
it), with the change described on stdin; its answer is the one JSON result
`--output-format json` prints on stdout, parsed -- never terminal bytes. The
model only proposes groups of block ids and their words, and -- by the owner's
decision (2026-11-09, issue #295) -- at most five files to review carefully,
each a path it was sent and a one-line reason; the diff, the ids, the paths and
every count come from git, and Albedo checks the answer against them (a flag on
a path it was not sent is dropped). Files a guide sets aside (the project's
patterns, `src/guide/focus.ts`) are never sent to it.
`src-tauri/src/oneshot.rs` fixes the flags, and `src/guide/writer.ts` is the
only file that knows that output's shape. Nothing else may be built on this
run without the same decision.

One more use of it, by the owner's decision (2026-11-11, issue #352): after
Update Copy moves a review copy, the same run writes "Since your review"'s
explanation, two to four sentences, once, right after that click, and again
only on its Rewrite link. It is sent the commit messages of `prev..new` and
the diff between those two heads, cut to `CHANGES_DIFF_MAX_CHARS` (the model
and the reader are told when it was cut), never the whole PR. The result is
kept with the two heads (`src/guide/copyUpdate.ts`).

A widening of the sixth, by the owner's decision (2026-11-18, issue #444): a
**Context** step, a second one-shot run before a guide is written, with the
user's own instructions for that project (stored in
`~/.albedo/guide-context/project-<id>.json`, off when empty). It is fixed
separately in `oneshot.rs` (`claude_context_oneshot`): it loads the user's
MCP servers (user settings only, no project or local settings); built-in
tools are off; the model is one of haiku, sonnet, opus; the time limit is 5
minutes at most; it runs in `~/.albedo/guide`, persists no session, has hooks
disabled, and never touches a task's session. The user's names must match
`^mcp__[A-Za-z0-9_-]+(__[A-Za-z0-9_-]+)?$` (checked in Rust). What is
enforced about tools, and nothing more: a listing run (stopped at its first
line) turns each name into the tools present at that moment -- a server's
name into its tools then, a name matching nothing or a server not connected
is an error, never dropped; only those tools go in `--allowedTools`, with
`--permission-mode dontAsk`, and every other listed tool and server goes in
`--disallowedTools`; and the run's own first line must be well formed and
name no tool beyond those (and Claude Code's `StructuredOutput`) and no
server neither wanted nor shut out, with nothing said before it, or it is
stopped before its answer is used. A server name still allows every tool it had when listed,
writing ones included; the sheet says so. It is given the task's title,
branch, PR title and description and commit subjects -- no code -- and
answers a summary and its sources, which the guide shows at the top and
passes, as labelled text, to the grouping and notes calls; their prompts are
otherwise unchanged. A failure never blocks the guide. `src/guide/writer.ts`
still alone knows the output's shape. Nothing else may be built on this run
without the same decision.

A seventh, by the owner's decision (2026-11-06, issue #272): for Claude
Code's plan mode only, the waiting prompt derived from a `PermissionRequest`
for `ExitPlanMode` keeps its `plan` -- that one field of the tool's input, for
that one tool, cut to 64K characters -- so the card can show the plan and
take comments on it. Nothing new is written to disk (the hook line already
holds the request), and it is still answered only by the user's click
(Approve; Keep Planning, with the comments as the deny's message).
`hookEvents.ts` stays the only file that knows it (`PLAN_MODE`).

An eighth, by the owner's decision (2026-11-06, issue #272): the waiting card
may read the one markdown file a question names, to show it as a document.
`read_plan_file` (`src-tauri/src/fsscope.rs`) reads one absolute path ending
in `.md` (also `.md` once symlinks are resolved), a regular file, at most 256
KB, read only, and grants no fs scope; it refuses every place
`allow_outside_file` refuses (`denied_roots()`: `~/.albedo`, `~/.claude`,
`~/.claude.json`, secret stores, the app's own folders). Nothing else in a
question is opened.

## Shell scope: one command the owner saved

Albedo's shell scope otherwise allows only named programs (git, gh, open,
PHPantom). By the owner's decision (2026-11-06, issue #280) it also allows
`ci-details-sh`: `/bin/sh -c` with a script that must start with a fixed
preamble (it unsets the Anthropic credentials and turns `$ALBEDO_CI_INPUT`
into stdin) and then runs the project's "CI Details" command. It exists so a
queued CI failure can carry the failing step and log tail from a CI system
Albedo does not speak to itself. The command string comes ONLY from the saved
project setting (`projects.ci_details_command`), read back from the row --
never from a session, a transcript, a PR, a check's name or link, or a
command's output; those reach the command as data, through the environment,
never in the script. `src/gh/ciDetailsRun.ts` is the only code that spawns
it: once per queued failure, and from the Projects dialog's Test button, in
the task's folder, for at most 30 s. That is the whole of it.

## Which session a task is on

A restart resumes `tasks.session_id`, so that value is a fact, never a guess.
Albedo chooses it before `claude` runs (`--session-id` for a new session, the
id it resumes or forks to otherwise; `src/ui/sessionSpawn.ts`), and the
SessionStart hook corrects it when the terminal moves to another session.
`src/capture/sessionLink.ts` is the only code that changes it, and it logs
every change to `~/.albedo/logs/sessions.jsonl`. Capture finds a transcript's
task by session id. A folder decides only for a worktree Albedo cut for one
task, and never for a shared folder such as the main checkout. Matching by
folder was the restart bug: every session started in the main checkout
overwrote the task's id.

Violating this separation is the one architectural mistake that matters.
If you find yourself regexing terminal bytes, stop — the answer is in SQLite.

**One boolean is permitted, and it is not a precedent.** `Terminal.tsx` tracks
whether the pty produced *any bytes at all*, to tell a rejected `--resume`
(non-zero exit, zero output) from a session the user ended themselves. It counts
that bytes arrived and never looks at them, so it is immune to any change in what
Claude Code renders — which is the entire reason the rule exists. Looking *at*
the bytes is still forbidden.

## PHPantom: navigation only, PHP only

The editor spec says no LSP. The owner made one narrow exception
(`src/lsp/phpantom.ts`): the PHPantom language server answers Go to
Declaration, Find Usages and Go to Implementation (`textDocument/definition`,
`textDocument/references` and `textDocument/implementation`; the last added
by the owner's decision, 2026-10-23), nothing else -- no completion, no
diagnostics, no formatting, and its PHPStan/PHPCS/PHPMD/Mago runners are switched off in the
config Albedo writes. It is optional: `./build.sh --with-phpantom` bundles a
pinned, checksummed binary into the app as a Tauri sidecar, and
`scripts/install-phpantom.sh` puts one in `~/.albedo/bin` (the bundled copy
wins). Albedo itself never downloads anything. It starts
only when a `.php` file is opened or navigated from, and git grep
(`src/git/phpRefs.ts`) answers whenever it cannot. It is a native binary, not
a Node sidecar. Its index lives in memory and goes stale unless told: every
running server has a watcher on its worktree, and that watcher is not
optional.

## Hard rules

1. **Only `src/capture/adapter.ts` knows the JSONL format.** Everything else
   consumes `Message` from `src/types.ts`. A format change must be a one-file fix.
2. **Never drop `raw_json`.** History is reprocessable only if the original is kept.
3. **Strip `ANTHROPIC_API_KEY`** from every spawned environment — an inherited key
   silently bills the API instead of the subscription.
4. The Agent SDK is not used, and there is no Node sidecar.
5. `src/types.ts` and `src/db/schema.sql` are shared contracts. Propose changes,
   do not make them unilaterally.

## Contrast

The first thing the user said after running this app was that they could not
read it. Three rules came out of the fix:

1. **4.5:1 is a floor, not a preference.** Measure against `--panel-raised` —
   selected and hovered rows, i.e. the row most likely being read. Measuring
   against `--bg` alone flattered `--muted` to 4.24 when it was really 3.18.
2. **Never dim text with `opacity`.** It composites *after* the token is chosen,
   so it silently undoes the contrast that token guaranteed, and it is invisible
   to any audit of the variables. Use a lower-contrast token instead.
3. **Every surface belongs in the token block.** A ground invented locally is a
   text-contrast decision made by someone thinking only about a hover state.
   `--panel-hover` and `--panel-active` exist for exactly this.
4. **Audit against tinted grounds, not only flat ones.** A token cleared at 4.5
   against `--panel` stops being true the moment a component washes the ground
   beneath it, and nothing in the variables shows it. Found twice, independently:
   light `--add`/`--del`/`--accent` clear 5.0+ on white and fail at 4.2-4.35 on a
   diff row tint; shell text tokens at exactly 4.5 on white measure 3.71-3.93 on
   the worktree warning tints. Either give the token headroom (~5.4 on the flat
   ground) or let the tinted surface carry its own text tiers. Say in the token
   comment which grounds a value was cleared against.
5. **Never `color-mix(… , transparent)` for a tint that must be legible.** It
   composites against whatever happens to be behind it, so one declaration
   darkens on a dark ground and *lightens* on a light one -- the ratio inverts
   with the theme, silently. Name the ground: `color-mix(in srgb, var(--warn)
   80%, var(--track))`. A p% mix with a ground is arithmetically identical to a
   p% alpha composite over it, so naming it changes nothing except that it stays
   correct when the theme flips.
6. **An alpha is not theme-portable.** The same alpha over near-black and over
   near-white lands a completely different separation, because the token beneath
   it differs too. Every wash needs a measured value per theme.

## Layout

```
src/capture/   transcript watcher + adapter + status derivation   (M1, M2)
src/db/        SQLite access layer and schema
src/git/       worktree create/remove/reconcile                    (M3)
src/guide/     Review Guide: blocks, budget, writer (claude -p), pane (#186)
src/lsp/       PHPantom client: JSON-RPC framing and the server pool
src/ui/        React shell, task list, xterm pane                  (M2)
src/ui/transcript/  transcript renderer and diff component         (M4)
src-tauri/     Tauri shell; src/pty.rs plus small fs and scope helpers
src-tauri/mcp/ Albedo's MCP server: stdio, Rust, bundled as a sidecar (#157)
```

## Past regressions

`docs/REGRESSIONS.md` lists mistakes already made here once -- keyboard
matching, Claude Code's queue and transcript quirks, shared helpers changed for
one feature, tests that pass while the app does not. Read the sections your
change touches before starting, and add an entry when a review catches a new
one.

**Every time the owner reports something that used to work and no longer
does, add an entry** -- brief: what broke, a short concrete example of how it
showed up, the cause once known, the rule that prevents it. Update it when the
cause or the fix is found. A `UserPromptSubmit` hook
(`scripts/regression-reminder.sh`, wired in `.claude/settings.json`) adds a
reminder when a message reads like such a report; the rule applies whether or
not it fires.

## The README keeps up

A PR that adds or changes something a user can see updates `README.md`, and
the screenshot that shows it if that screenshot has changed, or says in the
PR why it doesn't need to. The README is the first thing a new user reads,
and it went stale within two weeks of the repo going public (#193).

Screenshots come from the demo profile only (`npm run demo`; CONTRIBUTING.md,
"Screenshots: the demo profile"), never from a window used for real work. A
feature the demo can't show yet gets a task in `scripts/demo/scenario.mjs`,
made up like the rest.

## Dependencies

New versions wait 7 days after publishing (14 for a new major) before Albedo
takes them (#146); CONTRIBUTING.md, "Dependencies", has the details.

- Add or upgrade npm packages with `npm run deps:add -- <pkg>` (or
  `deps:add-dev`), which installs with `--before=<a week ago>`.
- Never run `npm install <pkg>@latest`, `npm update` or `cargo update` to
  take new versions: they ignore the embargo. If a lockfile changes anyway,
  run `npm run deps:check` before pushing.
- The CI job `dependency-age` (`scripts/check-release-age.mjs`) fails a PR
  that brings in a younger version. The only override is an entry with a
  reason in `.dependency-embargo-allow.json`; agents never add one on their
  own -- the owner decides.

## Commands

```
npm run tauri dev     # run the app
npm test              # vitest
npm run typecheck     # tsc --noEmit
npm run deps:check    # dependency embargo against origin/main
cargo fmt --all && cargo clippy --manifest-path src-tauri/Cargo.toml --workspace --all-targets
npm run build:mcp     # the MCP server, beside a dev build's binary (tauri dev runs it)
```

## Foreign keys are enforced

Every `REFERENCES` clause in the schema is enforced in the app.
tauri-plugin-sql 2.6 opens its pool with `Pool::connect(url)`, and sqlx-sqlite
0.8's `SqliteConnectOptions::new` sets `PRAGMA foreign_keys = ON` on every
connection (`sqlx-sqlite/src/options/mod.rs`: "We choose to enable foreign key
enforcement by default"). This file used to say the opposite, and #470 was the
result: a task with a reminder could not be deleted ("FOREIGN KEY constraint
failed"), and nothing in the tests saw it because the harness had them off.

- The test harness (`src/db/testkit.ts`) turns them ON to match. Do not turn
  them off; a test that needs a parent row inserts one.
- A row that references another must be written after its referent, and
  deleted before it. `deleteTask` removes every row that references
  `tasks(id)` first; `TASK_REFERENCES` in `src/db/index.ts` lists them, and
  `src/db/deleteTask.fk.test.ts` fails when the schema gains one it does not
  handle.
