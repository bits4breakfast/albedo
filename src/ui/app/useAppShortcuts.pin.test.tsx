// @vitest-environment jsdom
/**
 * ⌥⌘P pins or unpins the selected task (#469), through the app's real
 * shortcut table: from `code` (Option makes `key` "π"), live in a text
 * field, once per press, never while an input method composes or over a
 * dialog, and nothing without a selection.
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';
import type { Task } from '../../types';

vi.mock('../zoom', () => ({ applyZoom: async () => {}, stepZoom: (z: number) => z, storedZoom: () => 1 }));

const { default: useAppShortcuts } = await import('./useAppShortcuts');

const task = { id: 7, title: 'Lantern', pinnedPosition: null } as unknown as Task;

function Shell({ selected, togglePin }: { selected: Task | null; togglePin: (t: Task) => void }) {
  useAppShortcuts({
    readingTabs: ['transcript'] as never,
    activeTab: 'transcript' as never,
    setRightTab: () => {},
    toggleQuickOpen: () => {},
    toggleFind: () => {},
    selected,
    setMode: () => {},
    remoteItem: null,
    setRemoteConfirmFor: () => {},
    projectView: false,
    filesColumnShown: false,
    setShellOpen: () => {},
    setShortcutsOpen: () => {},
    showTabs: false,
    tabs: [],
    switchTab: () => {},
    activeProjectTab: null as never,
    setTaskListCollapsed: () => {},
    editorShowing: false,
    setRenaming: () => {},
    togglePin,
  });
  return <textarea aria-label="Message" />;
}

const optCmdP = (init: Partial<KeyboardEventInit> = {}) => ({ key: 'π', code: 'KeyP', metaKey: true, altKey: true, ...init });

afterEach(() => {
  cleanup();
  document.body.innerHTML = '';
});

describe('⌥⌘P (#469)', () => {
  it('toggles the selected task’s pin, from a text field too, and prevents the key', () => {
    const togglePin = vi.fn();
    const { getByLabelText } = render(<Shell selected={task} togglePin={togglePin} />);
    const box = getByLabelText('Message');
    const notPrevented = fireEvent.keyDown(box, optCmdP());
    expect(notPrevented).toBe(false);
    expect(togglePin).toHaveBeenCalledWith(task);
  });

  it('once per press: an auto-repeat does nothing', () => {
    const togglePin = vi.fn();
    render(<Shell selected={task} togglePin={togglePin} />);
    fireEvent.keyDown(window, optCmdP());
    fireEvent.keyDown(window, optCmdP({ repeat: true }));
    fireEvent.keyDown(window, optCmdP({ repeat: true }));
    expect(togglePin).toHaveBeenCalledTimes(1);
  });

  it('not while an input method composes, nor over a dialog, nor with nothing selected', () => {
    const togglePin = vi.fn();
    const { rerender } = render(<Shell selected={task} togglePin={togglePin} />);
    fireEvent.keyDown(window, optCmdP({ isComposing: true }));
    const dialog = document.createElement('div');
    dialog.setAttribute('aria-modal', 'true');
    document.body.appendChild(dialog);
    fireEvent.keyDown(window, optCmdP());
    dialog.remove();
    rerender(<Shell selected={null} togglePin={togglePin} />);
    fireEvent.keyDown(window, optCmdP());
    expect(togglePin).not.toHaveBeenCalled();
  });

  it('leaves ⇧⌘P (Push) and Ctrl+Option+P alone', () => {
    const togglePin = vi.fn();
    render(<Shell selected={task} togglePin={togglePin} />);
    fireEvent.keyDown(window, { key: 'P', code: 'KeyP', metaKey: true, shiftKey: true });
    fireEvent.keyDown(window, { key: 'π', code: 'KeyP', ctrlKey: true, altKey: true });
    expect(togglePin).not.toHaveBeenCalled();
  });
});
