import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { comboOf, createDoubleShift, DOUBLE_SHIFT_MS, SHORTCUTS, taskTerminalTakesKey, terminalTakesKey } from './shortcuts';

const ev = (init: Partial<KeyboardEvent> & { key: string }) =>
  ({ altKey: false, metaKey: false, ctrlKey: false, shiftKey: false, code: '', ...init }) as KeyboardEvent;

/** A bare Shift keydown at time `t`. */
const sh = (t: number, extra: Partial<KeyboardEvent> = {}) =>
  ({ key: 'Shift', repeat: false, timeStamp: t, metaKey: false, ctrlKey: false, altKey: false, ...extra }) as KeyboardEvent;
const key = (k: string, t: number) =>
  ({ key: k, repeat: false, timeStamp: t, metaKey: false, ctrlKey: false, altKey: false }) as KeyboardEvent;

describe('comboOf', () => {
  it('accepts either modifier, so the map works off a Mac too', () => {
    expect(comboOf(ev({ key: 'n', metaKey: true }))?.combo).toBe('mod+n');
    expect(comboOf(ev({ key: 'n', ctrlKey: true }))?.combo).toBe('mod+n');
  });

  it('ignores a bare key', () => {
    expect(comboOf(ev({ key: 'n' }))).toBeNull();
    expect(comboOf(ev({ key: 'ArrowLeft' }))).toBeNull();
  });

  it('ignores anything with Alt held', () => {
    // On macOS Alt composes characters: ⌥[ is a real keystroke that has to
    // reach the terminal rather than being eaten as a task jump.
    expect(comboOf(ev({ key: '[', metaKey: true, altKey: true }))).toBeNull();
  });

  it('jumps projects with ⌥digit (and ⌥⌘digit) on macOS, read from the physical key', () => {
    // Option rewrites `key` (⌥1 is ¡), so the code is what counts.
    const hit = { combo: 'mod+alt+digit', digit: 1 };
    expect(comboOf(ev({ key: '¡', code: 'Digit1', altKey: true }), 'macos')).toEqual(hit);
    expect(comboOf(ev({ key: '¡', code: 'Digit1', metaKey: true, altKey: true }), 'macos')).toEqual(hit);
    // Shift and Control stay out: ⇧⌥digit and ⌃⌥digit are left alone.
    expect(comboOf(ev({ key: '⁄', code: 'Digit1', altKey: true, shiftKey: true }), 'macos')).toBeNull();
    expect(comboOf(ev({ key: '1', code: 'Digit1', altKey: true, ctrlKey: true }), 'macos')).toBeNull();
    expect(comboOf(ev({ key: '0', code: 'Digit0', metaKey: true, altKey: true }), 'macos')).toBeNull();
  });

  it('jumps projects with Alt+digit off a Mac, never Ctrl+Alt (that is AltGr)', () => {
    expect(comboOf(ev({ key: '3', code: 'Digit3', altKey: true }), 'linux')).toEqual({
      combo: 'mod+alt+digit',
      digit: 3,
    });
    expect(comboOf(ev({ key: '{', code: 'Digit7', altKey: true, ctrlKey: true }), 'other')).toBeNull();
    // ⌘digit stays the task jump everywhere.
    expect(comboOf(ev({ key: '2', code: 'Digit2', metaKey: true }), 'macos')?.combo).toBe('mod+digit');
  });

  it('reads the digit out of a number jump', () => {
    expect(comboOf(ev({ key: '3', metaKey: true }))).toEqual({ combo: 'mod+digit', digit: 3 });
    expect(comboOf(ev({ key: '9', metaKey: true }))).toEqual({ combo: 'mod+digit', digit: 9 });
    // 0 is not a jump (there is no zeroth task); it is "actual size".
    expect(comboOf(ev({ key: '0', metaKey: true }))).toEqual({ combo: 'mod+0', digit: null });
  });

  it('matches the bracket and arrow bindings', () => {
    expect(comboOf(ev({ key: '[', metaKey: true }))?.combo).toBe('mod+[');
    expect(comboOf(ev({ key: ']', metaKey: true }))?.combo).toBe('mod+]');
    expect(comboOf(ev({ key: 'ArrowLeft', metaKey: true }))?.combo).toBe('mod+arrowleft');
    expect(comboOf(ev({ key: 'ArrowRight', metaKey: true }))?.combo).toBe('mod+arrowright');
    expect(comboOf(ev({ key: '\\', metaKey: true }))?.combo).toBe('mod+\\');
    expect(comboOf(ev({ key: '/', metaKey: true }))?.combo).toBe('mod+/');
  });

  it('is case-insensitive, so Shift does not silently disable a binding', () => {
    expect(comboOf(ev({ key: 'N', metaKey: true }))?.combo).toBe('mod+n');
  });

  it('returns null for keys nothing binds', () => {
    expect(comboOf(ev({ key: 'q', metaKey: true }))).toBeNull();
  });
});

