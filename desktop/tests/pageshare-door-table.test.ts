// pages sharing task 16: the door table for every pageshare:* channel. Decided by Destin (2026-12-11): a paired phone
// may use all of them. What this pins: the channels are open to a phone and to a window alike; the caller always comes
// from the door; an Open or Save window never opens on the computer because a phone asked; the names agree across the
// contract, the table, the window bridge and the phone/browser bridge.
import { describe, it, expect, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { IPC } from '../src/shared/backend-contract';
import { CHANNEL_TABLE } from '../src/main/ipc/channel-table';
import { initPageSharingService, getPageSharingService } from '../src/main/pages/sharing/sharing-service';
import { PageVersions } from '../src/main/pages/page-versions';

const names = Object.entries(IPC).filter(([k]) => k.startsWith('PAGESHARE_')).map(([, v]) => v as string);
const pushes = ['pageshare:update-changed'];
const entry = (n: string) => CHANNEL_TABLE.find((d) => d.name === n)!;
const read = (rel: string) => readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

describe('names agree everywhere', () => {
  const requests = names.filter((n) => !pushes.includes(n));
  it('every request channel has exactly one table entry, open to a phone (no desktopOnly, not refused)', () => {
    expect(requests.length).toBe(14);
    for (const n of requests) {
      expect(CHANNEL_TABLE.filter((d) => d.name === n), n).toHaveLength(1);
      expect(entry(n).desktopOnly, n).toBeFalsy();
      expect(entry(n).remoteAllowed, n).not.toBe(false);
    }
    expect(CHANNEL_TABLE.filter((d) => d.name.startsWith('pageshare:')).map((d) => d.name).sort()).toEqual([...requests].sort());
  });
  it('the push is not a request entry and is named in the contract', () => {
    expect(names).toContain('pageshare:update-changed');
    expect(CHANNEL_TABLE.some((d) => d.name === 'pageshare:update-changed')).toBe(false);
  });
  it('the window bridge and the phone/browser bridge call every one of them, and listen to the push', () => {
    const preload = read('../src/main/preload.ts');
    const shim = read('../src/renderer/remote-page-share-bridge.ts');
    for (const n of requests) expect(shim, n).toContain(`'${n}'`);
    for (const [k, v] of Object.entries(IPC).filter(([k2]) => k2.startsWith('PAGESHARE_'))) { expect(preload, k).toContain(`IPC.${k}`); expect(preload, `generated ${k}`).toContain(`'${v}'`); }
    expect(shim).toContain("'pageshare:update-changed'");
    expect(read('../src/renderer/remote-shim.ts')).toContain("case 'pageshare:update-changed'");
  });
});

describe('Save as a file carries the include-my-entries switch through every door', () => {
  it('the window bridge, the phone bridge, the contract and the table all pass includeEntries to saveFile', () => {
    expect(read('../src/main/preload.ts')).toMatch(/saveFile: \(prepId: string, includeEntries\??: boolean\) => ipcRenderer\.invoke\(IPC\.PAGESHARE_SAVE_FILE, \{ prepId, includeEntries \}\)/);
    expect(read('../src/renderer/remote-page-share-bridge.ts')).toMatch(/saveFile: \(prepId, includeEntries\) => invoke\('pageshare:save-file', \{ prepId, includeEntries \}\)/);
    expect(read('../src/shared/page-share-types.ts')).toMatch(/'pageshare:save-file': \{ request: \{ prepId: string; includeEntries\?: boolean \}/);
  });
});

describe('the caller comes from the door', () => {
  afterEach(() => { getPageSharingService()?.stop(); });
  const dialogCalls = { open: 0, save: 0 };
  const start = () => initPageSharingService({
    pages: { pageDir: async () => null, listIds: async () => [], versions: new PageVersions({ root: () => '/nonexistent', pageDir: async () => null }) },
    userDataDir: () => '/nonexistent', personalPagesDir: () => null, projectPagesDir: async () => null,
    github: () => null, fetchFn: (async () => new Response('', { status: 404 })) as unknown as typeof fetch, appVersion: '1.3.0',
    sharer: () => ({}),
    dialogs: { showOpen: async () => { dialogCalls.open++; return null; }, showSave: async () => { dialogCalls.save++; return null; } },
    automationModel: () => ({ name: 'S', runsOn: { runtime: 'claude', modelId: 'sonnet' }, subscription: true }),
    broadcastUpdates: () => {},
  });
  const run = (n: string, payload: any, ctx: any) => (entry(n).handler as any)(payload, ctx);
  const windowCtx = { door: 'desktop', sender: { id: 7 } };
  const phoneCtx = { door: 'remote', clientId: 'c1' };

  it('with no service running, every channel answers "not available" instead of failing', async () => {
    for (const n of ['pageshare:prepare', 'pageshare:publish', 'pageshare:inspect', 'pageshare:add', 'pageshare:update-apply', 'pageshare:keep-changes', 'pageshare:upload', 'pageshare:choose-file', 'pageshare:save-file', 'pageshare:package-bytes']) {
      expect(await run(n, {}, windowCtx), n).toMatchObject({ ok: false, code: 'NOT_AVAILABLE' });
    }
    expect(await run('pageshare:updates', undefined, windowCtx)).toEqual([]);
  });

  it('a door that cannot say who is calling is refused, never guessed', async () => {
    start();
    for (const n of ['pageshare:prepare', 'pageshare:publish', 'pageshare:inspect', 'pageshare:add', 'pageshare:upload', 'pageshare:choose-file', 'pageshare:save-file', 'pageshare:keep-changes', 'pageshare:update-apply', 'pageshare:package-bytes']) {
      expect(await run(n, {}, { door: 'remote' }), `${n} remote`).toMatchObject({ ok: false, code: 'NO_CALLER' });
      expect(await run(n, {}, { door: 'desktop' }), `${n} window`).toMatchObject({ ok: false, code: 'NO_CALLER' });
    }
  });

  it('a phone through the table never opens a window on the computer; a computer window does', async () => {
    start();
    expect(await run('pageshare:choose-file', undefined, phoneCtx)).toMatchObject({ ok: false, code: 'USE_UPLOAD' });
    expect(await run('pageshare:save-file', { prepId: 'x' }, phoneCtx)).toMatchObject({ ok: false, code: 'USE_PACKAGE_BYTES' });
    // the switch reaches the service from the handler (only an explicit true counts)
    const svc = getPageSharingService()!; const seen: unknown[] = [];
    (svc as unknown as { saveFile: (...a: unknown[]) => unknown }).saveFile = async (...a: unknown[]) => { seen.push(a[2]); return { ok: false, code: 'CANCELLED', message: '' }; };
    await run('pageshare:save-file', { prepId: 'x', includeEntries: true }, windowCtx);
    await run('pageshare:save-file', { prepId: 'x', includeEntries: 'yes' }, windowCtx);
    expect(seen).toEqual([true, false]);
    expect(dialogCalls).toEqual({ open: 0, save: 0 });
    expect(await run('pageshare:choose-file', undefined, windowCtx)).toMatchObject({ ok: false, code: 'CANCELLED' });
    expect(dialogCalls.open).toBe(1);
  });

  it('an upload through the phone door yields a token that the phone owns and a window does not', async () => {
    start();
    const up: any = await run('pageshare:upload', { base64: Buffer.from('not a page').toString('base64') }, phoneCtx);
    expect(up).toMatchObject({ ok: true });
    expect(await run('pageshare:inspect', { source: { fileToken: up.fileToken } }, windowCtx)).toMatchObject({ ok: false, code: 'FILE_TOKEN_UNKNOWN' });
    expect(await run('pageshare:inspect', { source: { fileToken: up.fileToken } }, phoneCtx)).toMatchObject({ ok: false, code: 'NOT_A_PAGE' });
  });

  it('a request that carries a path is refused at the channel, from either door', async () => {
    start();
    for (const ctx of [windowCtx, phoneCtx]) expect(await run('pageshare:inspect', { source: { path: '/etc/passwd' } }, ctx)).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
  });
});
