// @vitest-environment jsdom
// H4: right-click on a file chip in a chat another device runs offers only Copy: Open file and View in folder would act on THIS device's path, which is a different file (or none).
import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildContextMenu } from '../src/renderer/components/context-menu/build-menu';
import { setChatCopyFolder } from '../src/renderer/utils/chat-shell';
import { openFilepath } from '../src/renderer/hooks/useOpenFilepath';
import { initialArtifactState } from '../src/renderer/state/artifact-tracker';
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

describe('when this device has a copy of the watched chat’s project', () => {
  const watched = () => { applyWatchState({ sessionId: 'watched-1', hostDevice: 'hostdev', version: 'v1', state: 'live', chatId: 'native:c1' }); setChatCopyFolder('watched-1', '/home/me/project'); };
  afterEach(() => setChatCopyFolder('watched-1', null));
  const run = async (id: string) => { await (ids_(chip('watched-1')).find((e) => 'id' in e && e.id === id) as { run: () => Promise<unknown> }).run(); };
  const ids_ = (el: HTMLElement) => buildContextMenu(el) ?? [];
  const wire = (files: unknown[]) => {
    const c = { openPath: vi.fn(async () => ''), showItemInFolder: vi.fn(), watchedFiles: vi.fn(async () => ({ ok: true, folder: '/home/me/project', files })) };
    (window as any).claude = { shell: { openPath: c.openPath, showItemInFolder: c.showItemInFolder }, mesh: { watchedFiles: c.watchedFiles } };
    return c;
  };
  it('Open file and View in folder act on the copy here, not on the other device’s path', async () => {
    watched();
    expect(ids(chip('watched-1'))).toEqual(expect.arrayContaining(['open-file', 'reveal']));
    const c = wire([{ path: '/home/someone/project/notes.md', here: '/home/me/project/notes.md' }]);
    await run('open-file'); await run('reveal');
    expect(c.watchedFiles).toHaveBeenCalledWith({ chatId: 'native:c1', paths: ['/home/someone/project/notes.md'] });
    expect(c.openPath).toHaveBeenCalledWith('/home/me/project/notes.md', undefined);
    expect(c.showItemInFolder).toHaveBeenCalledWith('/home/me/project/notes.md', undefined);
  });
  it('a left click shows the copy here in the side panel, as in a local chat', async () => {
    applyWatchState({ sessionId: 'watched-1', hostDevice: 'hostdev', version: 'v1', state: 'live', chatId: 'native:c1' });
    const c = wire([{ path: '/home/someone/project/notes.md', here: '/home/me/project/notes.md' }]);
    const record = { id: 'notes.md', path: 'notes.md', kind: 'internal', absolutePath: null, versions: [], comments: [], tags: [] };
    const appendVersion = vi.fn(async () => ({})); const listSession = vi.fn(async () => ({ ok: true, artifacts: [record] }));
    (window as any).claude.artifacts = { appendVersion, listSession };
    const sent: Array<{ type: string; artifactId?: string }> = [];
    await openFilepath({ state: { ...initialArtifactState }, dispatch: (a: never) => sent.push(a) } as never, 'watched-1', '/home/someone/project/notes.md');
    expect(appendVersion).toHaveBeenCalledWith('/home/me/project', 'watched-1', expect.anything());
    expect(sent.map((a) => a.type)).toContain('DRAWER_OPENED');
    expect(sent.find((a) => a.type === 'ACTIVE_ARTIFACT_SET')?.artifactId).toBe('notes.md');
    expect(c.openPath).not.toHaveBeenCalled();
  });
  it('a file the copy does not hold opens nothing and says so', async () => {
    watched();
    const heard: string[] = [];
    window.addEventListener('youcoded:notice', (e) => heard.push((e as CustomEvent).detail.message));
    for (const files of [[], [{ path: '/x', here: '/home/me/project/notes.md', missing: true }]]) {
      const c = wire(files);
      await run('open-file');
      expect(c.openPath).not.toHaveBeenCalled();
    }
    expect(heard).toEqual(["That file isn't on this device.", "That file isn't on this device."]);
  });
});

describe('a plain click on a file link in a watched chat', () => {
  afterEach(() => setChatCopyFolder('watched-1', null));
  const click = async (answer: unknown) => {
    applyWatchState({ sessionId: 'watched-1', hostDevice: 'hostdev', version: 'v1', state: 'live', chatId: 'native:c1' });
    const openPath = vi.fn(async () => ''); const dispatched: Array<{ type: string }> = [];
    (window as any).claude = { shell: { openPath }, mesh: { watchedFiles: vi.fn(async () => answer) } };
    await openFilepath({ state: { ...initialArtifactState }, dispatch: (a: any) => dispatched.push(a) } as never, 'watched-1', '/home/someone/project/notes.md');
    return { openPath, dispatched: dispatched.map((a) => a.type) };
  };
  it('with no copy of the project here, opens the files panel as before; with the file missing from the copy, opens nothing', async () => {
    const none = await click({ ok: false });
    expect(none.openPath).not.toHaveBeenCalled();
    expect(none.dispatched).toEqual(['DRAWER_OPENED']);
    const missing = await click({ ok: true, folder: '/home/me/project', files: [] });
    expect(missing.openPath).not.toHaveBeenCalled();
    expect(missing.dispatched).toEqual([]);
  });
});
