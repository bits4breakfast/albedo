/**
 * The task list's filter (#493): a match is --on-hit on --hit, the app's
 * search-match pair, in every theme; the field's text tiers clear 4.5:1 on
 * its well; the highlighted row's ground (--panel-raised) keeps every text
 * tier a row draws; and the "where it matched" line is --muted, cleared on
 * every ground a row can have. The CSS is read too, so moving the mark off
 * its tokens, or dimming with opacity or a transparent mix, fails here.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
const list = readFileSync(new URL('./tasklist.css', import.meta.url), 'utf8');
const DARK_MEDIA = css.indexOf('@media (prefers-color-scheme: dark)');
const DARK_ATTR = css.indexOf(":root[data-theme='dark']");

function tokensIn(from: number, to: number): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of css.slice(from, to).matchAll(/(--[a-z-]+):\s*(#[0-9a-f]{6})\b/gi)) {
    if (!out.has(m[1]!)) out.set(m[1]!, m[2]!.toLowerCase());
  }
  return out;
}
function luminance(hex: string): number {
  const [r, g, b] = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
}
function ratio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}
const themes = {
  light: tokensIn(0, DARK_MEDIA),
  'dark (system)': tokensIn(DARK_MEDIA, DARK_ATTR),
  'dark (chosen)': tokensIn(DARK_ATTR, css.length),
};

const filterCss = list.slice(list.indexOf('The filter (#493)'));

describe('the task filter’s colours (#493)', () => {
  it('draw a match on its own ground and ink, and dim nothing after the token', () => {
    expect(filterCss).toMatch(/\.task-hit \{ background: var\(--hit\); color: var\(--on-hit\);/);
    expect(filterCss).toMatch(/background: var\(--panel-raised\)/);
    expect(filterCss).not.toMatch(/opacity|color-mix\([^)]*transparent/);
  });

  for (const [name, t] of Object.entries(themes)) {
    it(`clear 4.5:1, ${name}`, () => {
      const at = (fg: string, ground: string) => expect(ratio(t.get(fg)!, t.get(ground)!), `${fg} on ${ground}`);
      at('--on-hit', '--hit').toBeGreaterThanOrEqual(5.2);
      // The field: typed text, placeholder, glyph, count and ✕ on its well; ✕ hovered.
      for (const fg of ['--text-strong', '--muted', '--faint']) at(fg, '--panel-inset').toBeGreaterThanOrEqual(4.5);
      at('--text-strong', '--panel-hover').toBeGreaterThanOrEqual(4.5);
      // The highlighted row: every tier a row draws, on --panel-raised.
      for (const fg of ['--text', '--text-strong', '--muted', '--faint', '--danger', '--status-blocked', '--accent']) {
        at(fg, '--panel-raised').toBeGreaterThanOrEqual(4.5);
      }
      // Where it matched, and the empty state: --muted on every row ground.
      for (const ground of ['--panel-chrome', '--panel-hover', '--panel-raised', '--row-selected', '--row-blocked', '--row-blocked-hover']) {
        at('--muted', ground).toBeGreaterThanOrEqual(4.5);
      }
    });
  }
});
