/**
 * The task filter's "where it matched" line (#493) must never size the row's
 * grid: it spans every column with nowrap text, and on a row whose title
 * leads with an issue key the first column is `minmax(min-content, 1fr)`,
 * so its full text width would become the title column's floor and push the
 * age and the marks off the row (caught in review of #494, measured in
 * Chrome at 336px). jsdom does no layout, so this reads the rule that
 * prevents it: zero wide, stretched to the row by `min-width: 100%`.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const list = readFileSync(new URL('./tasklist.css', import.meta.url), 'utf8');

describe('the "where it matched" line (#493)', () => {
  it('takes the row’s width and gives the grid none', () => {
    expect(list).toMatch(/\.task-found,\s*\.review-found \{ width: 0; min-width: 100%; \}/);
    // The keyed row's grid this guards against is still the one it is for.
    expect(list).toMatch(/\.task-row:has\(> \.task-title > \.task-key\) \{ grid-template-columns: minmax\(min-content, 1fr\) auto auto; \}/);
    // And nothing later gives it a width back.
    const rule = '.review-found { width: 0; min-width: 100%; }';
    const after = list.slice(list.indexOf(rule) + rule.length);
    expect(after).not.toMatch(/\.(task|review)-found[^{]*\{[^}]*\b(min-)?width:/);
  });
});
