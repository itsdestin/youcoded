// @vitest-environment jsdom
// Dropping a file on the terminal (components/terminal-file-drop.ts).
import { describe, it, expect, vi, afterEach } from 'vitest';
import { terminalFileDrop, typedPath } from '../src/renderer/components/terminal-file-drop';

afterEach(() => { delete (window as any).claude; });

const drag = (files: Array<{ path: string }>) => ({ preventDefault: vi.fn(), dataTransfer: { types: ['Files'], files } }) as any;

describe('a file dropped on the terminal', () => {
  it('types its path, quoted where a shell would split it', () => {
    (window as any).claude = { dialog: { pathForFile: (f: { path: string }) => f.path } };
    const paste = vi.fn();
    const e = drag([{ path: '/home/sam/shot.png' }, { path: "/home/sam/Sam's notes.txt" }, { path: '/tmp/bad\nname' }]);
    terminalFileDrop(paste).onDrop(e);
    expect(e.preventDefault).toHaveBeenCalled();
    expect(paste).toHaveBeenCalledWith("/home/sam/shot.png '/home/sam/Sam'\\''s notes.txt' ");
  });

  it('in a remote browser is refused quietly, so the browser does not open the file over the app', () => {
    const paste = vi.fn();
    const e = drag([{ path: 'x' }]);
    const handlers = terminalFileDrop(paste);
    handlers.onDragOver(e);
    handlers.onDrop(e);
    expect(e.preventDefault).toHaveBeenCalledTimes(2);
    expect(paste).not.toHaveBeenCalled();
  });

  it('on Windows uses quotes the shell will not expand', () => {
    expect(typedPath('C:\\Users\\Sam\\a b.txt', true)).toBe('"C:\\Users\\Sam\\a b.txt"');
    expect(typedPath('C:\\x\\$(calc).txt', true)).toBe("'C:\\x\\$(calc).txt'");
  });

  it('quotes a backslash in a Mac or Linux file name, which a shell would swallow', () => {
    expect(typedPath('/home/sam/a\\b.txt', false)).toBe("'/home/sam/a\\b.txt'");
  });
});
