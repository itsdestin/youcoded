// Terminal clipboard keys. Returning false from attachCustomKeyEventHandler does not
// preventDefault, so Ctrl+V also fired xterm's native paste and pasted twice.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createTerminalKeyHandler, type ClipboardTerminal } from '../src/renderer/components/terminal-key-handler';

function fakeTerminal(selection = '') {
  let selected = selection;
  return {
    hasSelection: () => selected.length > 0,
    getSelection: () => selected,
    clearSelection: () => { selected = ''; },
    paste: vi.fn<(text: string) => void>(),
    input: vi.fn<(data: string) => void>(),
  } satisfies ClipboardTerminal;
}

function keyEvent(key: string, opts: Partial<KeyboardEvent> = {}) {
  return {
    type: 'keydown',
    key,
    ctrlKey: true,
    metaKey: false,
    shiftKey: false,
    altKey: false,
    preventDefault: vi.fn(),
    ...opts,
  } as unknown as KeyboardEvent & { preventDefault: ReturnType<typeof vi.fn> };
}

const clipboard = {
  readText: vi.fn(),
  writeText: vi.fn(),
  read: vi.fn(),
};

beforeEach(() => {
  clipboard.readText.mockReset().mockResolvedValue('clip-text');
  clipboard.writeText.mockReset().mockResolvedValue(undefined);
  clipboard.read.mockReset().mockResolvedValue([]);
  vi.stubGlobal('navigator', { clipboard });
});

describe('createTerminalKeyHandler', () => {
  it('Ctrl+V prevents the native paste and pastes exactly once via terminal.paste', async () => {
    const term = fakeTerminal();
    const handler = createTerminalKeyHandler(term);
    const e = keyEvent('v');

    expect(handler(e)).toBe(false);
    // preventDefault is what stops Chromium's native paste event from ALSO
    // delivering the clipboard into xterm's textarea (the double-paste bug).
    expect(e.preventDefault).toHaveBeenCalled();

    await Promise.resolve(); // let the clipboard read settle
    await Promise.resolve();
    expect(term.paste).toHaveBeenCalledTimes(1);
    expect(term.paste).toHaveBeenCalledWith('clip-text');
  });

  it('Ctrl+V with an empty clipboard pastes nothing', async () => {
    clipboard.readText.mockResolvedValue('');
    const term = fakeTerminal();
    const handler = createTerminalKeyHandler(term);

    expect(handler(keyEvent('v'))).toBe(false);
    await Promise.resolve();
    await Promise.resolve();
    expect(term.paste).not.toHaveBeenCalled();
  });

  it('Ctrl+V on a page with no clipboard reading (remote, plain http) leaves the browser to paste', () => {
    vi.stubGlobal('navigator', {});
    const term = fakeTerminal();
    const e = keyEvent('v');
    // false: xterm sends no control code; no preventDefault: the native paste event still fires.
    expect(createTerminalKeyHandler(term)(e)).toBe(false);
    expect(e.preventDefault).not.toHaveBeenCalled();
  });

  it('on a Russian layout Ctrl+C still copies and Ctrl+V still pastes', async () => {
    const term = fakeTerminal('selected text');
    const handler = createTerminalKeyHandler(term);
    expect(handler(keyEvent('с', { code: 'KeyC' }))).toBe(false);
    expect(clipboard.writeText).toHaveBeenCalledWith('selected text');
    expect(handler(keyEvent('м', { code: 'KeyV' }))).toBe(false);
    await vi.waitFor(() => expect(term.paste).toHaveBeenCalledWith('clip-text'));
  });

  it('Ctrl+Shift+C copies the highlight, and without one is left alone', () => {
    const term = fakeTerminal('selected text');
    const handler = createTerminalKeyHandler(term);
    const e = keyEvent('C', { shiftKey: true });
    expect(handler(e)).toBe(false);
    expect(e.preventDefault).toHaveBeenCalled();
    expect(clipboard.writeText).toHaveBeenCalledWith('selected text');
    expect(createTerminalKeyHandler(fakeTerminal())(keyEvent('C', { shiftKey: true }))).toBe(true);
  });

  it('Ctrl+C with a selection copies and blocks xterm handling', () => {
    const term = fakeTerminal('selected text');
    const handler = createTerminalKeyHandler(term);

    expect(handler(keyEvent('c'))).toBe(false);
    expect(clipboard.writeText).toHaveBeenCalledWith('selected text');
  });

  it('after copying, the next Ctrl+C interrupts', async () => {
    const term = fakeTerminal('selected text');
    const handler = createTerminalKeyHandler(term);
    expect(handler(keyEvent('c'))).toBe(false);
    await vi.waitFor(() => expect(term.hasSelection()).toBe(false));
    expect(handler(keyEvent('c'))).toBe(true);
  });

  it('keeps the highlight when the copy failed', async () => {
    clipboard.writeText.mockRejectedValue(new Error('denied'));
    const term = fakeTerminal('selected text');
    createTerminalKeyHandler(term)(keyEvent('c'));
    await Promise.resolve();
    await Promise.resolve();
    expect(term.hasSelection()).toBe(true);
  });

  it('Ctrl+V with only a picture on the clipboard passes the key on to the program', async () => {
    clipboard.readText.mockResolvedValue('');
    clipboard.read.mockResolvedValue([{ types: ['image/png'] }]);
    const term = fakeTerminal();
    createTerminalKeyHandler(term)(keyEvent('v'));
    await vi.waitFor(() => expect(term.input).toHaveBeenCalledWith('\x16'));
    expect(term.paste).not.toHaveBeenCalled();
  });

  it('on Windows the picture key is Alt+V, the one Claude Code listens for there', async () => {
    vi.stubGlobal('navigator', { clipboard, platform: 'Win32' });
    clipboard.readText.mockResolvedValue('');
    clipboard.read.mockResolvedValue([{ types: ['image/png'] }]);
    const term = fakeTerminal();
    createTerminalKeyHandler(term)(keyEvent('v'));
    await vi.waitFor(() => expect(term.input).toHaveBeenCalledWith('\x1bv'));
  });

  it('Ctrl+V sends nothing when there is neither text nor a picture', async () => {
    clipboard.readText.mockResolvedValue('');
    const term = fakeTerminal();
    createTerminalKeyHandler(term)(keyEvent('v'));
    await vi.waitFor(() => expect(clipboard.read).toHaveBeenCalled());
    expect(term.input).not.toHaveBeenCalled();
  });

  it('Ctrl+C without a selection falls through (SIGINT still works)', () => {
    const term = fakeTerminal('');
    const handler = createTerminalKeyHandler(term);
    expect(handler(keyEvent('c'))).toBe(true);
  });

  it('ignores non-keydown events and modified/unmodified keys', () => {
    const term = fakeTerminal();
    const handler = createTerminalKeyHandler(term);
    expect(handler(keyEvent('v', { type: 'keyup' } as any))).toBe(true);
    expect(handler(keyEvent('v', { shiftKey: true }))).toBe(true);
    expect(handler(keyEvent('v', { ctrlKey: false }))).toBe(true);
    expect(term.paste).not.toHaveBeenCalled();
  });
});
