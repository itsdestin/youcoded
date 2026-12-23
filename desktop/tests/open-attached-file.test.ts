// A file chip whose file lives on another of the person's devices: the copy this computer holds is opened with the system's opener, from a chat that moved here, a watched
// chat and a saved chat being read. Without a copy, each looks as it did.
import { describe, expect, it, vi } from 'vitest';
import { DESKTOP_WINDOW_CAPABILITIES, REMOTE_SCREEN_CAPABILITIES } from '../src/shared/capabilities';
import { attachedFile, showAttachedFile } from '../src/renderer/state/attached-file-store';
import { openFilepath } from '../src/renderer/hooks/useOpenFilepath';
import type { ArtifactState } from '../src/renderer/state/artifact-tracker';
import type { ArtifactAction } from '../src/renderer/state/artifact-actions';

const watched = vi.hoisted(() => ({ ids: new Set<string>() }));
vi.mock('../src/renderer/state/watch-state', async (orig) => ({ ...(await orig<typeof import('../src/renderer/state/watch-state')>()), isWatchedChat: (id: string) => watched.ids.has(id) }));

function setup(answer: object, cwd?: string, capabilities = DESKTOP_WINDOW_CAPABILITIES) {
  const openPath = vi.fn(async () => ''); const appendVersion = vi.fn();
  (globalThis as any).window = { ...(globalThis as any).window, claude: { capabilities, shell: { openPath }, artifacts: { resolvePath: vi.fn(async () => answer), appendVersion } } };
  const dispatched: ArtifactAction[] = [];
  const ctx = { state: { sessionArtifacts: {}, sessionCwd: cwd ? { s1: cwd } : {} } as unknown as ArtifactState, dispatch: (a: ArtifactAction) => dispatched.push(a) };
  return { ctx, openPath, appendVersion, types: () => dispatched.map((a) => a.type) };
}
const copy = { ok: false, error: 'outside-project', copy: '/mesh/copy/shot.png', use: true };

describe('a file attached on another device', () => {
  it('opens its copy in a chat that runs here, and records nothing', async () => {
    const t = setup(copy, '/proj');
    await openFilepath(t.ctx, 's1', '/tmp/other/shot.png');
    expect(t.openPath).toHaveBeenCalledWith('/mesh/copy/shot.png');
    expect(t.appendVersion).not.toHaveBeenCalled();
    expect(t.types()).not.toContain('PILL_RESOLVE_FAILED');
  });
  it('opens its copy in a watched chat and in a saved chat with no folder', async () => {
    for (const isWatched of [true, false]) {
      watched.ids = new Set(isWatched ? ['s1'] : []);
      const t = setup(copy);
      await openFilepath(t.ctx, 's1', '/tmp/other/shot.png');
      expect(t.openPath).toHaveBeenCalledWith('/mesh/copy/shot.png');
      expect(t.types()).not.toContain('PILL_RESOLVE_FAILED');
    }
    watched.ids = new Set();
  });
  it('a phone or browser, which has no app to open it with, shows the copy in the app\'s own viewer', async () => {
    const t = setup(copy, '/proj', REMOTE_SCREEN_CAPABILITIES);
    await openFilepath(t.ctx, 's1', '/tmp/other/shot.png', { at: 1 });
    expect(attachedFile()).toEqual({ path: '/mesh/copy/shot.png', name: 'shot.png' });
    expect(t.openPath).not.toHaveBeenCalled();
    showAttachedFile(null);
  });
  it('a copy still on its way is waited for with the busy look, then opened', async () => {
    const t = setup(copy, '/proj');
    (window.claude as any).artifacts.resolvePath.mockResolvedValueOnce({ arriving: true });
    await openFilepath(t.ctx, 's1', '/tmp/other/shot.png', { at: 1 });
    expect(t.openPath).toHaveBeenCalledWith('/mesh/copy/shot.png');
    expect(t.types()).toEqual(['DRAWER_OPENED', 'PILL_ERROR_CLEARED', 'PILL_RESOLVE_STARTED', 'PILL_ERROR_CLEARED']);
  });
  it('a saved chat says its wait and its failure in the file popup, having no files panel', async () => {
    const t = setup({ ok: false, error: 'not-found' }, undefined, REMOTE_SCREEN_CAPABILITIES);
    const resolvePath = (window.claude as any).artifacts.resolvePath;
    let shownWhileWaiting: unknown;
    resolvePath.mockResolvedValueOnce({ arriving: true }).mockImplementationOnce(async () => { shownWhileWaiting = attachedFile(); return copy; });
    await openFilepath(t.ctx, 'preview:abc', '/tmp/other/shot.png', { at: 1 });
    expect(shownWhileWaiting).toEqual({ name: 'shot.png' });
    expect(attachedFile()).toEqual({ name: 'shot.png', path: '/mesh/copy/shot.png' });
    await openFilepath(t.ctx, 'preview:abc', '/tmp/other/shot.png', { at: 1 });
    expect(attachedFile()).toMatchObject({ name: 'shot.png', error: 'Couldn’t open shot.png.' });
    showAttachedFile(null);
  });
  it('with no copy, a watched chat says what it said before', async () => {
    watched.ids = new Set(['s1']);
    const t = setup({ ok: false, error: 'bad-request' });
    await openFilepath(t.ctx, 's1', '/tmp/other/shot.png');
    expect(t.openPath).not.toHaveBeenCalled();
    expect(t.types()).toEqual(['DRAWER_OPENED']);
    watched.ids = new Set();
  });
  it('a message\'s own chip asks for the version of that message, and opens the file itself when it is unchanged', async () => {
    const t = setup(copy, '/proj');
    await openFilepath(t.ctx, 's1', '/tmp/other/shot.png', { at: 1234 });
    expect((window.claude as any).artifacts.resolvePath).toHaveBeenCalledWith('/proj', '/tmp/other/shot.png', 's1', 1234);
    expect(t.openPath).toHaveBeenCalledWith('/mesh/copy/shot.png');
    expect(t.types()).toEqual([]);
    const same = setup({ ok: true, artifact: { id: 'a1' }, copy: '/mesh/copy/shot.png', use: false }, '/proj');
    await openFilepath(same.ctx, 's1', '/proj/shot.png', { at: 1234 });
    expect(same.openPath).not.toHaveBeenCalled();
    expect(same.types()).toContain('SESSION_ARTIFACT_UPSERTED');
  });
});
