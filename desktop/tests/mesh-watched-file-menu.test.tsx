// @vitest-environment jsdom
// H4: right-click on a file chip in a chat another device runs offers only Copy: Open file and View in folder would act on THIS device's path, which is a different file (or none).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildContextMenu } from '../src/renderer/components/context-menu/build-menu';
import { applyWatchState, resetWatchStates } from '../src/renderer/state/watch-state';

vi.mock('../src/renderer/platform', async (orig) => { const m = await orig<typeof import('../src/renderer/platform')>(); return { ...m, getCapabilities: () => ({ ...m.getCapabilities(), openInOs: true }) }; });
afterEach(() => { document.body.innerHTML = ''; resetWatchStates(); });
const chip = (session: string) => {
  const host = document.createElement('div'); host.className = 'chat-scroll'; host.setAttribute('data-chat-session-id', session);
  const el = document.createElement('span'); el.setAttribute('data-file-path', '/home/someone/project/notes.md'); host.appendChild(el); document.body.appendChild(host);
  return el;
};
const ids = (el: HTMLElement) => (buildContextMenu(el) ?? []).flatMap((e) => ('id' in e ? [e.id] : []));

describe('the file chip menu', () => {
  it('a chat this device runs: Open file and View in folder are there (the check is real, not vacuous)', () => {
    expect(ids(chip('local-1'))).toEqual(expect.arrayContaining(['open-file', 'reveal', 'copy-name', 'copy-path']));
  });
  it('a chat another device runs: only the copies', () => {
    applyWatchState({ sessionId: 'watched-1', hostDevice: 'hostdev', version: 'v1', state: 'live' });
    const got = ids(chip('watched-1'));
    expect(got).toEqual(['copy-name', 'copy-path']);
  });
  it('Open file and View in folder send the chat the chip belongs to, so main can tell whose file it is', async () => {
    const openPath = vi.fn(async () => ''); const showItemInFolder = vi.fn();
    (window as any).claude = { shell: { openPath, showItemInFolder } };
    const items = buildContextMenu(chip('local-1')) ?? [];
    for (const id of ['open-file', 'reveal']) await (items.find((e) => 'id' in e && e.id === id) as { run: () => unknown }).run();
    expect(openPath).toHaveBeenCalledWith('/home/someone/project/notes.md', 'local-1');
    expect(showItemInFolder).toHaveBeenCalledWith('/home/someone/project/notes.md', 'local-1');
  });
});
