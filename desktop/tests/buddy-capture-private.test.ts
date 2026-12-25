import { describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import path from 'path';

// WHY: the buddy's desktop screenshot must be saved owner-only in a private folder, and old ones swept.
const tmp = vi.hoisted(() => {
  const f = require('fs'), o = require('os'), p = require('path');
  return f.mkdtempSync(p.join(o.tmpdir(), 'buddy-cap-test-')) as string;
});
vi.mock('os', async (orig) => {
  const real: any = await orig();
  const o = { ...real, tmpdir: () => tmp };
  return { ...o, default: o };
});
const sources = vi.hoisted(() => ({ list: [{ display_id: '1', thumbnail: { toPNG: () => Buffer.from('png') } }] as unknown[] }));
vi.mock('electron', () => ({
  screen: { getPrimaryDisplay: () => ({ id: 1, size: { width: 2, height: 2 }, scaleFactor: 1 }), getDisplayMatching: () => ({ id: 1, size: { width: 2, height: 2 }, scaleFactor: 1 }) },
  desktopCapturer: { getSources: async () => [{ display_id: '1', thumbnail: { toPNG: () => Buffer.from('png') } }] },
}));
vi.mock('../src/main/window-exclude-capture', () => ({ nativeCaptureExclusionAvailable: () => true }));

// The source loads electron with a plain require(), which vi.mock does not intercept, so hand it the fake directly.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const Module = require('module');
const realLoad = Module._load;
Module._load = function (request: string, ...rest: any[]) {
  if (request === 'electron') return { desktopCapturer: { getSources: async () => sources.list } };
  return realLoad.call(this, request, ...rest);
};

describe('buddy desktop capture storage', () => {
  it.skipIf(process.platform === 'win32')('saves owner-only in a private folder and sweeps old captures', async () => {
    const { buddyChannels, bindBuddy } = await import('../src/main/ipc/buddy');
    bindBuddy({ buddyManager: { captureWindows: () => [], chatWebContents: () => null } as any });
    const dir = path.join(tmp, 'youcoded-buddy-captures');
    fs.mkdirSync(dir, { mode: 0o700 });
    const old = path.join(dir, 'youcoded-buddy-capture-old.png');
    fs.writeFileSync(old, 'x');
    const past = new Date(Date.now() - 2 * 3600_000);
    fs.utimesSync(old, past, past);
    const ch: any = buddyChannels.find((c: any) => c.name === 'buddy:capture-desktop');
    const out: string = await ch.handler();
    expect(path.dirname(out)).toBe(dir);
    expect(fs.statSync(out).mode & 0o077).toBe(0);
    expect(fs.statSync(dir).mode & 0o077).toBe(0);
    expect(fs.existsSync(old)).toBe(false);
  });

  it('tells the buddy chat when there was nothing to capture', async () => {
    const { buddyChannels, bindBuddy } = await import('../src/main/ipc/buddy');
    const send = vi.fn();
    bindBuddy({ buddyManager: { captureWindows: () => [], chatWebContents: () => ({ send }) } as any });
    const before = sources.list;
    sources.list = [];
    try {
      const ch: any = buddyChannels.find((c: any) => c.name === 'buddy:capture-desktop');
      expect(await ch.handler()).toBeNull();
      expect(send).toHaveBeenCalledWith('buddy:attach-file', null);
    } finally { sources.list = before; }
  });

  it('keeps a picture taken before the buddy chat was ever opened, and hands it over once', async () => {
    const { buddyChannels, bindBuddy } = await import('../src/main/ipc/buddy');
    const channel = (name: string): any => buddyChannels.find((c: any) => c.name === name);
    bindBuddy({ buddyManager: { captureWindows: () => [], chatWebContents: () => null, getViewedSession: () => null } as any });
    const taken: string = await channel('buddy:capture-desktop').handler();
    const send = vi.fn();
    bindBuddy({ buddyManager: { captureWindows: () => [], chatWebContents: () => ({ send }), getViewedSession: () => null } as any });
    const ask = () => channel('buddy:get-viewed-session').handler();
    ask();
    ask();
    expect(send.mock.calls).toEqual([['buddy:attach-file', taken]]);
  });
});
