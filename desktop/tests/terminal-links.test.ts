// @vitest-environment jsdom
// Addresses printed in the terminal open with a click (components/terminal-links.ts).
import { describe, it, expect, vi } from 'vitest';
import { Terminal } from '@xterm/headless';
import { attachTerminalLinks, linksOnLine, openTerminalLink } from '../src/renderer/components/terminal-links';

async function screen(text: string, cols = 40) {
  const t = new Terminal({ cols, rows: 6, allowProposedApi: true });
  await new Promise<void>((r) => t.write(text, r));
  return t.buffer.active as unknown as Parameters<typeof linksOnLine>[0];
}

describe('links in the terminal', () => {
  it('finds an address and leaves the sentence\'s punctuation out', async () => {
    const b = await screen('Open (http://localhost:3000/a). Then');
    expect(linksOnLine(b, 1)).toEqual([{ text: 'http://localhost:3000/a', range: { start: { x: 7, y: 1 }, end: { x: 29, y: 1 } } }]);
  });

  it('follows an address that wrapped onto the next row, from either row', async () => {
    const url = 'https://example.com/signin?code=abcdefghijklmnopqrstuvwxyz';
    const b = await screen(url);
    for (const y of [1, 2]) expect(linksOnLine(b, y)).toEqual([{ text: url, range: { start: { x: 1, y: 1 }, end: { x: url.length - 40, y: 2 } } }]);
    expect(linksOnLine(b, 3)).toEqual([]);
  });

  it('counts the two columns of a wide character before it', async () => {
    const b = await screen('漢 https://example.com');
    expect(linksOnLine(b, 1)[0].range.start).toEqual({ x: 4, y: 1 });
  });

  it('shows where a marked link really goes while the pointer is on it', () => {
    const element = document.createElement('div');
    const terminal = { options: {} as any, element };
    attachTerminalLinks(terminal as any);
    terminal.options.linkHandler.hover({}, 'https://elsewhere.example/', {});
    expect(element.title).toBe('https://elsewhere.example/');
    terminal.options.linkHandler.leave({}, 'https://elsewhere.example/', {});
    expect(element.hasAttribute('title')).toBe(false);
  });

  it('opens web and mail addresses and nothing else', () => {
    const openExternal = vi.fn();
    (window as any).claude = { shell: { openExternal } };
    openTerminalLink('https://example.com');
    openTerminalLink('mailto:a@example.com');
    openTerminalLink('file:///etc/passwd');
    openTerminalLink('vscode://open');
    expect(openExternal.mock.calls).toEqual([['https://example.com'], ['mailto:a@example.com']]);
  });
});