describe('SHORTCUTS', () => {
  it('documents every combo exactly once', () => {
    const combos = SHORTCUTS.map((s) => s.combo);
    expect(new Set(combos).size).toBe(combos.length);
  });

  it('lists a combo the matcher can actually produce', () => {
    // Guards the drift this table exists to prevent: a documented shortcut
    // that no keystroke reaches.
    const reachable = new Set<string | undefined>([
      ...['n', '\\', '/', '[', ']', 'ArrowLeft', 'ArrowRight', '1', '=', '-', '0'].map(
        (key) => comboOf(ev({ key, metaKey: true }))?.combo,
      ),
      comboOf(ev({ key: 'o', code: 'KeyO', metaKey: true }))?.combo,
      comboOf(ev({ key: 'O', code: 'KeyO', metaKey: true, shiftKey: true }))?.combo,
      comboOf(ev({ key: 'ø', code: 'KeyO', metaKey: true, altKey: true }))?.combo,
      comboOf(ev({ key: 'F', code: 'KeyF', metaKey: true, shiftKey: true }))?.combo,
      comboOf(ev({ key: 'f', code: 'KeyF', metaKey: true }))?.combo,
      comboOf(ev({ key: 'P', code: 'KeyP', metaKey: true, shiftKey: true }))?.combo,
      comboOf(ev({ key: 'R', code: 'KeyR', metaKey: true, shiftKey: true }))?.combo,
      comboOf(ev({ key: 'G', code: 'KeyG', metaKey: true, shiftKey: true }))?.combo,
      comboOf(ev({ key: 'u', code: 'KeyU', metaKey: true }))?.combo,
      comboOf(ev({ key: '{', code: 'BracketLeft', metaKey: true, shiftKey: true }))?.combo,
      comboOf(ev({ key: '}', code: 'BracketRight', metaKey: true, shiftKey: true }))?.combo,
      comboOf(ev({ key: 'F12', code: 'F12', altKey: true }))?.combo,
      comboOf(ev({ key: 't', code: 'KeyT', metaKey: true }))?.combo,
      comboOf(ev({ key: 'T', code: 'KeyT', metaKey: true, shiftKey: true }))?.combo,
      comboOf(ev({ key: '†', code: 'KeyT', metaKey: true, altKey: true }))?.combo,
      comboOf(ev({ key: 'π', code: 'KeyP', metaKey: true, altKey: true }))?.combo,
      comboOf(ev({ key: 'E', code: 'KeyE', metaKey: true, shiftKey: true }))?.combo,
      comboOf(ev({ key: 'S', code: 'KeyS', metaKey: true, shiftKey: true }))?.combo,
      comboOf(ev({ key: 'F6', code: 'F6', shiftKey: true }))?.combo,
      comboOf(ev({ key: '¡', code: 'Digit1', metaKey: true, altKey: true }), 'macos')?.combo,
      comboOf(ev({ key: 'ArrowUp', code: 'ArrowUp', metaKey: true }), 'macos')?.combo,
      comboOf(ev({ key: 'ArrowDown', code: 'ArrowDown', metaKey: true }), 'macos')?.combo,
    ]);
    // The one gesture is reachable through its own detector.
    const shift = createDoubleShift();
    shift(sh(0));
    if (shift(sh(100))) reachable.add('shift shift');
    // `editor …` entries are bound in CodeMirror's keymap (FileEditor.tsx),
    // `transcript …` ones in the transcript pane, `new-task …` in its
    // dialog, `focus …` in focusAreas.ts and `guide …` in the Review Guide
    // (GuidePane.tsx), `tasks …` in the task list, none of which this matcher sees.
    for (const s of SHORTCUTS) {
      if (['editor ', 'transcript ', 'new-task ', 'focus ', 'guide ', 'tasks '].some((p) => s.combo.startsWith(p))) continue;
      expect(reachable).toContain(s.combo);
    }
  });
});

describe('⌥⌘B, the editor’s Go to Implementation', () => {
  it('is documented, and no app-wide combo takes it first', () => {
    expect(SHORTCUTS.find((s) => s.combo === 'editor mod+alt+b')?.keys).toBe('⌥⌘B');
    expect(comboOf(ev({ key: '∫', code: 'KeyB', metaKey: true, altKey: true }))).toBeNull();
    expect(comboOf(ev({ key: 'b', code: 'KeyB', ctrlKey: true, altKey: true }))).toBeNull();
  });
});

