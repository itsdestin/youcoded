// Task 18: the wall:open / wall:close table entries, the door they are read from, and how every surface names them.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { IPC } from '../../src/shared/backend-contract';
import { CHANNEL_TABLE } from '../../src/main/ipc/channel-table';
import { makeWallChannels } from '../../src/main/ipc/wall';
import { createWallRegistry } from '../../src/main/wall/wall-registry';
import { watchWallOwner } from '../../src/main/wall/wall-owner';
import { DESKTOP_WINDOW_CAPABILITIES, REMOTE_SCREEN_CAPABILITIES, ANDROID_LOCAL_CAPABILITIES } from '../../src/shared/capabilities';

const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
const sender = (id: number) => {
  const handlers: Record<string, (...a: any[]) => void> = {};
  return { id, handlers, isDestroyed: () => false, send: () => {}, once: (e: string, l: () => void) => { handlers[e] = l; }, on: (e: string, l: (...a: any[]) => void) => { handlers[e] = l; } };
};

describe('the table entries', () => {
  it('are one each, named by the contract, open to a phone door (the decided policy), not desktopOnly', () => {
    for (const n of ['wall:open', 'wall:close']) {
      const e = CHANNEL_TABLE.filter((d) => d.name === n);
      expect(e, n).toHaveLength(1);
      expect(e[0].desktopOnly).toBeFalsy();
      expect(e[0].remoteAllowed).not.toBe(false);
    }
    expect(IPC.WALL_OPEN).toBe('wall:open');
    expect(IPC.WALL_CLOSE).toBe('wall:close');
  });
  const reg = createWallRegistry();
  const [open, close] = makeWallChannels(() => reg).map((d) => d.handler as (p: any, c: any) => any);
  it('open serves a window and takes the owner from the window, never the request', () => {
    const s = sender(7);
    const r = open({ kind: 'page', document: '<p>', ownerKey: 'window:99' }, { door: 'desktop', sender: s });
    expect(r).toMatchObject({ ok: true, url: expect.stringMatching(/^ycwall:\/\/[0-9a-f]{32}\/$/) });
    expect(reg.liveCount('window:7')).toBe(1);
    expect(reg.liveCount('window:99')).toBe(0);
  });
  it('close closes only the calling window\'s own token', () => {
    const a = open({ kind: 'page', document: 'x' }, { door: 'desktop', sender: sender(1) });
    close({ token: a.token }, { door: 'desktop', sender: sender(2) });
    expect(reg.serve(a.token).status).toBe(200);
    close({ token: a.token }, { door: 'desktop', sender: sender(1) });
    expect(reg.serve(a.token).status).toBe(404);
  });
  it('a phone door is answered WALL_UNAVAILABLE and nothing is opened; a door with no caller is refused', () => {
    const before = reg.liveCount();
    expect(open({ kind: 'page', document: 'x' }, { door: 'remote', clientId: 'c1' })).toMatchObject({ ok: false, code: 'WALL_UNAVAILABLE' });
    expect(reg.liveCount()).toBe(before);
    expect(open({ kind: 'page', document: 'x' }, { door: 'desktop' })).toMatchObject({ ok: false, code: 'NO_CALLER' });
  });
  it('refuses a kind it does not know and a document that is not text', () => {
    const s = sender(3);
    expect(open({ kind: 'app', document: 'x' }, { door: 'desktop', sender: s })).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    expect(open({ kind: 'page', document: 5 }, { door: 'desktop', sender: s })).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
  });
});

describe('a window\'s documents close when the window cannot hold them any more', () => {
  const setup = () => {
    const reg = createWallRegistry(); const s = sender(4);
    const t = () => { const o = reg.open({ kind: 'page', document: 'x', ownerKey: 'window:4' }); if (!o.ok) throw new Error('x'); return o.token; };
    watchWallOwner(reg, s as any); watchWallOwner(reg, s as any); // twice: still one set of listeners
    return { reg, s, t };
  };
  it('on a reload of the window (main-frame navigation), not on an in-page change or a frame\'s own navigation', () => {
    const { reg, s, t } = setup();
    const tok = t();
    s.handlers['did-start-navigation']({ isMainFrame: false });
    s.handlers['did-start-navigation']({ isMainFrame: true, isSameDocument: true });
    expect(reg.serve(tok).status).toBe(200);
    s.handlers['did-start-navigation']({ isMainFrame: true, isSameDocument: false });
    expect(reg.serve(tok).status).toBe(404);
  });
  it('on a crash and on destroy', () => {
    const a = setup(); const ta = a.t(); a.s.handlers['render-process-gone'](); expect(a.reg.serve(ta).status).toBe(404);
    const b = setup(); const tb = b.t(); b.s.handlers['destroyed'](); expect(b.reg.serve(tb).status).toBe(404);
  });
});

describe('every surface agrees', () => {
  it('the window bridge and the phone/browser shim both call both channels, and the preload list is generated', () => {
    // The shim builds its wall bridge in remote-wall.ts (task 20), and wires it in with makeRemoteWallBridge.
    const preload = read('../../src/main/preload.ts'), shim = read('../../src/renderer/remote-wall.ts');
    expect(read('../../src/renderer/remote-shim.ts')).toContain('makeRemoteWallBridge(invoke');
    expect(preload).toContain('IPC.WALL_OPEN'); expect(preload).toContain("WALL_OPEN: 'wall:open'");
    expect(preload).toContain('IPC.WALL_CLOSE'); expect(preload).toContain("WALL_CLOSE: 'wall:close'");
    expect(shim).toContain("invoke('wall:open'"); expect(shim).toContain("invoke('wall:close'");
  });
  it('only the computer\'s own window says wall: true by default; a phone host turns it on in its handshake only when its listener is up', () => {
    expect(DESKTOP_WINDOW_CAPABILITIES.wall).toBe(true);
    expect(REMOTE_SCREEN_CAPABILITIES.wall).toBe(false);
    expect(ANDROID_LOCAL_CAPABILITIES.wall).toBe(false);
    expect(read('../../src/main/remote-server.ts')).not.toMatch(/\bwall:\s*true/);
  });
  it('the workbench (a plain browser tab with no ycwall: address) says wall: false, so its pages keep their in-page frames', () => {
    expect(read('../../src/renderer/dev/workbench/mock-shim.ts')).toMatch(/DESKTOP_WINDOW_CAPABILITIES, wall: false/);
  });
  it('the app page policy lets a frame load ycwall:', async () => {
    const { buildAppCsp } = await import('../../src/shared/app-csp');
    expect(buildAppCsp()).toMatch(/frame-src [^;]*\bycwall:/);
    expect(buildAppCsp({ workbench: true })).toMatch(/frame-src [^;]*\bycwall:/);
  });
});
