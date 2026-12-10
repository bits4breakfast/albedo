/**
 * The task list's Reviewing tab (#287): PRs whose review is asked of you in
 * the project shown, grouped as reviewActivity.ts orders them.
 *
 * A row opens the PR in Albedo: the first click checks it out as a review
 * task (openReview.ts) and selects it; once there is one, a click selects
 * it. Either way the PR's activity so far counts as seen. GitHub is one
 * click further, from the task.
 *
 * Review tasks whose PR has left the list -- merged, closed, or no longer
 * asking for you -- stay listed last, so they can still be read and
 * archived.
 *
 * "Review a PR…" at the top (#386, ReviewAnyPr.tsx) finds any other open PR
 * in the repo. A PR chosen there goes through the same `open` as a row; its
 * task is then listed last with the others whose PR is not asking for you.
 */

import { useState } from 'react';
import type { ReactNode } from 'react';
import type { Project, Task } from '../types';
import {
  activityWords,
  REVIEW_GROUP_TITLE,
  startWords,
  type ReviewGroup,
  type ReviewRow,
} from '../gh/reviewActivity';
import { markSeen, type ReviewListState } from '../gh/reviewStore';
import type { ReviewPr } from '../gh/reviewRequests';
import { openReviewTask, reviewTaskFor } from './openReview';
import ReviewAnyPr from './ReviewAnyPr';
import { behindWords, isUpdating, runReviewUpdate, useCopyBehind } from '../guide/copyUpdate';
import { FoundLine, Marked } from './TaskFilterField';
import { prKey, rowDomId, taskKey, type FilterFields, type FilterMatch } from './taskFilter';
import './reviewupdate.css';
import './reviewlist.css';

export interface ReviewListProps {
  project: Project | null;
  state: ReviewListState;
  groups: readonly ReviewGroup[];
  /** The project's live review tasks. */
  reviewTasks: readonly Task[];
  selectedId: number | null;
  onSelect: (id: number) => void;
  /** A PR was just checked out as a review task. Absent: rows without a task cannot open. */
  onOpened?: (task: Task) => void;
  /** The age shown at a row's end ("2h"), as the task rows show theirs. */
  age: (ts: number) => string;
  /**
   * The task list's filter (#493), while it has text: the rows that match,
   * by {@link prKey} / {@link taskKey}, and the one highlighted. Rows and
   * groups with no match are not drawn, nor the "no reviews" line.
   */
  filter?: { matches: ReadonlyMap<string, FilterMatch>; highlight: string | null } | null;
}

function prNumberOf(url: string): string {
  return /\/pull\/(\d+)/.exec(url)?.[1] ?? '';
}

/**
 * Review tasks whose PR is no longer listed (merged, closed, no longer asking
 * for you), shown last: only once the list has been read.
 */
export function leftOverTasks(groups: readonly ReviewGroup[], reviewTasks: readonly Task[], state: ReviewListState): Task[] {
  if (state.kind !== 'ready') return [];
  const listed = new Set(groups.flatMap((g) => g.rows.map((r) => r.pr.url)));
  return reviewTasks.filter((t) => t.reviewUrl && !listed.has(t.reviewUrl));
}

/**
 * Every row of the tab, in the order drawn, with what the task list's filter
 * matches it against (#493): the title as the row shows it ("#412 Retry
 * webhook delivery"), and the branch and summary of its review task, once
 * there is one.
 */
export function reviewEntries(
  groups: readonly ReviewGroup[],
  reviewTasks: readonly Task[],
  state: ReviewListState,
): { key: string; fields: FilterFields }[] {
  const rows = groups.flatMap((g) =>
    g.rows.map((row) => {
      const task = reviewTaskFor(reviewTasks, row.pr.url);
      return {
        key: prKey(row.pr.url),
        fields: { title: `#${row.pr.number} ${row.pr.title}`, branch: task?.branch ?? null, summary: task?.summary ?? null },
      };
    }),
  );
  const left = leftOverTasks(groups, reviewTasks, state).map((t) => ({
    key: taskKey(t.id),
    fields: { title: `#${prNumberOf(t.reviewUrl ?? '')} ${t.title}`, branch: t.branch, summary: t.summary },
  }));
  return [...rows, ...left];
}

/** "#412" and the title, each with its part of a filter match marked. */
function NumberedTitle({ number, title, found }: { number: string; title: string; found: FilterMatch | null | undefined }) {
  const range = found?.title ?? null;
  const head = `#${number}`;
  return (
    <span className="review-title">
      <span className="review-number">
        <Marked text={head} range={range} />
      </span>{' '}
      <Marked text={title} range={range} from={head.length + 1} />
    </span>
  );
}