describe('shell drawer key', () => {
  it('is Option-F12 alone, read from code', () => {
    expect(comboOf(ev({ key: 'F12', code: 'F12', altKey: true }))?.combo).toBe('alt+f12');
    expect(comboOf(ev({ key: 'F12', code: 'F12' }))).toBeNull();
    expect(comboOf(ev({ key: 'F12', code: 'F12', altKey: true, metaKey: true }))).toBeNull();
  });

  it('is ⌘T too, Command only and read from code (#232)', () => {
    expect(comboOf(ev({ key: 't', code: 'KeyT', metaKey: true }))?.combo).toBe('mod+t');
    // Another layout's letter on that key is still the key.
    expect(comboOf(ev({ key: 'y', code: 'KeyT', metaKey: true }))?.combo).toBe('mod+t');
    // Ctrl+T stays Claude Code's, and the shell's.
    expect(comboOf(ev({ key: 't', code: 'KeyT', ctrlKey: true }))).toBeNull();
    // ⇧⌘T is the Transcript tab now (#256), not the shell.
    expect(comboOf(ev({ key: 'T', code: 'KeyT', metaKey: true, shiftKey: true }))?.combo).toBe('mod+shift+t');
    // ⌥⌘T collapses the task list (#266), not the shell.
    expect(comboOf(ev({ key: '†', code: 'KeyT', metaKey: true, altKey: true }))?.combo).toBe('mod+alt+t');
  });
});

describe('rename keys (#152)', () => {
  it('maps ⇧F6 and bare F2, read from code', () => {
    expect(comboOf(ev({ key: 'F6', code: 'F6', shiftKey: true }))?.combo).toBe('shift+f6');
    expect(comboOf(ev({ key: 'F2', code: 'F2' }))?.combo).toBe('f2');
  });

  it('leaves F6 alone, and every other modifier on either key', () => {
    expect(comboOf(ev({ key: 'F6', code: 'F6' }))).toBeNull();
    expect(comboOf(ev({ key: 'F6', code: 'F6', shiftKey: true, metaKey: true }))).toBeNull();
    expect(comboOf(ev({ key: 'F6', code: 'F6', shiftKey: true, ctrlKey: true }))).toBeNull();
    expect(comboOf(ev({ key: 'F6', code: 'F6', shiftKey: true, altKey: true }))).toBeNull();
    expect(comboOf(ev({ key: 'F2', code: 'F2', shiftKey: true }))).toBeNull();
    expect(comboOf(ev({ key: 'F2', code: 'F2', metaKey: true }))).toBeNull();
    expect(comboOf(ev({ key: 'F2', code: 'F2', altKey: true }))).toBeNull();
  });

  it('is taken from the task terminal (Claude Code binds neither), and left to the shell drawer', () => {
    // Task terminal: Terminal.tsx.
    expect(taskTerminalTakesKey(ev({ key: 'F6', code: 'F6', shiftKey: true }))).toBe(false);
    expect(taskTerminalTakesKey(ev({ key: 'F2', code: 'F2' }))).toBe(false);
    expect(taskTerminalTakesKey(ev({ key: 'F6', code: 'F6' }))).toBe(true);
    expect(taskTerminalTakesKey(ev({ key: 'R', code: 'KeyR', metaKey: true, shiftKey: true }))).toBe(false);
    expect(taskTerminalTakesKey(ev({ key: 'a', code: 'KeyA' }))).toBe(true);
    // Shell drawer: ShellTerminal.tsx.
    expect(terminalTakesKey(ev({ key: 'F6', code: 'F6', shiftKey: true }))).toBe(true);
    expect(terminalTakesKey(ev({ key: 'F2', code: 'F2' }))).toBe(true);
  });

  it('is in the shortcuts help, both keys on one line', () => {
    expect(SHORTCUTS.find((s) => s.combo === 'shift+f6')?.keys).toBe('⇧F6 / F2');
  });
});

describe('text size keys', () => {
  it('maps Cmd = / + to bigger, Cmd - to smaller, Cmd 0 to actual size', () => {
    expect(comboOf(ev({ key: '=', metaKey: true }))?.combo).toBe('mod+=');
    expect(comboOf(ev({ key: '+', metaKey: true }))?.combo).toBe('mod+=');
    expect(comboOf(ev({ key: '-', metaKey: true }))?.combo).toBe('mod+-');
    expect(comboOf(ev({ key: '0', metaKey: true }))?.combo).toBe('mod+0');
    expect(comboOf(ev({ key: '=' }))).toBeNull();
  });
});

describe('go-to keys', () => {
  it('maps ⌘O, ⇧⌘O and ⌥⌘O by physical key', () => {
    expect(comboOf(ev({ key: 'o', code: 'KeyO', metaKey: true }))?.combo).toBe('mod+o');
    expect(comboOf(ev({ key: 'O', code: 'KeyO', metaKey: true, shiftKey: true }))?.combo).toBe('mod+shift+o');
    // Option rewrites `key` on macOS; `code` is what still says O.
    expect(comboOf(ev({ key: 'ø', code: 'KeyO', metaKey: true, altKey: true }))?.combo).toBe('mod+alt+o');
  });

  it('refuses Control, which the terminal needs for Ctrl+O', () => {
    expect(comboOf(ev({ key: 'o', code: 'KeyO', ctrlKey: true }))).toBeNull();
    expect(comboOf(ev({ key: 'o', code: 'KeyO', ctrlKey: true, metaKey: true }))).toBeNull();
  });

  it('ignores ⌥⇧⌘O and a bare O', () => {
    expect(comboOf(ev({ key: 'Ø', code: 'KeyO', metaKey: true, altKey: true, shiftKey: true }))).toBeNull();
    expect(comboOf(ev({ key: 'o', code: 'KeyO' }))).toBeNull();
  });

  it('leaves every other Alt combo refused', () => {
    expect(comboOf(ev({ key: '[', code: 'BracketLeft', metaKey: true, altKey: true }))).toBeNull();
    expect(comboOf(ev({ key: 'n', code: 'KeyN', metaKey: true, altKey: true }))).toBeNull();
  });
});

