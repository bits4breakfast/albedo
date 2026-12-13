/**
 * @vitest-environment jsdom
 *
 * #499: three options with long descriptions were cut off at the bottom of the
 * "waiting on you" card, the question above them was squeezed to 0px, and
 * nothing scrolled. The card is capped (40% of the pane) with its overflow
 * hidden, only the body scrolled, and the foot -- the options, the submit row,
 * the notes -- was one box that never shrank (#272).
 *
 * jsdom does no layout, so the heights cannot be measured here; they were
 * measured in headless Chrome against these stylesheets (the PR lists them).
 * What is checked is the cause, with the app's real stylesheets on the real
 * card: the foot draws no box of its own, so its rows are the card's; the
 * options are a scroller that may shrink, to a floor; the submit row and the
 * notes may not; the body gives way first, to a floor of the question's first
 * line or two; and the card scrolls as the last resort instead of clipping.
 */
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render } from '@testing-library/react';

import { derivePending, pendingPrompt, type HookEvent, type PendingPrompt } from '../../capture/hookEvents';
import { PromptCard } from './PromptCard';

vi.mock('../../capture/hookEvents', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../capture/hookEvents')>();
  return {
    ...real,
    pendingPrompt: vi.fn(() => null),
    onPromptChange: vi.fn(() => () => {}),
    answerPrompt: vi.fn(async () => 'taken'),
  };
});
vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(async () => null) }));

const current = vi.mocked(pendingPrompt);

/** The stylesheets that style the card, in the app's order. */
const FILES = ['../../styles.css', './transcript.css', './promptCard.css'];
const sheets = FILES.map((f) => readFileSync(new URL(f, import.meta.url), 'utf8'));

let style: HTMLStyleElement;
beforeEach(() => {
  style = document.createElement('style');
  style.textContent = sheets.join('\n');
  document.head.appendChild(style);
});
afterEach(() => {
  style.remove();
  cleanup();
  vi.restoreAllMocks();
});

const NOW = Date.now();
const LONG =
  'Keep the current import path and add a second one beside it, so the nightly job and the manual upload both write to the same staging table. The old path stays as it is and nothing is removed.';
const OPTIONS = [
  { label: 'Add a second path (Recommended)', description: LONG },
  { label: 'Replace the path', description: LONG },
  { label: 'Leave it as it is', description: LONG },
];

function ask(multiSelect = false, question = 'How should the two import paths share the staging table?'): PendingPrompt {
  const event: HookEvent = {
    event: 'PermissionRequest',
    toolName: 'AskUserQuestion',
    toolUseId: null,
    toolInput: { questions: [{ question, header: 'Import', multiSelect, options: OPTIONS }] },
    message: null,
    notificationType: null,
    requestId: '7-1700000000000',
    suggestions: null,
    sessionId: null,
    source: null,
    at: NOW,
  };
  const p = derivePending([event]);
  if (p === null) throw new Error('fixture');
  return p;
}

function show(p: PendingPrompt): HTMLElement {
  current.mockReturnValue(p);
  const { container } = render(<PromptCard taskId={3} onAnswerInTerminal={() => {}} />);
  return container.querySelector<HTMLElement>('.tx-prompt')!;
}

/** The declarations of the one rule whose selector is exactly `selector`. */
function rule(selector: string): CSSStyleDeclaration {
  const found = [...style.sheet!.cssRules].filter(
    (r): r is CSSStyleRule => r instanceof CSSStyleRule && r.selectorText === selector,
  );
  expect(found, `one rule for ${selector}`).toHaveLength(1);
  return found[0]!.style;
}

