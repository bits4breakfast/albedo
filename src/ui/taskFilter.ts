/**
 * The task list's filter (#493): what a typed text matches, and where.
 *
 * A case-insensitive substring of a row's title, branch and one-line summary.
 * Nothing cleverer: typing an issue key's number alone ("2733") finds its
 * task ("ABC-2733 ...") because the number is a substring of the title, and a
 * fuzzy match would light up half the list on two digits.
 *
 * The title is asked first. When it holds the text, the row marks it there;
 * when only the branch or the summary does, the row says so on a second line
 * (`where`), since neither is drawn on the row otherwise.
 *
 * Pure: no DOM, no React. TaskList and ReviewList draw what it returns.
 */

import type { Task } from '../types';

/** Half-open `[start, end)` in the text it was found in. */
export type Range = readonly [start: number, end: number];

/** What a row is matched against. A chat has no branch (`null`). */
export interface FilterFields {
  title: string;
  branch: string | null;
  summary: string | null;
}

export interface FilterMatch {
  /** Where the text is in the title, or null when the title does not hold it. */
  title: Range | null;
  /** Only when the title does not hold it: the first other field that does. */
  where: { field: 'branch' | 'summary'; text: string; range: Range } | null;
}

/** The text the filter matches: what was typed, without the spaces around it. Empty filters nothing. */
export function filterQuery(raw: string): string {
  return raw.trim();
}

/**
 * Lower-cases one character at a time, keeping any whose lower case is not a
 * single character (`İ`), so an index in the result is an index in `text`:
 * the mark is drawn on the original.
 */
function fold(text: string): string {
  let out = '';
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    const low = c.toLowerCase();
    out += low.length === 1 ? low : c;
  }
  return out;
}

/** The first place `query` is in `text`, ignoring case; null when it is not there, or the query is empty. */
export function findIn(text: string, query: string): Range | null {
  if (query === '') return null;
  const at = fold(text).indexOf(fold(query));
  return at === -1 ? null : [at, at + query.length];
}

/** How a row is matched, or null when it is not. `query` is {@link filterQuery}'s, and not empty. */
export function matchFields(fields: FilterFields, query: string): FilterMatch | null {
  const title = findIn(fields.title, query);
  if (title) return { title, where: null };
  for (const field of ['branch', 'summary'] as const) {
    const text = fields[field];
    const range = text ? findIn(text, query) : null;
    if (text && range) return { title: null, where: { field, text, range } };
  }
  return null;
}

/**
 * The indices of `range` that fall in `text.slice(from, to)`, counted from
 * `from`: for a title drawn in pieces (an issue key, then the rest) or
 * after a prefix (a PR's "#412 ").
 */
export function hitsIn(range: Range | null, from: number, to: number): number[] {
  if (!range) return [];
  const out: number[] = [];
  for (let i = Math.max(range[0], from); i < Math.min(range[1], to); i++) out.push(i - from);
  return out;
}

/**
 * A line that shows its match: a match more than `after` characters in -- past
 * what a row at the sidebar's default width shows -- starts the text `lead`
 * characters before it, after an ellipsis, so a match deep in a long summary
 * is on screen and not cut off by the row's edge.
 */
export function excerpt(text: string, range: Range, after = 30, lead = 16): { text: string; range: Range } {
  if (range[0] <= after) return { text, range };
  let from = range[0] - lead;
  // Never inside a surrogate pair: an emoji cut in half draws as a box.
  const unit = text.charCodeAt(from);
  if (unit >= 0xdc00 && unit <= 0xdfff) from -= 1;
  return { text: `…${text.slice(from)}`, range: [range[0] - from + 1, range[1] - from + 1] };
}

/** What a task's row is matched against: a chat has no branch to match. */
export function taskFields(task: Task): FilterFields {
  return { title: task.title, branch: task.kind === 'chat' ? null : task.branch, summary: task.summary };
}

/**
 * A filtered row's key, for the highlight that ↑ / ↓ move: a task's row (in
 * Building, or a review task in Reviewing whose PR is no longer listed), or
 * a PR's row in Reviewing.
 */
export const taskKey = (id: number): string => `task:${id}`;
export const prKey = (url: string): string => `pr:${url}`;

/** The row's element id, for the field's `aria-activedescendant`. */
export function rowDomId(key: string): string {
  return key.startsWith('pr:') ? `review-row-${key.slice(3)}` : `task-row-${key.slice(5)}`;
}

/** The task's id in a {@link taskKey}, or null for a PR's row. */
export function taskIdOf(key: string): number | null {
  return key.startsWith('task:') ? Number(key.slice(5)) : null;
}