describe('find in files', () => {
  it('maps ⇧⌘F by physical key', () => {
    expect(comboOf(ev({ key: 'F', code: 'KeyF', metaKey: true, shiftKey: true }))?.combo).toBe('mod+shift+f');
  });

  it('refuses Control and Alt', () => {
    expect(comboOf(ev({ key: 'F', code: 'KeyF', ctrlKey: true, shiftKey: true }))).toBeNull();
    expect(comboOf(ev({ key: 'F', code: 'KeyF', metaKey: true, ctrlKey: true, shiftKey: true }))).toBeNull();
    expect(comboOf(ev({ key: 'Ï', code: 'KeyF', metaKey: true, altKey: true, shiftKey: true }))).toBeNull();
  });
});

describe('the task filter (#493)', () => {
  it('maps ⌘F by physical key, Command only', () => {
    expect(comboOf(ev({ key: 'f', code: 'KeyF', metaKey: true }))?.combo).toBe('mod+f');
    // Another layout's letter on the same key still opens it.
    expect(comboOf(ev({ key: 'ф', code: 'KeyF', metaKey: true }))?.combo).toBe('mod+f');
    expect(comboOf(ev({ key: 'f', code: 'KeyF', ctrlKey: true }))).toBeNull();
    expect(comboOf(ev({ key: 'f', code: 'KeyF', metaKey: true, ctrlKey: true }))).toBeNull();
    expect(comboOf(ev({ key: 'ƒ', code: 'KeyF', metaKey: true, altKey: true }))).toBeNull();
  });

  it('is taken from the terminals; ⌃F stays theirs', () => {
    expect(terminalTakesKey(ev({ key: 'f', code: 'KeyF', metaKey: true }))).toBe(false);
    expect(taskTerminalTakesKey(ev({ key: 'f', code: 'KeyF', metaKey: true }))).toBe(false);
    expect(terminalTakesKey(ev({ key: 'f', code: 'KeyF', ctrlKey: true }))).toBe(true);
    expect(SHORTCUTS.find((s) => s.combo === 'mod+f')?.keys).toBe('⌘F');
  });
});

describe('push', () => {
  it('maps ⇧⌘P by physical key', () => {
    expect(comboOf(ev({ key: 'P', code: 'KeyP', metaKey: true, shiftKey: true }))?.combo).toBe('mod+shift+p');
  });

  it('leaves Ctrl+P to the terminal, and ⌘P unbound', () => {
    expect(comboOf(ev({ key: 'P', code: 'KeyP', ctrlKey: true, shiftKey: true }))).toBeNull();
    expect(comboOf(ev({ key: 'p', code: 'KeyP', ctrlKey: true }))).toBeNull();
    expect(comboOf(ev({ key: 'p', code: 'KeyP', metaKey: true }))).toBeNull();
  });
});

describe('remote control', () => {
  it('maps ⇧⌘R by physical key', () => {
    expect(comboOf(ev({ key: 'R', code: 'KeyR', metaKey: true, shiftKey: true }))?.combo).toBe('mod+shift+r');
    // A layout where R is somewhere else still types `code` KeyR on that key.
    expect(comboOf(ev({ key: 'P', code: 'KeyR', metaKey: true, shiftKey: true }))?.combo).toBe('mod+shift+r');
  });

  it('leaves Ctrl+R / Ctrl+Shift+R to the terminal, and ⌘R and ⌥⇧⌘R unbound', () => {
    expect(comboOf(ev({ key: 'R', code: 'KeyR', ctrlKey: true, shiftKey: true }))).toBeNull();
    expect(comboOf(ev({ key: 'r', code: 'KeyR', ctrlKey: true }))).toBeNull();
    expect(comboOf(ev({ key: 'r', code: 'KeyR', metaKey: true }))).toBeNull();
    expect(comboOf(ev({ key: '‰', code: 'KeyR', metaKey: true, shiftKey: true, altKey: true }))).toBeNull();
  });

  it('is kept from the terminal, which opens a dialog over it', () => {
    expect(terminalTakesKey(ev({ key: 'R', code: 'KeyR', metaKey: true, shiftKey: true }))).toBe(false);
    expect(terminalTakesKey(ev({ key: 'r', code: 'KeyR', ctrlKey: true }))).toBe(true);
  });

  it('is in the shortcuts help', () => {
    expect(SHORTCUTS.find((s) => s.combo === 'mod+shift+r')?.keys).toBe('⇧⌘R');
  });
});

