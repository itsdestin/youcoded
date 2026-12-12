// @vitest-environment jsdom
// Files on the phone / browser copy of the app (src/renderer/remote-shim.ts): a download opens through an <a download>
// link on the right address, a pasted picture is uploaded to the computer, and after a dropped connection the file
// watchers come back. Needs jsdom (anchors, React hooks).
import React from 'react';
import { render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { isolateGlobals } from './helpers/remote-shim-rig';
import { openPage } from './helpers/remote-browser-rig';
import { closeJsdomPage } from './helpers/remote-browser-jsdom';
import { REMOTE_RECONNECTED_EVENT } from '../src/renderer/remote-events';
import { useProjectWatch } from '../src/renderer/hooks/useProjectWatch';

isolateGlobals();
closeJsdomPage();

const claude = () => (window as any).claude;
const PAGE = { host: 'desk:9900', origin: 'http://desk:9900', fake: ['setTimeout', 'clearTimeout'] };

/** A signed-in page; `target` is the paired computer's address the Android app stores. */
async function signedIn(target?: string) {
  // WHY: jsdom does not navigate on an anchor click, so record what would have opened.
  const clicks: { href: string; download: string }[] = [];
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
    clicks.push({ href: this.href, download: this.getAttribute('download') ?? '' });
  });
  const page = await openPage({ ...PAGE, store: target ? { 'youcoded-remote-target': target } : {} });
  const ws = await page.signIn({}, true);
  return { page, ws, clicks };
}

describe('downloading a file on the phone', () => {
  it.each([
    ['the page\'s own address', undefined, 'http://desk:9900'],
    ['the paired computer\'s address, for the Android app on a file:// page', 'ws://100.64.0.9:9900/ws', 'http://100.64.0.9:9900'],
  ])('asks the computer, makes the link absolute on %s, and opens it as a download', async (_name, target, origin) => {
    const { page, ws, clicks } = await signedIn(target);
    const opts = { projectRoot: '/home/me/proj', artifactId: 'art-1' };
    const pending = claude().artifacts.download('/home/me/proj/report.pdf', opts);
    const req = ws.sentOf('artifacts:download')[0];
    expect(req.payload).toEqual({ absolutePath: '/home/me/proj/report.pdf', ...opts });
    page.answer(ws, 'artifacts:download', { ok: true, url: '/download/tok123/report.pdf', name: 'report.pdf', sizeBytes: 12 });
    const res = await pending;
    expect(res).toMatchObject({ ok: true, name: 'report.pdf', sizeBytes: 12, url: `${origin}/download/tok123/report.pdf` });
    // A download is SAVED, never displayed: the anchor carries `download`, and is not left in the page.
    expect(clicks).toEqual([{ href: `${origin}/download/tok123/report.pdf`, download: 'report.pdf' }]);
    expect(document.querySelectorAll('a[download]')).toHaveLength(0);
  });

  it('a refusal is handed back as data and nothing is opened', async () => {
    const { page, ws, clicks } = await signedIn();
    const pending = claude().artifacts.download('/home/me/proj/x');
    page.answer(ws, 'artifacts:download', { ok: false, error: 'busy' });
    await expect(pending).resolves.toEqual({ ok: false, error: 'busy' });
    expect(clicks).toEqual([]);
  });
});

describe('pasting a picture on the phone', () => {
  const uploads = (ws: any) => ws.sentOf('file:upload');
  const png = (name: string, type = 'image/png') => new File([new Uint8Array([137, 80, 78, 71])], name, { type });

  it('uploads it and returns the computer-side path; a nameless picture is given a picture file name', async () => {
    // No paired target: a phone BROWSER opened straight on the computer's address is still remote.
    const { page, ws } = await signedIn();
    const pasted = claude().dialog.saveClipboardImage(png('image.png'));
    await vi.waitFor(() => expect(uploads(ws)).toHaveLength(1));
    expect(uploads(ws)[0].payload).toEqual({ name: 'image.png', data: btoa('\x89PNG'), size: 4 });
    page.answer(ws, 'file:upload', { path: '/tmp/uploads/image.png' });
    await expect(pasted).resolves.toBe('/tmp/uploads/image.png');

    const nameless = claude().dialog.saveClipboardImage(png('', 'image/jpeg'));
    await vi.waitFor(() => expect(uploads(ws)).toHaveLength(2));
    expect(uploads(ws)[1].payload.name).toBe('pasted-image.jpeg');
    page.answer(ws, 'file:upload', { path: '/tmp/uploads/pasted-image.jpeg' });
    await nameless;
  });

  it('reads the browser clipboard for the right-click Paste route; stays silent with nothing to read', async () => {
    const { page, ws } = await signedIn('ws://100.64.0.9:9900/ws');
    const nothing = (v: unknown) => Object.defineProperty(navigator, 'clipboard', { value: v, configurable: true });
    nothing(undefined);
    await expect(claude().dialog.saveClipboardImage()).resolves.toBeUndefined();
    expect(uploads(ws)).toHaveLength(0);

    const blob = new Blob([new Uint8Array([1, 2])], { type: 'image/png' });
    nothing({ read: async () => [{ types: ['image/png'], getType: async () => blob }] });
    const pasted = claude().dialog.saveClipboardImage();
    await vi.waitFor(() => expect(uploads(ws)).toHaveLength(1));
    expect(uploads(ws)[0].payload.name).toBe('pasted-image.png');
    page.answer(ws, 'file:upload', { path: '/tmp/uploads/pasted-image.png' });
    await expect(pasted).resolves.toBe('/tmp/uploads/pasted-image.png');
  });

  it('returns undefined (the refusal was already announced) when the computer refuses the upload', async () => {
    const { page, ws } = await signedIn('ws://100.64.0.9:9900/ws');
    const pasted = claude().dialog.saveClipboardImage(png('big.png'));
    await vi.waitFor(() => expect(uploads(ws)).toHaveLength(1));
    page.answer(ws, 'file:upload', { error: 'That file is too large to upload.' });
    await expect(pasted).resolves.toBeUndefined();
  });
});

