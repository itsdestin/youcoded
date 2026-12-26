// @vitest-environment jsdom
// Files on the phone / browser copy of the app (src/renderer/remote-shim.ts): a download opens through an <a download>
// link on the right address, a pasted picture is uploaded to the computer, and after a dropped connection the file
// watchers come back. Needs jsdom (anchors, React hooks).
import React from 'react';
import { render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isolateGlobals } from './helpers/remote-shim-rig';
import { openPage } from './helpers/remote-browser-rig';
import { closeJsdomPage } from './helpers/remote-browser-jsdom';
import { encodeBinaryFrame } from '../src/shared/binary-frame';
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

describe('reading, attaching and picking files on the phone', () => {
  async function loadShim(storedTarget: string | null, authExtras: Record<string, unknown> = {}, protocol = 'http:') {
    const page = await openPage({ ...PAGE, protocol, store: storedTarget ? { 'youcoded-remote-target': storedTarget } : {} });
    return page.signIn(authExtras, true);
  }

  describe('window.claude.artifacts.readBinary raw over remote', () => {
    it('says it reads binary frames at sign-in, and reads its answers as ArrayBuffers', async () => {
      const ws = await loadShim(null, { binaryFrames: true });
      expect(ws.frames().find((f) => f.type === 'auth').binary).toBe(true);
      expect(ws.binaryType).toBe('arraybuffer');
    });

    it('asks for raw when the host said it can, and hands back {ok, bytes, mtimeMs, size} from the binary frame', async () => {
      const ws = await loadShim(null, { binaryFrames: true });
      const pending = (window as any).claude.artifacts.readBinary('/p/pic.png', { raw: true });
      const req = ws.frames().find((f) => f.type === 'artifacts:read-binary');
      expect(req.payload).toEqual({ absolutePath: '/p/pic.png', raw: true });
      ws.receiveBinary(encodeBinaryFrame({ type: 'artifacts:read-binary:response', id: req.id, payload: { ok: true, mtimeMs: 5, size: 4 } }, new Uint8Array([137, 80, 78, 71])));
      const res = await pending;
      expect(res).toMatchObject({ ok: true, mtimeMs: 5, size: 4 });
      expect(Array.from(res.bytes)).toEqual([137, 80, 78, 71]);
      expect(res.base64).toBeUndefined();
    });

    it('does NOT ask for raw from a host that never said it can (an older computer), and takes its base64 as it always did', async () => {
      const ws = await loadShim(null);
      const pending = (window as any).claude.artifacts.readBinary('/p/pic.png', { raw: true });
      const req = ws.frames().find((f) => f.type === 'artifacts:read-binary');
      expect(req.payload).toEqual({ absolutePath: '/p/pic.png' });
      ws.receive({ type: 'artifacts:read-binary:response', id: req.id, payload: { ok: true, base64: 'iVBORw==', mtimeMs: 5, size: 4 } });
      await expect(pending).resolves.toEqual({ ok: true, base64: 'iVBORw==', mtimeMs: 5, size: 4 });
    });

    it('without {raw:true} never asks for raw, even from a host that can', async () => {
      const ws = await loadShim(null, { binaryFrames: true });
      void (window as any).claude.artifacts.readBinary('/p/pic.png');
      expect(ws.frames().find((f) => f.type === 'artifacts:read-binary').payload).toEqual({ absolutePath: '/p/pic.png' });
    });

    it('a refusal comes back as JSON data even when raw was asked for', async () => {
      const ws = await loadShim(null, { binaryFrames: true });
      const pending = (window as any).claude.artifacts.readBinary('/p/.env', { raw: true });
      const req = ws.frames().find((f) => f.type === 'artifacts:read-binary');
      ws.receive({ type: 'artifacts:read-binary:response', id: req.id, payload: { ok: false, error: 'not-allowed' } });
      await expect(pending).resolves.toEqual({ ok: false, error: 'not-allowed' });
    });
  });

  describe('phone uploads', () => {
    it('refuses a file over the cap BEFORE reading or encoding it, with the computer\'s own sentence, and sends nothing', async () => {
      const ws = await loadShim('ws://100.64.0.9:9900/ws');
      const huge = new File([new Uint8Array(1)], 'movie.mov');
      Object.defineProperty(huge, 'size', { value: 25 * 1024 * 1024 + 1 });
      const read = vi.spyOn(huge, 'arrayBuffer');
      const toast = vi.fn();
      window.addEventListener('youcoded:notice', toast as any);
      await expect((window as any).claude.dialog.saveClipboardImage(huge)).resolves.toBeUndefined();
      expect(read).not.toHaveBeenCalled();
      expect(toast.mock.calls[0][0].detail.message).toMatch(/over 25 MB/);
      window.removeEventListener('youcoded:notice', toast as any);
      expect(ws.frames().some((f) => f.type === 'file:upload')).toBe(false);
    });

    it('a file another phone app shared is uploaded to the computer, not sent as a phone path', async () => {
      const ws = await loadShim('ws://100.64.0.9:9900/ws');
      const fetched = vi.fn(async () => ({ ok: true, blob: async () => new Blob(['hello'], { type: 'text/plain' }) }));
      vi.stubGlobal('fetch', fetched);
      const pending = (window as any).claude.android.sharedPaths([{ path: '/data/x/a.txt', name: 'a.txt', url: '/shared/id1' }]);
      await vi.waitFor(() => expect(ws.frames().some((f) => f.type === 'file:upload')).toBe(true));
      const req = ws.frames().find((f) => f.type === 'file:upload');
      expect(fetched).toHaveBeenCalledWith('/shared/id1');
      expect(req.payload.name).toBe('a.txt');
      expect(Buffer.from(req.payload.data, 'base64').toString()).toBe('hello');
      ws.receive({ type: 'file:upload:response', id: req.id, payload: { path: '/tmp/u/a.txt' } });
      await expect(pending).resolves.toEqual(['/tmp/u/a.txt']);
      vi.unstubAllGlobals();
    });

    it('a shared file that cannot be read is said by name, and left out', async () => {
      const ws = await loadShim('ws://100.64.0.9:9900/ws');
      vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, status: 404 })));
      const toast = vi.fn();
      window.addEventListener('youcoded:notice', toast as any);
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      await expect((window as any).claude.android.sharedPaths([{ path: '/data/x/a.txt', name: 'a.txt', url: '/shared/gone' }])).resolves.toEqual([]);
      expect(toast.mock.calls[0][0].detail.message).toBe("Couldn't attach a.txt.");
      window.removeEventListener('youcoded:notice', toast as any);
      expect(ws.frames().some((f) => f.type === 'file:upload')).toBe(false);
      vi.unstubAllGlobals();
    });

    it('encodes a large file correctly without a per-character loop', async () => {
      const ws = await loadShim('ws://100.64.0.9:9900/ws');
      const bytes = new Uint8Array(3 * 1024 * 1024).map((_, i) => (i * 31) & 255);
      const pending = (window as any).claude.dialog.saveClipboardImage(new File([bytes], 'big.png', { type: 'image/png' }));
      await vi.waitFor(() => expect(ws.frames().some((f) => f.type === 'file:upload')).toBe(true));
      const req = ws.frames().find((f) => f.type === 'file:upload');
      expect(Buffer.from(req.payload.data, 'base64').equals(Buffer.from(bytes))).toBe(true);
      ws.receive({ type: 'file:upload:response', id: req.id, payload: { path: '/tmp/u/big.png' } });
      await pending;
    });
  
    it('a big file on a slow connection is given longer than an ordinary request, and a failure says which file', async () => {
      const ws = await loadShim('ws://100.64.0.9:9900/ws');
      const toast = vi.fn();
      window.addEventListener('youcoded:notice', toast as any);
      try {
        const pending = (window as any).claude.dialog.saveClipboardImage(new File([new Uint8Array(3 * 1024 * 1024)], 'big.png', { type: 'image/png' }));
        await vi.waitFor(() => expect(ws.frames().some((f) => f.type === 'file:upload')).toBe(true));
        await vi.advanceTimersByTimeAsync(45_000);
        expect(toast).not.toHaveBeenCalled(); // still waiting: an ordinary request would have given up at 30 s
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        await expect(pending).resolves.toBeUndefined();
        expect(toast.mock.calls[0][0].detail.message).toBe("Couldn't attach big.png.");
      } finally { window.removeEventListener('youcoded:notice', toast as any); }
    });

    it('offers the upload itself, for a file dropped on the box in a browser', async () => {
      const ws = await loadShim(null);
      const pending = (window as any).claude.dialog.uploadFile(new File(['x'], 'Makefile'));
      await vi.waitFor(() => expect(ws.frames().some((f) => f.type === 'file:upload')).toBe(true));
      const req = ws.frames().find((f) => f.type === 'file:upload');
      expect(req.payload.name).toBe('Makefile');
      ws.receive({ type: 'file:upload:response', id: req.id, payload: { path: '/u/Makefile' } });
      await expect(pending).resolves.toBe('/u/Makefile');
    });
  });

  describe('window.claude.dialog.openFile in a plain browser tab', () => {
    async function pressAttach() {
      const ws = await loadShim(null);
      let input: HTMLInputElement | undefined;
      vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) { input = this; });
      const pending = (window as any).claude.dialog.openFile();
      expect(input?.type).toBe('file');
      return { ws, input: input!, pending };
    }
    afterEach(() => { vi.restoreAllMocks(); });

    it('opens the browser picker and uploads a file that is reported long after the page regains focus', async () => {
      const { ws, input, pending } = await pressAttach();
      window.dispatchEvent(new Event('focus'));
      vi.advanceTimersByTime(400); // this suite runs on fake timers
      Object.defineProperty(input, 'files', { value: [new File([new Uint8Array([1])], 'notes.pdf')] });
      input.dispatchEvent(new Event('change'));
      await vi.waitFor(() => expect(ws.frames().some((f) => f.type === 'file:upload')).toBe(true));
      const req = ws.frames().find((f) => f.type === 'file:upload');
      ws.receive({ type: 'file:upload:response', id: req.id, payload: { path: '/tmp/uploads/notes.pdf' } });
      await expect(pending).resolves.toEqual(['/tmp/uploads/notes.pdf']);
      expect(ws.frames().some((f) => f.type === 'dialog:open-file')).toBe(false);
    });

    it('answers with nothing when the person cancels', async () => {
      const { input, pending } = await pressAttach();
      input.dispatchEvent(new Event('cancel'));
      await expect(pending).resolves.toEqual([]);
    });
  });

  describe('window.claude.dialog on a computer that can list its files', () => {
    it('asks where from, and hands back what was chosen; this device\'s picker opens inside the press', async () => {
      await loadShim(null, { capabilities: { pickHostFiles: true } });
      const { hostPick } = await import('../src/renderer/state/host-file-picker');
      const off = hostPick.subscribe(() => {});
      const click = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(() => {});
      const pending = (window as any).claude.dialog.openFile(null);
      expect(click).not.toHaveBeenCalled();
      void hostPick.get()!.fromDevice!();
      expect(click).toHaveBeenCalledTimes(1);
      hostPick.get()!.answer(['/home/me/a.png']);
      await expect(pending).resolves.toEqual(['/home/me/a.png']);
      off();
    });
    it('a folder is only ever the computer\'s, and cancel is null', async () => {
      await loadShim(null, { capabilities: { pickHostFiles: true } });
      const { hostPick } = await import('../src/renderer/state/host-file-picker');
      const off = hostPick.subscribe(() => {});
      const pending = (window as any).claude.dialog.openFolder();
      expect(hostPick.get()).toMatchObject({ kind: 'folder' });
      expect(hostPick.get()!.fromDevice).toBeUndefined();
      hostPick.get()!.answer([]);
      await expect(pending).resolves.toBeNull();
      off();
    });
  });

  describe('window.claude.dialog.openFile on the phone app page with no computer', () => {
    it('asks its own backend, and opens no browser picker', async () => {
      const ws = await loadShim(null, {}, 'file:');
      const click = vi.spyOn(HTMLInputElement.prototype, 'click');
      const pending = (window as any).claude.dialog.openFile();
      const req = ws.frames().find((f) => f.type === 'dialog:open-file');
      ws.receive({ type: 'dialog:open-file:response', id: req.id, payload: { paths: ['/sdcard/a.txt'] } });
      await expect(pending).resolves.toEqual(['/sdcard/a.txt']);
      expect(click).not.toHaveBeenCalled();
    });
  });

  describe('window.claude.dialog.openFile in the phone app', () => {
    it('waits however long the person browses, and a picker that fails says so', async () => {
      const calls: string[] = [];
      (window as any).YouCodedHost = { invoke: (id: string) => calls.push(id) };
      try {
        await loadShim(null, {}, 'file:');
        const pending = (window as any).claude.dialog.openFile();
        await vi.advanceTimersByTimeAsync(10 * 60_000);
        (window as any).__youcodedHost.reply(calls.at(-1), JSON.stringify({ paths: ['/sdcard/a.txt'] }));
        await expect(pending).resolves.toEqual(['/sdcard/a.txt']);
        const failing = (window as any).claude.dialog.openFile();
        (window as any).__youcodedHost.reply(calls.at(-1), '', 'No app can pick files.');
        await expect(failing).rejects.toThrow('No app can pick files.');
      } finally { delete (window as any).YouCodedHost; }
    });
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