describe('Review Guide (#207)', () => {
  it('maps ⇧⌘G by physical key', () => {
    expect(comboOf(ev({ key: 'G', code: 'KeyG', metaKey: true, shiftKey: true }))?.combo).toBe('mod+shift+g');
    expect(comboOf(ev({ key: 'I', code: 'KeyG', metaKey: true, shiftKey: true }))?.combo).toBe('mod+shift+g');
  });

  it('leaves Ctrl+G to the terminal, and ⌘G and ⌥⇧⌘G unbound', () => {
    expect(comboOf(ev({ key: 'G', code: 'KeyG', ctrlKey: true, shiftKey: true }))).toBeNull();
    expect(comboOf(ev({ key: 'g', code: 'KeyG', ctrlKey: true }))).toBeNull();
    expect(comboOf(ev({ key: 'g', code: 'KeyG', metaKey: true }))).toBeNull();
    expect(comboOf(ev({ key: '˝', code: 'KeyG', metaKey: true, shiftKey: true, altKey: true }))).toBeNull();
  });

  it('is kept from the terminal, and in the shortcuts help', () => {
    expect(terminalTakesKey(ev({ key: 'G', code: 'KeyG', metaKey: true, shiftKey: true }))).toBe(false);
    expect(terminalTakesKey(ev({ key: 'g', code: 'KeyG', ctrlKey: true }))).toBe(true);
    expect(SHORTCUTS.find((s) => s.combo === 'mod+shift+g')?.keys).toBe('⇧⌘G');
  });
});

describe('Transcript and Files tabs (#256)', () => {
  it('maps ⇧⌘T and ⇧⌘E by physical key', () => {
    expect(comboOf(ev({ key: 'T', code: 'KeyT', metaKey: true, shiftKey: true }))?.combo).toBe('mod+shift+t');
    expect(comboOf(ev({ key: 'E', code: 'KeyE', metaKey: true, shiftKey: true }))?.combo).toBe('mod+shift+e');
    // Another layout's letter on that key is still the key.
    expect(comboOf(ev({ key: 'Y', code: 'KeyT', metaKey: true, shiftKey: true }))?.combo).toBe('mod+shift+t');
  });

  it('leaves Ctrl+Shift+T/E to the terminals, and ⌘E and ⌥⇧⌘T/E unbound', () => {
    expect(comboOf(ev({ key: 'T', code: 'KeyT', ctrlKey: true, shiftKey: true }))).toBeNull();
    expect(comboOf(ev({ key: 'E', code: 'KeyE', ctrlKey: true, shiftKey: true }))).toBeNull();
    expect(comboOf(ev({ key: 'e', code: 'KeyE', metaKey: true }))).toBeNull();
    expect(comboOf(ev({ key: 'ˇ', code: 'KeyT', metaKey: true, shiftKey: true, altKey: true }))).toBeNull();
    expect(comboOf(ev({ key: '´', code: 'KeyE', metaKey: true, shiftKey: true, altKey: true }))).toBeNull();
  });

  it('are kept from the terminal, and in the shortcuts help', () => {
    expect(terminalTakesKey(ev({ key: 'T', code: 'KeyT', metaKey: true, shiftKey: true }))).toBe(false);
    expect(terminalTakesKey(ev({ key: 'E', code: 'KeyE', metaKey: true, shiftKey: true }))).toBe(false);
    expect(SHORTCUTS.find((s) => s.combo === 'mod+shift+t')?.keys).toBe('⇧⌘T');
    expect(SHORTCUTS.find((s) => s.combo === 'mod+shift+e')?.keys).toBe('⇧⌘E');
    expect(SHORTCUTS.find((s) => s.combo === 'guide mod+enter')?.keys).toBe('⌘↩');
  });
});

describe('⌥⌘T, collapse the task list (#266)', () => {
  it('maps by physical key: Option makes `key` "†" on macOS', () => {
    expect(comboOf(ev({ key: '†', code: 'KeyT', metaKey: true, altKey: true }))?.combo).toBe('mod+alt+t');
    // Another layout's letter on that key is still the key.
    expect(comboOf(ev({ key: 'z', code: 'KeyT', metaKey: true, altKey: true }))?.combo).toBe('mod+alt+t');
  });

  it('leaves ⌘T the shell, ⇧⌘T the Transcript, and Control and ⌥⇧⌘T alone', () => {
    expect(comboOf(ev({ key: 't', code: 'KeyT', metaKey: true }))?.combo).toBe('mod+t');
    expect(comboOf(ev({ key: 'T', code: 'KeyT', metaKey: true, shiftKey: true }))?.combo).toBe('mod+shift+t');
    expect(comboOf(ev({ key: 'ˇ', code: 'KeyT', metaKey: true, shiftKey: true, altKey: true }))).toBeNull();
    expect(comboOf(ev({ key: '†', code: 'KeyT', ctrlKey: true, altKey: true }))).toBeNull();
    expect(comboOf(ev({ key: '†', code: 'KeyT', metaKey: true, ctrlKey: true, altKey: true }))).toBeNull();
    expect(comboOf(ev({ key: '†', code: 'KeyT', altKey: true }))).toBeNull();
  });

  it('is kept from the terminals, and in the shortcuts help', () => {
    expect(terminalTakesKey(ev({ key: '†', code: 'KeyT', metaKey: true, altKey: true }))).toBe(false);
    expect(taskTerminalTakesKey(ev({ key: '†', code: 'KeyT', metaKey: true, altKey: true }))).toBe(false);
    expect(SHORTCUTS.find((s) => s.combo === 'mod+alt+t')?.keys).toBe('⌥⌘T');
  });
});

