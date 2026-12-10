/**
 * Which group of the task list a task sits in, and its place there.
 *
 * Pure. The groups are a presentation of facts the app already has, never a
 * status of their own: the derived status (`capture/status.ts`), when the
 * session last handed control back, when the task was last open
 * (`Task.seenAt`), its PR as the PR store last saw it (checks, review
 * decision, review threads), whether the branch has work on it after its last
 * finished turn (`git/reviewWork.ts`), and whether you have started reviewing
 * it in the Review Guide (`guide/store.ts`). No new channel, and nothing read
 * from the terminal.
 *
 * Which group a task is in, highest first; the first that holds decides
 * (#278). This is the precedence order, not the order the list draws the
 * groups in -- that is `GROUP_ORDER`, below:
 *
 *   Archived
 *   Needs You        blocked
 *   Needs You        a trigger's card waits on you (#448): a PR event your
 *                    project turned on, until you Send, act or Skip
 *   Stopped on an    idle, and its last turn stopped on an API error
 *   Error            (`Task.apiError`, #338): it waits on you too
 *   Running          running
 *   Done             marked done, or its PR merged
 *   Needs You        its open or draft PR's checks failed (not while they run)
 *   Ready to Review  an unseen finish, with work to review
 *   Approved         an open PR, approved (GitHub's decision, else the
 *                    latest reviews: a change request outranks an approval)
 *   In Review        an open PR with changes requested, or with review threads
 *   Awaiting Review  an open PR with neither
 *   My Review        your own changes and no PR up for review (none, a
 *                    draft, or closed), guide or not (#464): commits
 *                    against the base or uncommitted changes, or an open
 *                    draft; or a Reviewed mark in its guide that still
 *                    matches (#219). It waits on your review and your
 *                    Create PR; a draft stays here until Albedo marks it
 *                    ready for review (gh/draftReady.ts)
 *   Idle             everything else that is live: no changes, a chat
 *
 * Pinned (#469) is laid over that, by `listGroupOf`: a pinned task is drawn
 * in Pinned, right after Stopped on an Error, whatever group above it would
 * put it in -- unless that is Needs You or Stopped on an Error, which wait on
 * you and so keep it until they are resolved, or Archived. The group the
 * table gives is still its state: the Pinned row says it in words
 * (`STATE_WORD`).
 *
 * The list draws the groups in another order (#495), `GROUP_ORDER`:
 *
 *   Needs You · Stopped on an Error · Pinned · Approved · Running ·
 *   Ready to Review · My Review · In Review · Awaiting Review · Idle ·
 *   Done · Archived
 *
 * Approved is drawn right after Pinned, though it decides below Running and
 * Ready to Review: an approved PR is ready to merge, the next thing to act
 * on, and near the bottom it was easy to miss. The rail's circles
 * (TaskRail.tsx) and the ⌘1–9 / ⌘[ ⌘] walk follow the drawn order.
 *
 * "Open" is open and not a draft: once a PR is up for review, GitHub's state
 * decides, whatever the guide marks say. A chat has no branch and no PR, so
 * it never reaches the PR or review groups. My Review waits for gh's first
 * answer (`pr` not undefined; a failure with no answer before it is not one,
 * gh/prFailures.ts), so a task whose PR is up for review is never shown there
 * first; and it needs a branch that can have a PR (`prLookupBranch`): a task
 * on the base branch itself, or detached, stays Idle.
 */

import type { Task } from '../types';
import type { PrStatus } from '../gh/prStatus';
import { prLookupBranch } from '../gh/prBranch';
import { comparePinned, isPinned } from './pinned';

export type GroupKey =
  | 'blocked'
  | 'errored'
  | 'pinned'
  | 'active'
  | 'review'
  | 'mine'
  | 'team'
  | 'awaiting'
  | 'approved'
  | 'quiet'
  | 'done'
  | 'archived';

