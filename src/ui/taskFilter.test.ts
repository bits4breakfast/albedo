import { describe, expect, it } from 'vitest';
import { excerpt, filterQuery, findIn, hitsIn, matchFields } from './taskFilter';

const row = (title: string, branch: string | null = null, summary: string | null = null) => ({ title, branch, summary });

describe('the task filter (#493)', () => {
  it('finds a substring of the title, whatever its case', () => {
    expect(matchFields(row('ABC-2733 Split invoice export'), 'INVOICE')).toEqual({ title: [15, 22], where: null });
    expect(matchFields(row('Split Invoice export'), 'split i')).toEqual({ title: [0, 7], where: null });
  });

  it('finds an issue key by its number alone', () => {
    expect(matchFields(row('ABC-2733 Split invoice export'), '2733')?.title).toEqual([4, 8]);
    expect(matchFields(row('ABC-2733 Split invoice export'), '27')?.title).toEqual([4, 6]);
    expect(matchFields(row('ABC-2702 Rate limit'), '2733')).toBeNull();
  });

  it('says where it matched when the title does not hold the text: the branch, then the summary', () => {
    const r = row('ABC-2559 Retry webhook deliveries', 'abc-2559-webhook-retry', 'Retries with backoff');
    expect(matchFields(r, 'webhook-r')).toEqual({
      title: null,
      where: { field: 'branch', text: 'abc-2559-webhook-retry', range: [9, 18] },
    });
    expect(matchFields(r, 'BACKOFF')).toEqual({
      title: null,
      where: { field: 'summary', text: 'Retries with backoff', range: [13, 20] },
    });
    // The title wins over the others: no second line.
    expect(matchFields(r, 'retry')).toEqual({ title: [9, 14], where: null });
  });

  it('matches nothing where there is no branch or summary', () => {
    expect(matchFields(row('Chat about the queue', null, null), 'main')).toBeNull();
  });

  it('ignores the spaces around what was typed, and an empty text finds nothing', () => {
    expect(filterQuery('  2733 ')).toBe('2733');
    expect(findIn('ABC-2733', '')).toBeNull();
  });

  it('keeps indices on the original text when a letter lower-cases to two', () => {
    // 'İ'.toLowerCase() is two characters; the match after it stays in place.
    expect(findIn('İstanbul office', 'office')).toEqual([9, 15]);
  });

  it('splits a range over the pieces a title is drawn in', () => {
    // "ABC-2733 Split": key 0..8, rest from 9.
    expect(hitsIn([6, 11], 0, 8)).toEqual([6, 7]);
    expect(hitsIn([6, 11], 9, 14)).toEqual([0, 1]);
    expect(hitsIn(null, 0, 8)).toEqual([]);
    expect(hitsIn([0, 2], 4, 8)).toEqual([]);
  });

  it('starts a line shortly before a match deep in it', () => {
    const text = 'A long summary that only mentions the webhook retry near its end';
    const at = findIn(text, 'webhook')!;
    const e = excerpt(text, at);
    expect(e.text.startsWith('…')).toBe(true);
    expect(e.text.slice(e.range[0], e.range[1])).toBe('webhook');
    // Never half an emoji: the line starts before the pair, not inside it.
    const emoji = 'Release notes 🚀 for the queue rework and the webhook retry';
    const cut = excerpt(emoji, findIn(emoji, 'webhook')!, 30, 31);
    expect(cut.text.startsWith('…🚀')).toBe(true);
    expect(cut.text.slice(cut.range[0], cut.range[1])).toBe('webhook');
    expect(excerpt('short webhook', findIn('short webhook', 'webhook')!)).toEqual({ text: 'short webhook', range: [6, 13] });
  });
});