describe('⌥⌘P, pin or unpin the selected task (#469)', () => {
  it('maps by physical key: Option makes `key` "π" on macOS', () => {
    expect(comboOf(ev({ key: 'π', code: 'KeyP', metaKey: true, altKey: true }))?.combo).toBe('mod+alt+p');
    // Another layout's letter on that key is still the key.
    expect(comboOf(ev({ key: 'z', code: 'KeyP', metaKey: true, altKey: true }))?.combo).toBe('mod+alt+p');
  });

  it('leaves ⇧⌘P Push, ⌘P unbound, and Control and ⌥⇧⌘P alone', () => {
    expect(comboOf(ev({ key: 'P', code: 'KeyP', metaKey: true, shiftKey: true }))?.combo).toBe('mod+shift+p');
    expect(comboOf(ev({ key: 'p', code: 'KeyP', metaKey: true }))).toBeNull();
    expect(comboOf(ev({ key: '∏', code: 'KeyP', metaKey: true, shiftKey: true, altKey: true }))).toBeNull();
    expect(comboOf(ev({ key: 'π', code: 'KeyP', ctrlKey: true, altKey: true }))).toBeNull();
    expect(comboOf(ev({ key: 'π', code: 'KeyP', metaKey: true, ctrlKey: true, altKey: true }))).toBeNull();
    expect(comboOf(ev({ key: 'π', code: 'KeyP', altKey: true }))).toBeNull();
  });

  it('is kept from the terminals, and in the shortcuts help', () => {
    expect(terminalTakesKey(ev({ key: 'π', code: 'KeyP', metaKey: true, altKey: true }))).toBe(false);
    expect(taskTerminalTakesKey(ev({ key: 'π', code: 'KeyP', metaKey: true, altKey: true }))).toBe(false);
    // Ctrl+P stays the terminal's previous-command key.
    expect(terminalTakesKey(ev({ key: 'p', code: 'KeyP', ctrlKey: true }))).toBe(true);
    expect(SHORTCUTS.find((s) => s.combo === 'mod+alt+p')?.keys).toBe('⌥⌘P');
  });
});

describe('⇧⌘S, send the waiting comments (#258)', () => {
  it('maps by physical key; leaves ⌘S (Save) and Ctrl+S alone; kept from the terminal; in the help', () => {
    expect(comboOf(ev({ key: 'S', code: 'KeyS', metaKey: true, shiftKey: true }))?.combo).toBe('mod+shift+s');
    expect(comboOf(ev({ key: 's', code: 'KeyS', metaKey: true }))).toBeNull();
    expect(comboOf(ev({ key: 'S', code: 'KeyS', ctrlKey: true, shiftKey: true }))).toBeNull();
    expect(terminalTakesKey(ev({ key: 'S', code: 'KeyS', metaKey: true, shiftKey: true }))).toBe(false);
    expect(SHORTCUTS.find((s) => s.combo === 'mod+shift+s')?.keys).toBe('⇧⌘S');
  });
});

describe('project step', () => {
  it('reads ⇧⌘[ / ⇧⌘] from the physical key', () => {
    // US: Shift turns the brackets into braces.
    expect(comboOf(ev({ key: '{', code: 'BracketLeft', metaKey: true, shiftKey: true }))?.combo).toBe('mod+shift+[');
    expect(comboOf(ev({ key: '}', code: 'BracketRight', metaKey: true, shiftKey: true }))?.combo).toBe('mod+shift+]');
    // Italian: the same physical keys are è / + , shifted é / *.
    expect(comboOf(ev({ key: 'é', code: 'BracketLeft', metaKey: true, shiftKey: true }))?.combo).toBe('mod+shift+[');
    expect(comboOf(ev({ key: '*', code: 'BracketRight', metaKey: true, shiftKey: true }))?.combo).toBe('mod+shift+]');
  });

  it('is Command only, without Alt', () => {
    // Ctrl+[ is Escape in a terminal.
    expect(comboOf(ev({ key: '{', code: 'BracketLeft', ctrlKey: true, shiftKey: true }))).toBeNull();
    expect(comboOf(ev({ key: '”', code: 'BracketLeft', metaKey: true, shiftKey: true, altKey: true }))).toBeNull();
  });

  it('leaves ⌘[ / ⌘] to the task step', () => {
    expect(comboOf(ev({ key: '[', code: 'BracketLeft', metaKey: true }))?.combo).toBe('mod+[');
    expect(comboOf(ev({ key: ']', code: 'BracketRight', metaKey: true }))?.combo).toBe('mod+]');
    // ⇧⌘ on the bracket keys is the project step, whatever `key` says.
    expect(comboOf(ev({ key: '[', code: 'BracketLeft', metaKey: true, shiftKey: true }))?.combo).toBe('mod+shift+[');
  });

  it('still steps tasks on a layout that types the bracket with Shift', () => {
    // The `[` is on another physical key there, so the code check passes it by.
    expect(comboOf(ev({ key: '[', code: 'Digit8', metaKey: true, shiftKey: true }))?.combo).toBe('mod+[');
    expect(comboOf(ev({ key: ']', code: 'Digit9', metaKey: true, shiftKey: true }))?.combo).toBe('mod+]');
  });
});