/** The order the list draws its groups in (#495): not the precedence above. */
export const GROUP_ORDER: readonly GroupKey[] = [
  'blocked',
  'errored',
  'pinned',
  'approved',
  'active',
  'review',
  'mine',
  'team',
  'awaiting',
  'quiet',
  'done',
  'archived',
];

export const GROUP_TITLE: Record<GroupKey, string> = {
  blocked: 'Needs You',
  errored: 'Stopped on an Error',
  pinned: 'Pinned',
  active: 'Running',
  review: 'Ready to Review',
  mine: 'My Review',
  team: 'In Review',
  awaiting: 'Awaiting Review',
  approved: 'Approved',
  quiet: 'Idle',
  done: 'Done',
  archived: 'Archived',
};

/**
 * The colour a group is drawn in: the `--status-<hue>-fill/-edge/-ink` tokens
 * (styles.css). One colour per stage, so the two review pairs share theirs:
 * your own pass (Ready to Review, My Review) and the team's (In Review,
 * Awaiting Review). The collapsed rail merges each pair into one circle.
 */
export const GROUP_HUE: Record<GroupKey, string> = {
  blocked: 'blocked',
  errored: 'errored',
  pinned: 'pinned',
  active: 'running',
  review: 'review',
  mine: 'review',
  team: 'team',
  awaiting: 'team',
  approved: 'approved',
  quiet: 'idle',
  done: 'done',
  archived: 'archived',
};

/**
 * The group header's icon (#278): a pie in the group's edge colour that fills
 * as work moves along. A number is the filled fraction; `full` a solid dot,
 * `check` a solid dot with a check, `thin` archived's thin ring, `ring` a
 * heavier empty ring (Stopped on an Error: work that went nowhere, beside
 * Needs You's solid dot and in a red of its own, #338), `pin` the pin glyph
 * (Pinned, #469: not a stage of work, so not a pie).
 */
export type GroupPieShape = number | 'full' | 'check' | 'thin' | 'ring' | 'pin';

export const GROUP_PIE: Record<GroupKey, GroupPieShape> = {
  blocked: 'full',
  errored: 'ring',
  pinned: 'pin',
  active: 1 / 4,
  review: 1 / 2,
  mine: 1 / 2,
  awaiting: 5 / 8,
  team: 3 / 4,
  approved: 7 / 8,
  quiet: 0,
  done: 'check',
  archived: 'thin',
};

/** What a task's row does not carry, gathered by the list. */
export interface GroupFacts {
  /** When the session last handed control back; null if it never has. */
  finishedAt: number | null;
  /** The PR store's answer: a PR, null for none, undefined for not asked yet. */
  pr: PrStatus | null | undefined;
  /**
   * Whether the finish at `finishedAt` left commits against the base or
   * uncommitted changes. Undefined while not known, null when git could not
   * say -- both read as no work, so an unknown never claims your attention.
   */
  work: boolean | null | undefined;
  /**
   * A Reviewed mark in the task's guide still matches its blocks (#219).
   * Absent reads as not reviewing.
   */
  reviewing?: boolean;
  /**
   * A trigger's card waits on you (#448, triggers/store.ts). Absent reads as
   * none.
   */
  trigger?: boolean;
}

/** A turn ended after the task was last open. Never opened: any finish. */
export function unseenFinish(finishedAt: number | null, seenAt: number | null): boolean {
  return finishedAt !== null && (seenAt === null || finishedAt > seenAt);
}

export function prMerged(pr: PrStatus | null | undefined): boolean {
  return pr?.state === 'merged';
}

function prOpen(pr: PrStatus | null | undefined): boolean {
  return pr?.state === 'open' || pr?.state === 'draft';
}

/**
 * There is something to review: an open PR, or the probe found commits or
 * uncommitted changes. A chat never has any -- it changes nothing by design.
 */
export function hasWorkToReview(task: Pick<Task, 'kind'>, facts: Pick<GroupFacts, 'pr' | 'work'>): boolean {
  if (task.kind === 'chat') return false;
  return prOpen(facts.pr) || facts.work === true;
}

