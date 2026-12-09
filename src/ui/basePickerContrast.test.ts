/**
 * The base picker (#487): every text tier on the ground it is drawn on, in
 * every theme, at 4.5:1. The CSS is read too, so moving a rule onto another
 * ground or dimming text with opacity fails here.
 */
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync(new URL('../styles.css', import.meta.url), 'utf8');
const picker = readFileSync(new URL('./basepicker.css', import.meta.url), 'utf8');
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

/** ground -> the text tokens drawn on it. */
const TEXT: Record<string, string[]> = {
  '--panel': ['--text', '--text-strong', '--muted', '--faint', '--accent', '--danger'],
  // --faint: the row's Set Base disabled while it saves (.btn[disabled]).
  '--panel-raised': ['--text-strong', '--muted', '--accent', '--faint'],
  '--panel-inset': ['--text', '--faint'],
  // The chip hovered or open: its text, and the --faint arrow drawn on it.
  '--panel-hover': ['--muted', '--text', '--faint'],
  // The highlighted row's Set Base (#489): its label on its own fill.
  '--accent-btn': ['--on-accent'],
  '--accent-btn-hover': ['--on-accent'],
};

describe('the base picker (#487)', () => {
  it('draws on the grounds measured here, with no opacity on text', () => {
    expect(picker).toMatch(/\.bp-pop \{[^}]*background: var\(--panel\)/);
    expect(picker).toMatch(/\.bp-row\[aria-selected='true'\] \{[^}]*background: var\(--panel-raised\)/);
    // The row's Set Base is a .btn-primary and nothing restyles its colours.
    expect(picker).not.toMatch(/\.bp-set[^{]*\{[^}]*(color|background|border-color)\s*:/);
    expect(picker).toMatch(/\.bp-search \{[^}]*background-color: var\(--panel-inset\)/);
    expect(picker).toMatch(/button\.main-ident-chip:hover,[^{]*\{ background: var\(--panel-hover\)/);
    // The arrow keeps --faint on the hovered chip, measured above.
    expect(css).toMatch(/\.main-ident-arrow \{[^}]*color: var\(--faint\)/);
    // Below every modal: a light popover never paints over a dialog.
    const z = Number(/\.bp-pop \{[^}]*z-index: (\d+)/.exec(picker)?.[1]);
    const overlay = readFileSync(new URL('./worktree.css', import.meta.url), 'utf8');
    const modalZ = Number(/\.wt-overlay \{[^}]*z-index: (\d+)/.exec(overlay)?.[1]);
    expect(z).toBeLessThan(modalZ);
    expect(picker).not.toMatch(/opacity\s*:/);
    expect(picker).not.toMatch(/color-mix\(/);
    // Every colour is a token: no ground or text invented here.
    expect(picker.replace(/\/\*[\s\S]*?\*\//g, '')).not.toMatch(/#[0-9a-f]{3,8}\b/i);
  });

  for (const [theme, t] of Object.entries(themes)) {
    it(`clears 4.5:1 for every text tier in ${theme}`, () => {
      for (const [ground, texts] of Object.entries(TEXT)) {
        for (const text of texts) {
          const r = ratio(t.get(text)!, t.get(ground)!);
          expect(r, `${text} on ${ground}`).toBeGreaterThanOrEqual(4.5);
        }
      }
    });
  }
});