describe('createDoubleShift', () => {
  it('fires on two bare Shift presses inside the window', () => {
    const d = createDoubleShift();
    expect(d(sh(0))).toBe(false);
    expect(d(sh(DOUBLE_SHIFT_MS - 1))).toBe(true);
  });

  it('does not fire when the presses are too far apart', () => {
    const d = createDoubleShift();
    d(sh(0));
    expect(d(sh(DOUBLE_SHIFT_MS + 1))).toBe(false);
    // ...but that second press starts a new pair.
    expect(d(sh(DOUBLE_SHIFT_MS + 100))).toBe(true);
  });

  it('any other key in between resets it -- typing capitals is not a gesture', () => {
    const d = createDoubleShift();
    d(sh(0));
    d(key('H', 40));
    expect(d(sh(120))).toBe(false);
  });

  it('ignores auto-repeat from a held Shift', () => {
    const d = createDoubleShift();
    d(sh(0));
    expect(d(sh(30, { repeat: true }))).toBe(false);
    expect(d(sh(60, { repeat: true }))).toBe(false);
  });

  it('Shift with another modifier is a chord, not half a gesture', () => {
    const d = createDoubleShift();
    d(sh(0));
    expect(d(sh(50, { metaKey: true }))).toBe(false);
    expect(d(sh(100))).toBe(false);
  });

  it('resets after firing, so a triple press fires once', () => {
    const d = createDoubleShift();
    d(sh(0));
    expect(d(sh(100))).toBe(true);
    expect(d(sh(200))).toBe(false);
  });
});