describe('file lists and watchers after the connection drops and comes back', () => {
  it('re-sends no reads (screens ask again themselves), still delivers watcher events, and tells the page about a reconnect but not the first connect', async () => {
    // WHY listening before the first sign-in: a first connect must say nothing, which only shows if the listener is already there.
    const heard = vi.fn();
    window.addEventListener(REMOTE_RECONNECTED_EVENT, heard);
    const { page, ws } = await signedIn();
    const seen: any[] = [];
    claude().artifacts.onChanged((evt: any) => seen.push(evt));
    // The phone opened a project's Files and a session's drawer, and read its lists, before the drop.
    void claude().artifacts.listAllFiles('/home/me/proj', { force: true }).catch(() => {});
    void claude().artifacts.listSession('sess-9', '/home/me/proj').catch(() => {});
    void claude().skills.list().catch(() => {});
    void claude().commands.list().catch(() => {});
    void claude().remote.getConfig().catch(() => {});
    expect(ws.types()).toEqual(expect.arrayContaining(['artifacts:list-all-files', 'artifacts:list-session', 'skills:list', 'commands:list', 'remote:get-config']));
    expect(heard).not.toHaveBeenCalled();

    const next = await page.reconnect(ws);
    // WHY: those answers once settled no caller and reached no screen, while the screens' own listeners asked again anyway.
    expect(next.types().filter((t) => /^(artifacts:list|skills:list|commands:list|remote:get-config|remote:status)/.test(t))).toEqual([]);
    expect(heard).toHaveBeenCalledTimes(1);
    next.receive({ type: 'artifacts:changed', payload: { projectRoot: '/home/me/proj', artifactId: 'new.md', kind: 'add', by: 'external' } });
    expect(seen).toEqual([{ projectRoot: '/home/me/proj', artifactId: 'new.md', kind: 'add', by: 'external' }]);
    window.removeEventListener(REMOTE_RECONNECTED_EVENT, heard);
  });

  it('the Files screen\'s watcher hook re-subscribes and reloads on a reconnect, and stops once gone from the screen', async () => {
    const watchProject = vi.fn(async () => ({ ok: true }));
    const unwatchProject = vi.fn(async () => ({ ok: true }));
    (window as any).claude = { artifacts: { watchProject, unwatchProject } };
    const reloaded = vi.fn();
    function Host() { useProjectWatch('/home/me/proj', reloaded); return null; }
    const view = render(React.createElement(Host));
    expect(watchProject).toHaveBeenCalledTimes(1);
    expect(reloaded).not.toHaveBeenCalled(); // a first connect is not a reconnect: the mount fetch covers it

    window.dispatchEvent(new CustomEvent(REMOTE_RECONNECTED_EVENT));
    // A new socket is a new subscriber on the host, and events during the drop never arrived, so the list is re-read.
    expect(watchProject).toHaveBeenCalledTimes(2);
    expect(watchProject).toHaveBeenLastCalledWith('/home/me/proj');
    await vi.waitFor(() => expect(reloaded).toHaveBeenCalledTimes(1));

    view.unmount();
    expect(unwatchProject).toHaveBeenCalledWith('/home/me/proj');
    window.dispatchEvent(new CustomEvent(REMOTE_RECONNECTED_EVENT));
    expect(watchProject).toHaveBeenCalledTimes(2);

    // Nothing to watch (no project open) asks nothing; a platform that refuses the watch has nothing to unwatch.
    function Other(p: { root: string | null }) { useProjectWatch(p.root, reloaded); return null; }
    render(React.createElement(Other, { root: null })).unmount();
    expect(watchProject).toHaveBeenCalledTimes(2);
    watchProject.mockRejectedValueOnce(new Error('not-implemented'));
    unwatchProject.mockClear();
    const refused = render(React.createElement(Other, { root: '/home/me/other' }));
    await vi.waitFor(() => expect(watchProject).toHaveBeenCalledTimes(3));
    // Let the refusal land (settle) before leaving: the hook only knows it has nothing to undo once the rejection arrived.
    await new Promise((r) => setTimeout(r, 0));
    refused.unmount();
    expect(unwatchProject).not.toHaveBeenCalled();
  });
});
