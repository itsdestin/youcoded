// @vitest-environment jsdom
// Files over remote: downloads through an <a download> link, and file lists and watchers coming back
// after a reconnect. Needs jsdom (remote-shim.test.ts runs in node).
import { describe, it, expect, vi, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import React from 'react';
import { render } from '@testing-library/react';
import { REMOTE_RECONNECTED_EVENT } from '../src/renderer/remote-events';
import { useProjectWatch } from '../src/renderer/hooks/useProjectWatch';
import { encodeBinaryFrame } from '../src/shared/binary-frame';

// Each section starts with isolateGlobals(): they install fakes on globalThis and do not all remove
// them, so globals are restored and the loaded shim dropped after each.
const ISOLATED_GLOBALS = ['WebSocket', 'window', 'location', 'localStorage', 'document', 'addEventListener', 'removeEventListener', 'dispatchEvent', 'claude'];
function isolateGlobals() {
  let saved: [string, PropertyDescriptor | undefined][] = [];
  beforeAll(() => { saved = ISOLATED_GLOBALS.map((k) => [k, Object.getOwnPropertyDescriptor(globalThis, k)]); });
  afterAll(() => {
    for (const [k, d] of saved) {
      if (d) Object.defineProperty(globalThis, k, d);
      else delete (globalThis as Record<string, unknown>)[k];
    }
    vi.resetModules();
  });
}

// The phone's half of Download: ask for a link, make it ABSOLUTE (paired target's origin, else the
// page's), and click an `<a download>` so the browser saves rather than displays it.
describe('remote-shim — downloads', () => {
  isolateGlobals();

  class FakeWebSocket {
    static instances: FakeWebSocket[] = [];
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = FakeWebSocket.CONNECTING;
    sent: string[] = [];
    onopen: (() => void) | null = null;
    onmessage: ((e: { data: string | ArrayBuffer }) => void) | null = null;
    binaryType = 'blob';
    onclose: ((e: { code: number; reason: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    constructor(public url: string) { FakeWebSocket.instances.push(this); }
    send(data: string) { this.sent.push(data); }
    close() { this.readyState = 3; }
    open() { this.readyState = FakeWebSocket.OPEN; this.onopen?.(); }
    receive(msg: any) { this.onmessage?.({ data: JSON.stringify(msg) }); }
    receiveBinary(frame: Uint8Array) { this.onmessage?.({ data: frame.buffer.slice(frame.byteOffset, frame.byteOffset + frame.byteLength) as ArrayBuffer }); }
    frames(): any[] { return this.sent.map((s) => JSON.parse(s)); }
  }

  let shim: typeof import('../src/renderer/remote-shim');
  let clicks: { href: string; download: string }[];

  async function loadShim(storedTarget: string | null, authExtras: Record<string, unknown> = {}, protocol = 'http:') {
    vi.resetModules();
    FakeWebSocket.instances = [];
    (globalThis as any).WebSocket = FakeWebSocket;
    const store: Record<string, string> = {};
    if (storedTarget) store['youcoded-remote-target'] = storedTarget;
    (globalThis as any).localStorage = {
      getItem(k: string) { return store[k] ?? null; },
      setItem(k: string, v: string) { store[k] = v; },
      removeItem(k: string) { delete store[k]; },
    };
    Object.defineProperty(window, 'location', {
      configurable: true,
      value: { protocol, search: '', host: 'desk:9900', origin: 'http://desk:9900', href: 'http://desk:9900/' },
    });
    delete (window as any).claude;
    // jsdom does not navigate on an anchor click; record what would have opened.
    clicks = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      clicks.push({ href: this.href, download: this.getAttribute('download') ?? '' });
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    shim = await import('../src/renderer/remote-shim');
    shim.installShim();
    const p = shim.connect('dev-1:secret', true);
    const ws = FakeWebSocket.instances[0];
    ws.open();
    ws.receive({ type: 'auth:ok', deviceId: 'dev-1', platform: 'desktop', ...authExtras });
    await p;
    return ws;
  }

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.restoreAllMocks();
    delete (globalThis as any).WebSocket;
  });

  describe('window.claude.artifacts.download over remote', () => {
    it('asks the host, absolutizes the link on the page origin, and opens it as a download', async () => {
      const ws = await loadShim(null);
      const pending = (window as any).claude.artifacts.download('/home/me/proj/report.pdf');
      const req = ws.frames().find((f) => f.type === 'artifacts:download');
      expect(req.payload).toEqual({ absolutePath: '/home/me/proj/report.pdf' });
      ws.receive({ type: 'artifacts:download:response', id: req.id, payload: { ok: true, url: '/download/tok123/report.pdf', name: 'report.pdf', sizeBytes: 12 } });
      const res = await pending;
      expect(res).toMatchObject({ ok: true, name: 'report.pdf', sizeBytes: 12, url: 'http://desk:9900/download/tok123/report.pdf' });
      expect(clicks).toEqual([{ href: 'http://desk:9900/download/tok123/report.pdf', download: 'report.pdf' }]);
      // The anchor is not left in the document.
      expect(document.querySelectorAll('a[download]').length).toBe(0);
    });

    it('uses the paired target host when one is stored (the Android pairing path), not the file:// page', async () => {
      const ws = await loadShim('ws://100.64.0.9:9900/ws');
      const pending = (window as any).claude.artifacts.download('/home/me/proj/a.zip', { projectRoot: '/home/me/proj', artifactId: 'art-1' });
      const req = ws.frames().find((f) => f.type === 'artifacts:download');
      expect(req.payload).toEqual({ absolutePath: '/home/me/proj/a.zip', projectRoot: '/home/me/proj', artifactId: 'art-1' });
      ws.receive({ type: 'artifacts:download:response', id: req.id, payload: { ok: true, url: '/download/tok456/a.zip', name: 'a.zip', sizeBytes: 1 } });
      const res = await pending;
      expect(res.url).toBe('http://100.64.0.9:9900/download/tok456/a.zip');
      expect(clicks[0].href).toBe('http://100.64.0.9:9900/download/tok456/a.zip');
    });

    it('a refusal is handed back as data, and nothing is opened', async () => {
      const ws = await loadShim(null);
      const pending = (window as any).claude.artifacts.download('/home/me/proj/x');
      const req = ws.frames().find((f) => f.type === 'artifacts:download');
      ws.receive({ type: 'artifacts:download:response', id: req.id, payload: { ok: false, error: 'busy' } });
      await expect(pending).resolves.toEqual({ ok: false, error: 'busy' });
      expect(clicks).toEqual([]);
    });
  });

  // File bytes as a binary frame, with a base64 fallback for an older computer.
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

  // WHY (2026-12-22): a browser opened straight on the computer's address has no saved target. Attach used to ask the computer
  // for ITS picker there, was refused, and did nothing. It must open the browser's own picker, and wait for a slow answer.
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

  // The other side of the same test: only the phone app's own page asks its backend for a picker (no AndroidHost here).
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

  // Card #134 — a picture pasted on a phone is uploaded through the same 'file:upload' route as the Attach button.
  describe('window.claude.dialog.saveClipboardImage over remote', () => {
    it('uploads the pasted picture to the computer and returns the computer-side path', async () => {
      const ws = await loadShim('ws://100.64.0.9:9900/ws');
      const file = new File([new Uint8Array([137, 80, 78, 71])], 'image.png', { type: 'image/png' });
      const pending = (window as any).claude.dialog.saveClipboardImage(file);
      await vi.waitFor(() => expect(ws.frames().some((f) => f.type === 'file:upload')).toBe(true));
      const req = ws.frames().find((f) => f.type === 'file:upload');
      expect(req.payload).toEqual({ name: 'image.png', data: btoa('\x89PNG'), size: 4 });
      ws.receive({ type: 'file:upload:response', id: req.id, payload: { path: '/tmp/uploads/image.png' } });
      await expect(pending).resolves.toBe('/tmp/uploads/image.png');
    });

    it('gives a nameless pasted picture a picture file name', async () => {
      const ws = await loadShim('ws://100.64.0.9:9900/ws');
      const pending = (window as any).claude.dialog.saveClipboardImage(new File([new Uint8Array([1])], '', { type: 'image/jpeg' }));
      await vi.waitFor(() => expect(ws.frames().some((f) => f.type === 'file:upload')).toBe(true));
      const req = ws.frames().find((f) => f.type === 'file:upload');
      expect(req.payload.name).toBe('pasted-image.jpeg');
      ws.receive({ type: 'file:upload:response', id: req.id, payload: { path: '/tmp/uploads/pasted-image.jpeg' } });
      await pending;
    });

    it('stays silent (undefined) with nothing pasted and no readable browser clipboard', async () => {
      const ws = await loadShim('ws://100.64.0.9:9900/ws');
      Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
      await expect((window as any).claude.dialog.saveClipboardImage()).resolves.toBeUndefined();
      expect(ws.frames().some((f) => f.type === 'file:upload')).toBe(false);
    });

    it('reads a picture from the browser clipboard for the right-click Paste route', async () => {
      const ws = await loadShim('ws://100.64.0.9:9900/ws');
      const blob = new Blob([new Uint8Array([1, 2])], { type: 'image/png' });
      Object.defineProperty(navigator, 'clipboard', { value: { read: async () => [{ types: ['image/png'], getType: async () => blob }] }, configurable: true });
      const pending = (window as any).claude.dialog.saveClipboardImage();
      await vi.waitFor(() => expect(ws.frames().some((f) => f.type === 'file:upload')).toBe(true));
      const req = ws.frames().find((f) => f.type === 'file:upload');
      expect(req.payload.name).toBe('pasted-image.png');
      ws.receive({ type: 'file:upload:response', id: req.id, payload: { path: '/tmp/uploads/pasted-image.png' } });
      await expect(pending).resolves.toBe('/tmp/uploads/pasted-image.png');
    });

    it('returns undefined (the refusal was already announced) when the computer refuses the upload', async () => {
      const ws = await loadShim('ws://100.64.0.9:9900/ws');
      const pending = (window as any).claude.dialog.saveClipboardImage(new File([new Uint8Array([1])], 'big.png', { type: 'image/png' }));
      await vi.waitFor(() => expect(ws.frames().some((f) => f.type === 'file:upload')).toBe(true));
      const req = ws.frames().find((f) => f.type === 'file:upload');
      ws.receive({ type: 'file:upload:response', id: req.id, payload: { error: 'That file is too large to upload.' } });
      await expect(pending).resolves.toBeUndefined();
    });
  });
});

// After a reconnect a watcher event still reaches the phone, the page is told, and the Files hook
// re-subscribes and reloads. The shim itself re-asks nothing: the screens' listeners do.
describe('remote-shim — files after a reconnect', () => {
  isolateGlobals();

  class FakeWebSocket {
    static instances: FakeWebSocket[] = [];
    static OPEN = 1;
    static CONNECTING = 0;
    readyState = FakeWebSocket.CONNECTING;
    sent: string[] = [];
    onopen: (() => void) | null = null;
    onmessage: ((e: { data: string }) => void) | null = null;
    onclose: ((e: { code: number; reason: string }) => void) | null = null;
    onerror: (() => void) | null = null;
    url: string;
    constructor(url: string) { this.url = url; FakeWebSocket.instances.push(this); }
    send(data: string) {
      if (this.readyState !== FakeWebSocket.OPEN) throw new Error('WebSocket is not OPEN');
      this.sent.push(data);
    }
    close() { this.readyState = 3; this.onclose?.({ code: 1000, reason: '' }); }
    open() { this.readyState = FakeWebSocket.OPEN; this.onopen?.(); }
    receive(msg: any) { this.onmessage?.({ data: JSON.stringify(msg) }); }
    types(): string[] { return this.sent.map((s) => JSON.parse(s).type); }
    frames(): any[] { return this.sent.map((s) => JSON.parse(s)); }
  }

  describe('remote-shim: the file lists after a reconnect', () => {
    let shim: typeof import('../src/renderer/remote-shim');

    beforeEach(async () => {
      vi.resetModules();
      FakeWebSocket.instances = [];
      (globalThis as any).WebSocket = FakeWebSocket;
      // jsdom's own localStorage is unavailable on an opaque origin; the shim only
      // needs get/set/remove (same fake as the phone-refusals section of remote-shim-refusals.test.ts).
      (globalThis as any).localStorage = {
        _s: {} as Record<string, string>,
        getItem(k: string) { return this._s[k] ?? null; },
        setItem(k: string, v: string) { this._s[k] = v; },
        removeItem(k: string) { delete this._s[k]; },
      };
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: { protocol: 'http:', search: '', host: 'desk:9900', href: 'http://desk:9900/' },
      });
      delete (window as any).claude;
      // A closed socket schedules the shim's own reconnect (1 s). Faking timers
      // keeps it from firing into a torn-down test; nothing here advances time.
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      shim = await import('../src/renderer/remote-shim');
    });
    afterEach(() => {
      vi.clearAllTimers();
      vi.useRealTimers();
      delete (globalThis as any).WebSocket;
    });

    /** Connect, open, authenticate; returns the socket. */
    async function connectOnce(token = 'dev-1:secret') {
      const p = shim.connect(token, true);
      const ws = FakeWebSocket.instances[FakeWebSocket.instances.length - 1];
      ws.open();
      ws.receive({ type: 'auth:ok', deviceId: 'dev-1', platform: 'desktop' });
      await p;
      return ws;
    }

    it('a reconnect re-sends none of the reads the phone made before the drop', async () => {
      shim.installShim();
      const first = await connectOnce();
      const api = (window as any).claude;
      // The phone opened a project's Files and a session's drawer, and read its lists, before the drop.
      void api.artifacts.listAllFiles('/home/me/proj', { force: true }).catch(() => {});
      void api.artifacts.listSession('sess-9', '/home/me/proj').catch(() => {});
      void api.skills.list().catch(() => {});
      void api.commands.list().catch(() => {});
      void api.remote.getConfig().catch(() => {});
      expect(first.types()).toEqual(expect.arrayContaining(['artifacts:list-all-files', 'artifacts:list-session', 'skills:list', 'commands:list', 'remote:get-config']));

      // The drop, then the phone's new socket authenticates.
      first.close();
      const second = await connectOnce();
      const repeated = second.types().filter((t) => /^(artifacts:list|skills:list|commands:list|remote:get-config|remote:status)/.test(t));
      expect(repeated).toEqual([]);
    });

    it('a watcher event pushed after the reconnect reaches the phone', async () => {
      shim.installShim();
      const first = await connectOnce();
      const seen: any[] = [];
      (window as any).claude.artifacts.onChanged((evt: any) => seen.push(evt));
      first.close();
      const second = await connectOnce();
      second.receive({ type: 'artifacts:changed', payload: { projectRoot: '/home/me/proj', artifactId: 'new.md', kind: 'add', by: 'external' } });
      expect(seen).toEqual([{ projectRoot: '/home/me/proj', artifactId: 'new.md', kind: 'add', by: 'external' }]);
    });

    it('announces the reconnect to the page so screens can re-subscribe, never on the first connect', async () => {
      shim.installShim();
      const heard = vi.fn();
      window.addEventListener(REMOTE_RECONNECTED_EVENT, heard);
      const first = await connectOnce();
      expect(heard).not.toHaveBeenCalled();
      first.close();
      await connectOnce();
      expect(heard).toHaveBeenCalledTimes(1);
      window.removeEventListener(REMOTE_RECONNECTED_EVENT, heard);
    });
  });

  describe('useProjectWatch re-subscribes on a reconnect', () => {
    const saved = (window as any).claude;
    afterEach(() => { (window as any).claude = saved; });

    it('issues watch-project again for the root it shows — a new socket is a new subscriber on the host — then reloads', async () => {
      const watchProject = vi.fn(async () => ({ ok: true }));
      const unwatchProject = vi.fn(async () => ({ ok: true }));
      (window as any).claude = { artifacts: { watchProject, unwatchProject } };
      const reloaded = vi.fn();
      function Host() { useProjectWatch('/home/me/proj', reloaded); return null; }
      const view = render(React.createElement(Host));
      expect(watchProject).toHaveBeenCalledTimes(1);
      // A first connect is not a reconnect: the screen's own mount fetch covers it.
      expect(reloaded).not.toHaveBeenCalled();

      window.dispatchEvent(new CustomEvent(REMOTE_RECONNECTED_EVENT));
      expect(watchProject).toHaveBeenCalledTimes(2);
      expect(watchProject).toHaveBeenLastCalledWith('/home/me/proj');
      // The events from during the drop never arrived, so the list is asked for again.
      await vi.waitFor(() => expect(reloaded).toHaveBeenCalledTimes(1));

      // Gone from the screen: a later reconnect must not resurrect the subscription.
      view.unmount();
      expect(unwatchProject).toHaveBeenCalledWith('/home/me/proj');
      window.dispatchEvent(new CustomEvent(REMOTE_RECONNECTED_EVENT));
      expect(watchProject).toHaveBeenCalledTimes(2);
    });
  });
});