/**
 * Whether the list should ask git about this task's branch: a finish on an
 * idle work task whose PR does not already answer. Asked once per finish --
 * seen or not since #464, which keeps a branch with changes and no PR in My
 * Review: Ready to Review needs the answer for an unseen finish, My Review
 * for every one.
 */
export function wantsWorkProbe(
  task: Pick<Task, 'kind' | 'status' | 'seenAt' | 'branch' | 'baseBranch'>,
  facts: GroupFacts,
): boolean {
  if (task.kind === 'chat' || task.status !== 'idle') return false;
  if (prOpen(facts.pr) || prMerged(facts.pr)) return false;
  if (unseenFinish(facts.finishedAt, task.seenAt)) return true;
  // A seen finish matters to My Review only, which needs a branch that can
  // have a PR (#464 review): not the base itself, not detached.
  return facts.finishedAt !== null && prLookupBranch(task) !== null;
}

/** Open and not a draft: up for review. */
function prUpForReview(pr: PrStatus | null | undefined): pr is PrStatus {
  return pr?.state === 'open';
}

/**
 * The checks on an open or draft PR finished, and one failed: the badge's own
 * final reading. Never while they run (`pending`), and never on a merged or
 * closed PR, whose last checks are history.
 */
export function checksFailing(pr: PrStatus | null | undefined): boolean {
  return prOpen(pr) && pr?.checks.kind === 'failing';
}

/**
 * Where an open PR's review stands (#278). Approved is GitHub's decision (or
 * the latest reviews where no rule asks for one), and a change request
 * outranks an approval there already, so an approved PR has none standing.
 * Unresolved threads do not hold it back: the reviewer said it can go, and
 * the row still shows how many are open. Unknown threads read as none.
 */
export function reviewStage(pr: PrStatus): 'approved' | 'team' | 'awaiting' {
  if (pr.review === 'approved') return 'approved';
  if (pr.review === 'changes-requested') return 'team';
  if ((pr.reviewThreads?.total ?? 0) > 0) return 'team';
  return 'awaiting';
}

/**
 * The task is idle and its last turn stopped on an API error (#338). Only
 * idle: a turn running, a prompt waiting, a mark of Done or an archive is the
 * task having moved on, whatever is still stored.
 */
export function stoppedOnError(task: Pick<Task, 'status' | 'apiError'>): boolean {
  return task.status === 'idle' && task.apiError !== null;
}

/** Highest first: a prompt waiting on you outranks everything else. See the table above. */
export function groupOf(
  task: Pick<Task, 'kind' | 'status' | 'seenAt' | 'apiError' | 'branch' | 'baseBranch'>,
  facts: GroupFacts,
): GroupKey {
  if (task.status === 'archived') return 'archived';
  if (task.status === 'blocked') return 'blocked';
  // Above Running and Done: a card is always seen, whatever the session is
  // doing and even once the PR is merged -- the merge is often what fired it.
  if (facts.trigger === true) return 'blocked';
  if (stoppedOnError(task)) return 'errored';
  if (task.status === 'running') return 'active';
  if (task.status === 'done' || prMerged(facts.pr)) return 'done';
  // A chat's PR is always null (the list never asks), so these are work tasks.
  if (task.kind !== 'chat' && checksFailing(facts.pr)) return 'blocked';
  if (unseenFinish(facts.finishedAt, task.seenAt) && hasWorkToReview(task, facts)) return 'review';
  // Below Ready to Review: a new finish is news about the branch, so it is
  // shown as such until you look.
  if (task.kind === 'chat') return 'quiet';
  if (prUpForReview(facts.pr)) return reviewStage(facts.pr);
  if (facts.reviewing === true) return 'mine';
  // Your own changes, no PR up for review, guide or not (#464): your review
  // and your Create PR are next. Once gh has answered, never before, and only
  // on a branch that can have a PR -- not the base itself, not detached.
  if (facts.pr !== undefined && prLookupBranch(task) !== null && hasWorkToReview(task, facts)) return 'mine';
  return 'quiet';
}