describe('the card never clips what it cannot scroll to (#499)', () => {
  it('the card scrolls down as the last resort, instead of hiding what overflows, and never sideways', () => {
    const card = show(ask());
    // Vertical: auto. Horizontal: hidden, so a head wider than a narrow pane
    // never gives every card a sideways scrollbar (review of #500).
    expect(getComputedStyle(card).overflow).toBe('hidden auto');
    expect(rule('.tx-prompt').overflow).toBe('hidden auto');
  });

  it('the foot draws no box, so its options, submit row and notes are rows of the card', () => {
    const card = show(ask(true));
    const foot = card.querySelector<HTMLElement>('.pc-foot')!;
    expect(getComputedStyle(foot).display).toBe('contents');
    // The structure the rules rely on: the answers and the submit row are the foot's children.
    expect(foot.querySelector(':scope > .pc-options')).not.toBeNull();
    expect(foot.querySelector(':scope > .pc-actions')).not.toBeNull();
  });

  it('the options are their own scroller, may shrink, and keep a floor', () => {
    const card = show(ask());
    const options = card.querySelector<HTMLElement>('.pc-foot > .pc-options')!;
    const cs = getComputedStyle(options);
    expect(cs.overflow).toBe('auto');
    expect(cs.flexShrink).toBe('1');
    expect(rule('.pc-foot > .pc-options').minHeight).toBe('calc(round(down, var(--fs-md) * 1.5, 1px) + 16px)');
  });

  it('the submit row and the notes never shrink: they stay pinned', () => {
    const card = show(ask(true));
    const submit = card.querySelector<HTMLElement>('.pc-foot > .pc-actions')!;
    expect(submit.textContent).toMatch(/Submit Answer/);
    expect(getComputedStyle(submit).flexShrink).toBe('0');
    expect(rule('.pc-foot > *').flex).toBe('0 0 auto');
  });

  it('the body gives way first, a thousand times as readily as the options', () => {
    const card = show(ask());
    const body = card.querySelector<HTMLElement>('.pc-body')!;
    expect(getComputedStyle(body).overflow).toBe('auto');
    expect(getComputedStyle(body).flexShrink).toBe('1000');
  });

  it('the body keeps the question’s first line, or its first two when it has more', () => {
    const floor = rule('.pc-body:has(> .pc-q)');
    expect(floor.minHeight).toBe('calc(round(down, var(--fs-md) * 1.55, 1px) * var(--pc-q-lines) + 4px + var(--pc-q-tail))');
    expect(floor.getPropertyValue('--pc-q-lines').trim()).toBe('1');
    expect(floor.getPropertyValue('--pc-q-tail').trim()).toBe('0px');
    expect(rule('.pc-body:has(> .pc-q[data-wraps])').getPropertyValue('--pc-q-lines').trim()).toBe('2');
    // A closing paragraph's 6px (.pc-q .tx-md-p) is part of the floor only when there is one.
    expect(rule('.pc-body:has(> .pc-q .tx-md > .tx-md-p:last-child)').getPropertyValue('--pc-q-tail').trim()).toBe('6px');
    expect(rule('.pc-q .tx-md-p').marginBottom).toBe('6px');
    // The question the floor is measured on is the body's own child.
    const card = show(ask());
    expect(card.querySelector('.pc-body > .pc-q')).not.toBeNull();
  });

  it('nothing in the card is dimmed with opacity', () => {
    const card = show(ask(true));
    for (const el of [card, ...card.querySelectorAll<HTMLElement>('*')]) {
      expect(getComputedStyle(el).opacity, el.className).not.toMatch(/^0(\.\d+)?$/);
    }
  });
});

describe('QuestionText marks a question longer than one line (#499)', () => {
  /** Lay the question's text out at `height` px, in lines of 22.475px (--fs-md × 1.55). */
  function laidOut(height: number) {
    vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockImplementation(function (this: HTMLElement) {
      return this.classList.contains('pc-q-text') ? height : 0;
    });
    const real = window.getComputedStyle.bind(window);
    vi.spyOn(window, 'getComputedStyle').mockImplementation((el: Element, pseudo?: string | null) => {
      const cs = real(el, pseudo);
      if (!el.classList.contains('tx-md')) return cs;
      return new Proxy(cs, { get: (t, k) => (k === 'lineHeight' ? '22.475px' : Reflect.get(t, k)) });
    });
  }

  it('one line: no mark, so the floor is one line and adds no space', () => {
    laidOut(22.475);
    const card = show(ask());
    expect(card.querySelector('.pc-q')!.hasAttribute('data-wraps')).toBe(false);
  });

  it('one taller line, a heading (about 1.7 lines): no mark, or the card would grow', () => {
    laidOut(38);
    const card = show(ask());
    expect(card.querySelector('.pc-q')!.hasAttribute('data-wraps')).toBe(false);
  });

  it('two lines or more: marked, so a squeezed card keeps two', () => {
    laidOut(44.95);
    const card = show(ask());
    expect(card.querySelector('.pc-q')!.hasAttribute('data-wraps')).toBe(true);
  });
});