function Row({
  row,
  task,
  selected,
  opening,
  error,
  onClick,
  onUpdate,
  age,
  found,
  highlighted,
}: {
  row: ReviewRow;
  task: Task | null;
  selected: boolean;
  opening: boolean;
  error: string | null;
  onClick: () => void;
  /** Update Copy for the row's task (#352). */
  onUpdate: () => void;
  age: (ts: number) => string;
  /** How the task list's filter matched it (#493), while it filters. */
  found?: FilterMatch | null;
  /** The filter's highlighted row: ↩ in the field opens it. */
  highlighted?: boolean;
}) {
  const { pr, activity } = row;
  // The copy behind the PR (#352): said once, on its own line with Update;
  // the news words then leave the commits out rather than say them twice.
  const behind = useCopyBehind(task, pr);
  const busy = task !== null && isUpdating(task.id);
  const news = activityWords(behind ? { ...activity, newCommits: 0, forcePushed: false } : activity);
  // How far into it you are (#315): only on Review Started's rows.
  const progress = row.start ? startWords(row.start) : [];
  return (
    <>
      <button
        type="button"
        className="review-row"
        id={rowDomId(prKey(pr.url))}
        data-filter-hl={highlighted || undefined}
        data-unseen={activity.unseen || undefined}
        data-selected={selected || undefined}
        aria-busy={opening || undefined}
        disabled={opening}
        title={[`#${pr.number} ${pr.title}`, pr.author ? `by ${pr.author}` : '', task ? 'Open the review' : 'Check out and review in Albedo']
          .filter(Boolean)
          .join('\n')}
        onClick={onClick}
      >
        <NumberedTitle number={String(pr.number)} title={pr.title} found={found} />
        <span className="review-age">
          {activity.unseen && <span className="review-dot" aria-label="New activity" role="img" />}
          {age(row.at)}
        </span>
        <span className="review-meta">
          {opening && <span className="review-news">Checking out…</span>}
          {pr.isDraft && <span>Draft</span>}
          {pr.author && <span>{pr.author}</span>}
          {news.length > 0 && <span className="review-news">{news.join(' · ')}</span>}
          {progress.map((p) => (
            <span key={p}>{p}</span>
          ))}
          {pr.teams.length > 0 && <span>team {pr.teams[0]}</span>}
          <span className="review-size">
            <span className="review-add">+{pr.additions}</span> <span className="review-del">−{pr.deletions}</span>
          </span>
        </span>
        <FoundLine found={found} className="review-found" />
      </button>
      {task && (behind || busy) && (
        <button
          type="button"
          className="review-update"
          disabled={busy}
          aria-busy={busy || undefined}
          title="Fetch the pull request’s head from GitHub and move your copy to it, then show the review"
          onClick={onUpdate}
        >
          {busy ? (
            'Updating…'
          ) : (
            <>
              {behind ? behindWords(behind) : ''} · <span className="review-update-verb">Update</span>
            </>
          )}
        </button>
      )}
      {error && (
        <p className="review-error" role="alert">
          {error}
        </p>
      )}
    </>
  );
}