describe('⌘↑ / ⌘↓, previous and next task (#398)', () => {
  const up = (mods: Partial<KeyboardEvent> = {}) => ev({ key: 'ArrowUp', code: 'ArrowUp', metaKey: true, ...mods });
  const down = (mods: Partial<KeyboardEvent> = {}) => ev({ key: 'ArrowDown', code: 'ArrowDown', metaKey: true, ...mods });
  // The webview's user agent decides the platform; these run as on a Mac.
  beforeEach(() => vi.stubGlobal('navigator', { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' }));
  afterEach(() => vi.unstubAllGlobals());

  it('maps ⌘↑ and ⌘↓ on macOS', () => {
    expect(comboOf(up(), 'macos')?.combo).toBe('mod+arrowup');
    expect(comboOf(down(), 'macos')?.combo).toBe('mod+arrowdown');
  });

  it('is nothing off a Mac, where the Windows key is Meta and Ctrl+↑/↓ belong to others', () => {
    expect(comboOf(up(), 'linux')).toBeNull();
    expect(comboOf(down(), 'other')).toBeNull();
    expect(comboOf(down({ metaKey: false, ctrlKey: true }), 'linux')).toBeNull();
  });

  it('is Command only, without Shift or Option', () => {
    // Ctrl+↑/↓: Claude Code's own keys in the task terminal, CodeMirror's page up/down.
    expect(comboOf(up({ metaKey: false, ctrlKey: true }))).toBeNull();
    expect(comboOf(down({ metaKey: false, ctrlKey: true }))).toBeNull();
    expect(comboOf(down({ ctrlKey: true }))).toBeNull();
    // ⇧⌘↑/↓ select to the start or end of a field.
    expect(comboOf(up({ shiftKey: true }))).toBeNull();
    expect(comboOf(down({ shiftKey: true }))).toBeNull();
    // ⌥⌘↓ is the transcript's Jump to the Latest Message and the editor's Next Changed File.
    expect(comboOf(up({ altKey: true }))).toBeNull();
    expect(comboOf(down({ altKey: true }))).toBeNull();
    // A bare arrow is the lists' own.
    expect(comboOf(down({ metaKey: false }))).toBeNull();
  });

  it('is taken from the task terminal (Claude Code binds neither), and left to the shell drawer', () => {
    expect(taskTerminalTakesKey(up())).toBe(false);
    expect(taskTerminalTakesKey(down())).toBe(false);
    // Claude Code keeps Ctrl+↑/↓ and the arrows themselves.
    expect(taskTerminalTakesKey(up({ metaKey: false, ctrlKey: true }))).toBe(true);
    expect(taskTerminalTakesKey(down({ metaKey: false }))).toBe(true);
    expect(taskTerminalTakesKey(down({ metaKey: false, altKey: true }))).toBe(true);
    expect(terminalTakesKey(up())).toBe(true);
    expect(terminalTakesKey(down())).toBe(true);
  });

  it('is in the shortcuts help beside ⌘[ / ⌘], and Jump to the Latest Message is ⌥⌘↓', () => {
    const at = (combo: string) => SHORTCUTS.findIndex((s) => s.combo === combo);
    expect(SHORTCUTS[at('mod+arrowup')]?.keys).toBe('⌘↑');
    expect(SHORTCUTS[at('mod+arrowdown')]?.keys).toBe('⌘↓');
    expect(at('mod+arrowup')).toBe(at('mod+]') + 1);
    expect(SHORTCUTS.find((s) => s.description.startsWith('Transcript: Jump to the Latest'))?.keys).toBe('⌥⌘↓');
    expect(SHORTCUTS.filter((s) => s.keys === '⌘↓')).toHaveLength(1);
  });
});

describe('terminalTakesKey', () => {
  it('keeps the project jump from the terminal, and leaves everything else to it', () => {
    expect(terminalTakesKey(ev({ key: '¡', code: 'Digit1', altKey: true }))).toBe(false);
    expect(terminalTakesKey(ev({ key: 'b', code: 'KeyB', altKey: true }))).toBe(true);
    expect(terminalTakesKey(ev({ key: '1', code: 'Digit1', metaKey: true }))).toBe(true);
  });

  it('keeps the project step from the terminal, and leaves it the task step', () => {
    expect(terminalTakesKey(ev({ key: '{', code: 'BracketLeft', metaKey: true, shiftKey: true }))).toBe(false);
    expect(terminalTakesKey(ev({ key: '}', code: 'BracketRight', metaKey: true, shiftKey: true }))).toBe(false);
    expect(terminalTakesKey(ev({ key: '[', code: 'BracketLeft', metaKey: true }))).toBe(true);
    expect(terminalTakesKey(ev({ key: '{', code: 'BracketLeft', ctrlKey: true, shiftKey: true }))).toBe(true);
  });
});

describe('editor keys', () => {
  it('none of them is also an app combo, so one key never does two things', () => {
    // ⇧⌘D, ⇧⌘C, ⌥⇧⌘C (editorKeys.ts) and ⌥⌘M (the editor's CodeMirror keymap).
    expect(comboOf(ev({ key: 'D', code: 'KeyD', metaKey: true, shiftKey: true }))).toBeNull();
    expect(comboOf(ev({ key: 'C', code: 'KeyC', metaKey: true, shiftKey: true }))).toBeNull();
    expect(comboOf(ev({ key: 'Ç', code: 'KeyC', metaKey: true, shiftKey: true, altKey: true }))).toBeNull();
    expect(comboOf(ev({ key: 'µ', code: 'KeyM', metaKey: true, altKey: true }))).toBeNull();
  });

  it('lists each editor key once, and the old ⌥⌘C not at all', () => {
    const keys = SHORTCUTS.filter((s) => s.combo.startsWith('editor ')).map((s) => s.keys);
    expect(keys).toEqual(expect.arrayContaining(['⇧⌘D', '⇧⌘C', '⌥⇧⌘C', '⌥⌘M']));
    expect(new Set(keys).size).toBe(keys.length);
    expect(SHORTCUTS.some((s) => s.keys === '⌥⌘C')).toBe(false);
  });
});

describe('⇧⌘C: Comment in the transcript, Copy Full Path in the Editor (#456)', () => {
  it('lists both, each with its scope, and ⌘\' not at all', () => {
    const c = SHORTCUTS.filter((s) => s.keys === '⇧⌘C');
    expect(c.map((s) => [s.combo, s.description])).toEqual([
      ['editor mod+shift+c', 'In the Editor: Copy Full Path'],
      ['transcript mod+shift+c', 'Transcript: Comment on the Selected Text (inside one message)'],
    ]);
    expect(SHORTCUTS.some((s) => s.keys.includes("'"))).toBe(false);
  });

  it('is no app-wide combo, so only the two panes that own it hear it', () => {
    expect(comboOf(ev({ key: 'C', code: 'KeyC', metaKey: true, shiftKey: true }))).toBeNull();
    expect(comboOf(ev({ key: 'J', code: 'KeyC', metaKey: true, shiftKey: true }))).toBeNull();
  });
});

describe('⌘F and ⇧⌘F in the Review Guide (#413)', () => {
  it('are documented, ⌘F is the task filter app-wide (#493), and ⇧⌘F stays Find in Files outside the guide', () => {
    expect(SHORTCUTS.find((s) => s.combo === 'guide mod+f')?.keys).toBe('⌘F');
    expect(SHORTCUTS.find((s) => s.combo === 'guide mod+shift+f')?.keys).toBe('⇧⌘F');
    expect(comboOf(ev({ key: 'f', code: 'KeyF', metaKey: true }))?.combo).toBe('mod+f');
    expect(comboOf(ev({ key: 'F', code: 'KeyF', metaKey: true, shiftKey: true }))?.combo).toBe('mod+shift+f');
  });
});