/**
 * The group a task is drawn in (#469): {@link groupOf}, with Pinned laid over
 * it. A pinned task is in Pinned unless it waits on you (Needs You, Stopped
 * on an Error) or is archived; it comes back once it no longer waits.
 */
export function listGroupOf(
  task: Pick<Task, 'kind' | 'status' | 'seenAt' | 'apiError' | 'branch' | 'baseBranch' | 'pinnedPosition'>,
  facts: GroupFacts,
): { group: GroupKey; state: GroupKey } {
  const state = groupOf(task, facts);
  const pinned = isPinned(task) && state !== 'blocked' && state !== 'errored' && state !== 'archived';
  return { group: pinned ? 'pinned' : state, state };
}

/**
 * A Pinned row's state, in its group's own words (#469): "Running", "Ready
 * to Review", "Approved"… Idle says nothing -- the age says enough -- and
 * neither does My Review when its row already says what is left of the
 * review ("2 of 5 reviewed").
 */
export function stateWord(state: GroupKey, gate: string | null): string | null {
  if (state === 'quiet' || state === 'pinned') return null;
  if (state === 'mine' && gate) return null;
  return GROUP_TITLE[state];
}

function recency(t: Pick<Task, 'lastActivityAt' | 'createdAt'>): number {
  return t.lastActivityAt ?? t.createdAt;
}

/** When it became done, as near as is known: the merge, else its last activity. */
function doneAt(t: Pick<Task, 'lastActivityAt' | 'createdAt'>, facts: GroupFacts): number {
  const merged = facts.pr?.state === 'merged' && facts.pr.mergedAt ? Date.parse(facts.pr.mergedAt) : NaN;
  return Number.isFinite(merged) ? merged : recency(t);
}

/**
 * Order within a group. Ready to Review is oldest finish first, so nothing
 * waits forever behind newer work; Done is newest first; Pinned is the
 * user's own order (#469); the rest are most recent activity first, as the
 * list always was.
 */
export function compareInGroup(
  group: GroupKey,
  a: Pick<Task, 'id' | 'lastActivityAt' | 'createdAt' | 'pinnedPosition'>,
  fa: GroupFacts,
  b: Pick<Task, 'id' | 'lastActivityAt' | 'createdAt' | 'pinnedPosition'>,
  fb: GroupFacts,
): number {
  if (group === 'pinned') return comparePinned(a, b);
  let d: number;
  if (group === 'review') d = (fa.finishedAt ?? 0) - (fb.finishedAt ?? 0);
  else if (group === 'done') d = doneAt(b, fb) - doneAt(a, fa);
  else d = recency(b) - recency(a);
  return d !== 0 ? d : b.id - a.id;
}

/**
 * The `seenAt` to write now that the task is on screen, or null when the one
 * stored already covers its latest finish. Never earlier than the finish
 * itself, so a clock behind the transcript's cannot leave it unseen.
 */
export function seenUpdate(seenAt: number | null, finishedAt: number | null, now: number): number | null {
  if (!unseenFinish(finishedAt, seenAt)) return null;
  return Math.max(now, finishedAt ?? now);
}

/**
 * "Mark as Done" is offered on a task at rest that is not Done already. A task
 * working, or waiting on you, would replace the mark at once
 * (`keepUserStatus`), so it is not offered there.
 */
export function canMarkDone(task: Pick<Task, 'status'>, pr: PrStatus | null | undefined): boolean {
  return task.status === 'idle' && !prMerged(pr);
}

/**
 * "Mark as Not Done" undoes the mark, and only the mark: a merged PR is
 * GitHub's fact, not a choice to undo, and the task would stay in Done.
 */
export function canMarkNotDone(task: Pick<Task, 'status'>, pr: PrStatus | null | undefined): boolean {
  return task.status === 'done' && !prMerged(pr);
}