export default function ReviewList({
  project,
  state,
  groups,
  reviewTasks,
  selectedId,
  onSelect,
  onOpened,
  age,
  filter = null,
}: ReviewListProps) {
  const [opening, setOpening] = useState<string | null>(null);
  const [errors, setErrors] = useState<ReadonlyMap<string, string>>(new Map());
  /**
   * The last PR chosen from "Review a PR…": its progress and error show under
   * the button, in its own project only. ReviewList is not remounted on a
   * project switch, so the project is kept with it.
   */
  const [picked, setPicked] = useState<{ projectId: number; url: string; number: number } | null>(null);

  /** A row's PR, or one chosen from "Review a PR…": the same path for both. */
  const open = async (pr: Pick<ReviewPr, 'url' | 'number' | 'title' | 'baseBranch' | 'headOid' | 'commitCount'>) => {
    markSeen(pr);
    const existing = reviewTaskFor(reviewTasks, pr.url);
    if (existing) {
      onSelect(existing.id);
      return;
    }
    if (!project || !onOpened || opening) return;
    setOpening(pr.url);
    setErrors((m) => {
      const next = new Map(m);
      next.delete(pr.url);
      return next;
    });
    try {
      onOpened(await openReviewTask(project, pr));
    } catch (e) {
      const why = e instanceof Error ? e.message : String(e);
      setErrors((m) => new Map(m).set(pr.url, `Could not check out #${pr.number}: ${why}`));
    } finally {
      setOpening(null);
    }
  };

  if (!project) {
    return <p className="review-empty">Add a project to see the reviews asked of you there.</p>;
  }

  const listed = new Set(groups.flatMap((g) => g.rows.map((r) => r.pr.url)));
  // Filtered (#493): only the rows that match, and only groups left with one.
  const shownGroups = filter
    ? groups.flatMap((g) => {
        const rows = g.rows.filter((r) => filter.matches.has(prKey(r.pr.url)));
        return rows.length > 0 ? [{ ...g, rows }] : [];
      })
    : groups;
  const leftOver = leftOverTasks(groups, reviewTasks, state).filter((t) => !filter || filter.matches.has(taskKey(t.id)));

  // Under the button only when no row shows it already.
  const pickedShown = picked !== null && picked.projectId === project.id && !listed.has(picked.url) ? picked : null;
  const pickedError = pickedShown ? (errors.get(pickedShown.url) ?? null) : null;

  let body: ReactNode = null;
  if (state.kind === 'loading') body = <p className="review-empty">Asking GitHub…</p>;
  else if (state.kind === 'unavailable') {
    body = (
      <p className="review-empty">
        Can't ask GitHub about {project.name}: <code>gh</code> isn't signed in, it's offline, or the project has no
        GitHub remote.
      </p>
    );
  } else if (!filter && groups.length === 0 && leftOver.length === 0) {
    body = <p className="review-empty">No reviews asked of you in {project.name}.</p>;
  }

  return (
    <>
      {onOpened && (
        <ReviewAnyPr
          project={project}
          reviewTasks={reviewTasks}
          busy={opening !== null}
          onChoose={(pr) => {
            setPicked({ projectId: project.id, url: pr.url, number: pr.number });
            return open(pr);
          }}
          // A new search: the last choice's error has been read.
          onOpen={() => setPicked(null)}
          age={age}
        />
      )}
      {pickedShown && opening === pickedShown.url && (
        <p className="review-empty" role="status">
          Checking out #{pickedShown.number}…
        </p>
      )}
      {pickedError && (
        <p className="review-error" role="alert">
          {pickedError}
        </p>
      )}
      {body}
      {shownGroups.map((g) => (
        <div key={g.key} className="task-group" role="group" aria-labelledby={`review-group-${g.key}`}>
          <div className="group-label review-group-label" id={`review-group-${g.key}`}>
            <span>{REVIEW_GROUP_TITLE[g.key]}</span>
            <span className="group-count">{g.rows.length}</span>
          </div>
          {g.rows.map((row) => {
            const task = reviewTaskFor(reviewTasks, row.pr.url);
            return (
              <Row
                key={row.pr.url}
                row={row}
                task={task}
                selected={task !== null && task.id === selectedId}
                opening={opening === row.pr.url}
                error={errors.get(row.pr.url) ?? null}
                onClick={() => void open(row.pr)}
                onUpdate={() => {
                  if (!task) return;
                  onSelect(task.id);
                  void runReviewUpdate(task);
                }}
                age={age}
                found={filter?.matches.get(prKey(row.pr.url))}
                highlighted={filter?.highlight === prKey(row.pr.url)}
              />
            );
          })}
        </div>
      ))}
      {leftOver.length > 0 && (
        <div className="task-group" role="group" aria-labelledby="review-group-left">
          <div className="group-label review-group-label" id="review-group-left">
            <span>Closed or No Longer Asked</span>
            <span className="group-count">{leftOver.length}</span>
          </div>
          {leftOver.map((t) => {
            const found = filter?.matches.get(taskKey(t.id));
            return (
              <button
                key={t.id}
                type="button"
                className="review-row"
                id={rowDomId(taskKey(t.id))}
                data-filter-hl={filter?.highlight === taskKey(t.id) || undefined}
                data-selected={t.id === selectedId || undefined}
                onClick={() => onSelect(t.id)}
              >
                <NumberedTitle number={prNumberOf(t.reviewUrl ?? '')} title={t.title} found={found} />
                <span className="review-age">{age(t.lastActivityAt ?? t.createdAt)}</span>
                <FoundLine found={found} className="review-found" />
              </button>
            );
          })}
        </div>
      )}
    </>
  );
}
