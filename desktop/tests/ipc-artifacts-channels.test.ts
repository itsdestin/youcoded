// Pins the contract of the artifacts:* channel entries (main/ipc/artifacts.ts): which are phone-refused, what each door forces on a read, the folder/watch gates, and the save/include/exclude/delete bodies — because the surrounding services are mocked, a regression in this wiring (not in the services) is what fails here.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// WHY: every temp folder a test makes is recorded and removed after it, so the suite leaves nothing behind in /tmp.
const tempDirs: string[] = [];
const mkTemp = (prefix: string) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); tempDirs.push(d); return d; };
afterEach(() => { for (const d of tempDirs.splice(0)) fs.rmSync(d, { recursive: true, force: true }); });

const m = vi.hoisted(() => {
  const f = () => vi.fn();
  return {
    appendVersion: f(), readSidecar: f(), readSidecarShared: f(), writeSidecar: f(), renameArtifact: f(), removeArtifactRecord: f(),
    listProjects: f(), removeProject: f(), listProjectsIndex: f(), invalidateDiscoveryCache: f(),
    ensureProject: f(), ensureProjectCoalesced: f(), applyGitTreatmentCoalesced: f(), sweepStaleTmp: f(),
    watchProject: f(), unwatchProject: f(), dropSubscriber: f(), noteOwnWrite: f(), invalidateSidecarIdCache: f(),
    authorizeArtifactWrite: f(), importFile: f(), noteProjectActive: f(),
    listSessionFiles: f(), listProjectFiles: f(), listAllFiles: f(), listFolder: f(), readArtifactText: f(), readArtifactBytes: f(),
    searchArtifactContent: f(), checkArtifactExistence: f(), resolveArtifactPath: f(), judgeRecordLocation: f(), isKnownRoot: f(),
    refuseUnknownRoot: f(), refuseUnknownProject: f(), refuseUnlessRecorded: f(), restoreVersionStore: f(),
  };
});

vi.mock('../src/main/artifacts/file-versions', () => ({ getFileVersions: () => ({ restore: m.restoreVersionStore }) }));
vi.mock('../src/main/artifacts/artifact-store', () => ({
  appendVersion: m.appendVersion, readSidecar: m.readSidecar, readSidecarShared: m.readSidecarShared,
  writeSidecar: m.writeSidecar, renameArtifact: m.renameArtifact, removeArtifactRecord: m.removeArtifactRecord,
}));
vi.mock('../src/main/artifacts/central-index', () => ({ listProjects: m.listProjects, removeProject: m.removeProject }));
vi.mock('../src/main/artifacts/projects-index', () => ({ listProjectsIndex: m.listProjectsIndex }));
vi.mock('../src/main/artifacts/project-file-discovery', () => ({ invalidateDiscoveryCache: m.invalidateDiscoveryCache }));
vi.mock('../src/main/artifacts/project-manager', () => ({
  ensureProject: m.ensureProject, ensureProjectCoalesced: m.ensureProjectCoalesced, applyGitTreatmentCoalesced: m.applyGitTreatmentCoalesced,
}));
vi.mock('../src/main/artifacts/cas-write', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/main/artifacts/cas-write')>(), sweepStaleTmp: m.sweepStaleTmp,
}));
vi.mock('../src/main/artifacts/project-watcher', () => ({
  watchProject: m.watchProject, unwatchProject: m.unwatchProject, dropSubscriber: m.dropSubscriber,
  noteOwnWrite: m.noteOwnWrite, invalidateSidecarIdCache: m.invalidateSidecarIdCache,
}));
vi.mock('../src/main/artifacts/write-authorization', () => ({ authorizeArtifactWrite: m.authorizeArtifactWrite }));
vi.mock('../src/main/artifacts/import-file', () => ({ importFile: m.importFile }));
vi.mock('../src/main/artifacts/sidecar-cleanup', () => ({ noteProjectActive: m.noteProjectActive }));
vi.mock('../src/main/artifacts/read-service', async (importOriginal) => ({
  // WHY: the real containment check is pure path math, so the save path's root guard runs for real here.
  isWithinRoot: (await importOriginal<typeof import('../src/main/artifacts/read-service')>()).isWithinRoot,
  listSessionFiles: m.listSessionFiles, listProjectFiles: m.listProjectFiles, listAllFiles: m.listAllFiles, listFolder: m.listFolder,
  readArtifactText: m.readArtifactText, readArtifactBytes: m.readArtifactBytes, searchArtifactContent: m.searchArtifactContent,
  checkArtifactExistence: m.checkArtifactExistence, resolveArtifactPath: m.resolveArtifactPath,
  judgeRecordLocation: m.judgeRecordLocation, isKnownRoot: m.isKnownRoot,
}));
vi.mock('../src/main/ipc/file-gates', () => ({ isVisitor: (ctx: any) => ctx.door === 'remote' && !ctx.desktop,
  refuseUnknownRoot: m.refuseUnknownRoot, refuseUnknownProject: m.refuseUnknownProject,
}));

import { artifactsChannels } from '../src/main/ipc/artifacts';
import { IPC } from '../src/shared/backend-contract';
import { REMOTE_TEXT_PREVIEW_MAX_BYTES, REMOTE_BINARY_PREVIEW_MAX_BYTES } from '../src/shared/remote-file-limits';

const chan = (name: string) => {
  const c = artifactsChannels.find((x) => x.name === name);
  if (!c) throw new Error(`no channel ${name}`);
  return c as any;
};
const sendToWindows = vi.fn();
const desktopCtx = (extra: any = {}) => ({ door: 'desktop', desktop: { sendToWindows }, runtime: { sessionState: { sessionIdMap: new Map() } }, ...extra }) as any;
const remoteCtx = (extra: any = {}) => ({ door: 'remote', runtime: { sessionState: { sessionIdMap: new Map() } }, ...extra }) as any;

beforeEach(() => {
  for (const fn of Object.values(m)) fn.mockReset();
  sendToWindows.mockReset();
  m.refuseUnknownRoot.mockResolvedValue(null);
  m.refuseUnknownProject.mockResolvedValue(null);
});

describe('door policy', () => {
  it('refuses a phone the project-wide writes and earlier versions, and allows the rest', () => {
    const writes = [IPC.ARTIFACTS_INCLUDE_EXTERNAL, IPC.ARTIFACTS_EXCLUDE, IPC.ARTIFACTS_DELETE_PROJECT,
      // Restore is a write nobody has opened to a paired screen; the list is read for Restore alone.
      IPC.ARTIFACTS_RESTORE_VERSION, IPC.ARTIFACTS_VERSIONS];
    for (const c of artifactsChannels as any[]) {
      expect(c.remoteAllowed === false, c.name).toBe(writes.includes(c.name));
    }
    for (const w of writes) expect(artifactsChannels.some((c) => c.name === w)).toBe(true);
  });

  it('has no duplicate channel names', () => {
    const names = artifactsChannels.map((c) => c.name);
    expect(new Set(names).size).toBe(names.length);
  });
});

describe('phone read guards', () => {
  it('list-session rejects a non-string sessionId before any folder lookup, then applies the records gate', async () => {
    const g = chan(IPC.ARTIFACTS_LIST_SESSION).remoteGuard;
    expect(await g({ sessionId: 5, projectRoot: '/p' }, remoteCtx())).toEqual({ ok: false, error: 'bad-request' });
    expect(m.refuseUnknownRoot).not.toHaveBeenCalled();
    m.refuseUnknownRoot.mockResolvedValueOnce({ ok: false, error: 'not-allowed' });
    expect(await g({ sessionId: 's', projectRoot: '/p' }, remoteCtx())).toEqual({ ok: false, error: 'not-allowed' });
    expect(m.refuseUnknownRoot).toHaveBeenCalledWith('/p', expect.anything(), { records: true });
    expect(await g({ sessionId: 's', projectRoot: '/p' }, remoteCtx())).toBeUndefined();
  });

  it('list-folder and resolve-path reject malformed payloads', async () => {
    expect(await chan(IPC.ARTIFACTS_LIST_FOLDER).remoteGuard({ projectId: 'p', relDir: 3 }, remoteCtx())).toEqual({ ok: false, error: 'bad-request' });
    const rp = chan(IPC.ARTIFACTS_RESOLVE_PATH).remoteGuard;
    expect(await rp({ path: '', projectRoot: '/p' }, remoteCtx())).toEqual({ ok: false, error: 'bad-request' });
    expect(await rp({ projectRoot: '/p' }, remoteCtx())).toEqual({ ok: false, error: 'bad-request' });
    expect(await rp(undefined, remoteCtx())).toEqual({ ok: false, error: 'bad-request' });
  });

  it('get, save, rename and remove-record: any folder the computer shows or an open chat runs in, no other', async () => {
    expect(await chan(IPC.ARTIFACTS_GET).remoteGuard({ projectRoot: '/p' }, remoteCtx())).toEqual({ ok: false, error: 'bad-request' });
    for (const name of [IPC.ARTIFACTS_GET, IPC.ARTIFACTS_SAVE, IPC.ARTIFACTS_RENAME, IPC.ARTIFACTS_REMOVE_RECORD]) {
      const g = chan(name).remoteGuard;
      expect(await g({ projectRoot: '/p', artifactId: 'a' }, remoteCtx()), name).toBeUndefined();
      expect(m.refuseUnknownRoot).toHaveBeenLastCalledWith('/p', expect.anything(), { records: true });
      m.refuseUnknownRoot.mockResolvedValueOnce({ ok: false, error: 'not-allowed' });
      expect(await g({ projectRoot: '/p', artifactId: 'a' }, remoteCtx()), name).toEqual({ ok: false, error: 'not-allowed' });
    }
  });

  it('append-version: only a file its user tapped, never the assistant\'s changes or a private file', async () => {
    const g = chan(IPC.ARTIFACTS_APPEND_VERSION).remoteGuard;
    const root = mkTemp('yc-append-guard-');
    const ask = (args: any) => g({ projectRoot: root, sessionId: 's', args }, remoteCtx());
    const tap = { type: 'read', author: 'user', kind: 'external', path: 'a.png' };
    expect(await ask({ ...tap, absolutePath: path.join(root, 'a.png') })).toBeUndefined();
    expect(await ask({ ...tap, author: 'agent', absolutePath: path.join(root, 'a.png') })).toEqual({ ok: false, error: 'recorded-by-computer' });
    expect(await ask({ ...tap, type: 'edit', absolutePath: path.join(root, 'a.png') })).toEqual({ ok: false, error: 'recorded-by-computer' });
    expect(await ask({ ...tap, absolutePath: path.join(root, '.ssh', 'id_rsa') })).toEqual({ ok: false, error: 'kept-on-computer' });
    expect(await ask({ ...tap, absolutePath: 'relative.png' })).toEqual({ ok: false, error: 'bad-request' });
  });

  it('a throwing read answers a phone with {ok:false,error:<message>}', () => {
    const f = chan(IPC.ARTIFACTS_GET).remoteOnError;
    expect(f(new Error('boom'))).toEqual({ ok: false, error: 'boom' });
    expect(f('plain')).toEqual({ ok: false, error: 'plain' });
  });
});

describe('what each door forces on a read', () => {
  it('get: the phone door forces the smaller text ceiling; the computer ignores any maxBytes it is sent', async () => {
    const c = chan(IPC.ARTIFACTS_GET);
    expect(c.remotePayload({ projectRoot: '/p', artifactId: 'a', maxBytes: 999999999 }).maxBytes).toBe(REMOTE_TEXT_PREVIEW_MAX_BYTES);
    m.readArtifactText.mockResolvedValue('r');
    await c.handler({ projectRoot: '/p', artifactId: 'a', full: true, maxBytes: 5 }, desktopCtx());
    expect(m.readArtifactText).toHaveBeenLastCalledWith('/p', 'a', { full: true, maxBytes: undefined, refusePrivate: false });
    await c.handler({ projectRoot: '/p', artifactId: 'a', full: 'yes', maxBytes: 5 }, remoteCtx());
    // `full` only counts when exactly true.
    expect(m.readArtifactText).toHaveBeenLastCalledWith('/p', 'a', { full: false, maxBytes: 5, refusePrivate: true });
  });

  it('read-binary: ceiling and private-file refusal apply to the phone door only', async () => {
    const c = chan(IPC.ARTIFACTS_READ_BINARY);
    expect(c.remotePayload({ absolutePath: '/x', maxBytes: 1e12 }).maxBytes).toBe(REMOTE_BINARY_PREVIEW_MAX_BYTES);
    await c.handler({ absolutePath: '/x', maxBytes: 7 }, desktopCtx());
    expect(m.readArtifactBytes).toHaveBeenLastCalledWith('/x', { anyFolder: false, maxBytes: undefined, refusePrivate: false, raw: false });
    await c.handler({ absolutePath: '/x', maxBytes: 7 }, remoteCtx());
    expect(m.readArtifactBytes).toHaveBeenLastCalledWith('/x', { anyFolder: true, maxBytes: 7, refusePrivate: true, raw: false });
  });

  it('read-binary: raw bytes only for the computer\'s own windows, never over the phone\'s JSON bridge', async () => {
    const c = chan(IPC.ARTIFACTS_READ_BINARY);
    await c.handler({ absolutePath: '/x', raw: true }, desktopCtx());
    expect(m.readArtifactBytes).toHaveBeenLastCalledWith('/x', { anyFolder: false, maxBytes: undefined, refusePrivate: false, raw: true });
    await c.handler({ absolutePath: '/x', raw: true }, remoteCtx());
    expect(m.readArtifactBytes).toHaveBeenLastCalledWith('/x', { anyFolder: true, maxBytes: undefined, refusePrivate: true, raw: false });
  });

  it('read-binary: the attached-picture read is asked for only by an exact true', async () => {
    const c = chan(IPC.ARTIFACTS_READ_BINARY);
    await c.handler({ absolutePath: '/x', attachment: 'yes' }, remoteCtx());
    expect(m.readArtifactBytes).toHaveBeenLastCalledWith('/x', { anyFolder: true, maxBytes: undefined, refusePrivate: true, raw: false });
    await c.handler({ absolutePath: '/x', attachment: true }, remoteCtx());
    expect(m.readArtifactBytes).toHaveBeenLastCalledWith('/x', { attachment: true, anyFolder: true, maxBytes: undefined, refusePrivate: true, raw: false });
  });

  it('list-folder and search-content: refusePrivate only for a phone', async () => {
    await chan(IPC.ARTIFACTS_LIST_FOLDER).handler({ projectId: 'p', relDir: 'd', opts: { limit: 2 } }, remoteCtx());
    expect(m.listFolder).toHaveBeenLastCalledWith('p', 'd', { limit: 2, refusePrivate: true });
    await chan(IPC.ARTIFACTS_LIST_FOLDER).handler({ projectId: 'p', relDir: 'd', opts: { limit: 2 } }, desktopCtx());
    expect(m.listFolder).toHaveBeenLastCalledWith('p', 'd', { limit: 2 });
    await chan(IPC.ARTIFACTS_SEARCH_CONTENT).handler({ projectRoot: '/p', query: 'q' }, remoteCtx());
    expect(m.searchArtifactContent).toHaveBeenLastCalledWith('/p', 'q', { refusePrivate: true });
    await chan(IPC.ARTIFACTS_SEARCH_CONTENT).handler({ projectRoot: '/p', query: 'q' }, desktopCtx());
    expect(m.searchArtifactContent).toHaveBeenLastCalledWith('/p', 'q', { refusePrivate: false });
  });

  it('resolve-path: a phone is refused private files, and gets the same look beside the chat', async () => {
    const c = chan(IPC.ARTIFACTS_RESOLVE_PATH);
    await c.handler({ projectRoot: '/p', path: 'a', sessionId: 's' }, remoteCtx());
    expect(m.resolveArtifactPath).toHaveBeenLastCalledWith('/p', 'a', { refusePrivate: true, nearSession: { sessionId: 's', conversationId: undefined } });
    await c.handler({ projectRoot: '/p', path: 'a' }, remoteCtx());
    expect(m.resolveArtifactPath).toHaveBeenLastCalledWith('/p', 'a', { refusePrivate: true });
  });

  it('resolve-path: the computer looks beside the chat only for a real sessionId', async () => {
    const c = chan(IPC.ARTIFACTS_RESOLVE_PATH);
    const ctx = desktopCtx();
    ctx.runtime.sessionState.sessionIdMap.set('s', 'conv-1');
    await c.handler({ projectRoot: '/p', path: 'a', sessionId: 's' }, ctx);
    expect(m.resolveArtifactPath).toHaveBeenLastCalledWith('/p', 'a', { refusePrivate: false, nearSession: { sessionId: 's', conversationId: 'conv-1' } });
    await c.handler({ projectRoot: '/p', path: 'a', sessionId: '' }, ctx);
    expect(m.resolveArtifactPath).toHaveBeenLastCalledWith('/p', 'a', { refusePrivate: false });
    await c.handler({ projectRoot: '/p', path: 'a', sessionId: 42 }, ctx);
    expect(m.resolveArtifactPath).toHaveBeenLastCalledWith('/p', 'a', { refusePrivate: false });
  });

  it('list-session passes a conversation id only when it differs from the desktop id', async () => {
    const c = chan(IPC.ARTIFACTS_LIST_SESSION);
    const ctx = desktopCtx();
    ctx.runtime.sessionState.sessionIdMap.set('same', 'same').set('resumed', 'conv-2');
    await c.handler({ sessionId: 'same', projectRoot: '/p' }, ctx);
    expect(m.listSessionFiles).toHaveBeenLastCalledWith('same', '/p', undefined);
    await c.handler({ sessionId: 'resumed', projectRoot: '/p' }, ctx);
    expect(m.listSessionFiles).toHaveBeenLastCalledWith('resumed', '/p', 'conv-2');
    await c.handler({ sessionId: 'unmapped', projectRoot: '/p' }, ctx);
    expect(m.listSessionFiles).toHaveBeenLastCalledWith('unmapped', '/p', undefined);
  });
});

describe('watch / unwatch', () => {
  it('guard: refuses an unknown root, and a 5th distinct root per socket, but not a re-watch of one it has', async () => {
    const g = chan(IPC.ARTIFACTS_WATCH_PROJECT).remoteGuard;
    const watchedRoots = new Set(['/a', '/b', '/c', '/d']);
    expect(await g({ projectRoot: '/e' }, remoteCtx({ remote: { watchedRoots } }))).toEqual({ ok: false, error: 'too-many' });
    expect(await g({ projectRoot: '/a' }, remoteCtx({ remote: { watchedRoots } }))).toBeUndefined();
    watchedRoots.delete('/d');
    expect(await g({ projectRoot: '/e' }, remoteCtx({ remote: { watchedRoots } }))).toBeUndefined();
    m.refuseUnknownRoot.mockResolvedValueOnce({ ok: false, error: 'not-allowed', extra: 1 });
    expect(await g({ projectRoot: '/e' }, remoteCtx({ remote: { watchedRoots } }))).toEqual({ ok: false, error: 'not-allowed' });
  });

  it('handler: rejects an empty or non-string root and a window with no sender', async () => {
    const h = chan(IPC.ARTIFACTS_WATCH_PROJECT).handler;
    expect(await h({ projectRoot: '' }, desktopCtx({ sender: { id: 1 } }))).toEqual({ ok: false });
    expect(await h({ projectRoot: 3 }, desktopCtx({ sender: { id: 1 } }))).toEqual({ ok: false });
    expect(await h({ projectRoot: '/p' }, desktopCtx())).toEqual({ ok: false });
    expect(m.watchProject).not.toHaveBeenCalled();
  });

  it('handler: a phone subscribes under its own id and the root is remembered', async () => {
    const watchedRoots = new Set<string>();
    m.watchProject.mockResolvedValue({ ok: true });
    const r = await chan(IPC.ARTIFACTS_WATCH_PROJECT).handler({ projectRoot: '/p' }, remoteCtx({ remote: { watchedRoots, watchSubscriberId: () => -3 } }));
    expect(r).toEqual({ ok: true });
    expect(m.watchProject).toHaveBeenCalledWith('/p', -3);
    expect(watchedRoots.has('/p')).toBe(true);
  });

  it('handler: a window gets exactly one destroyed-listener however often it subscribes, and a destroyed one is dropped', async () => {
    const h = chan(IPC.ARTIFACTS_WATCH_PROJECT).handler;
    const once = vi.fn();
    const sender = { id: 9101, once };
    await h({ projectRoot: '/p' }, desktopCtx({ sender }));
    await h({ projectRoot: '/q' }, desktopCtx({ sender }));
    expect(once).toHaveBeenCalledTimes(1);
    expect(m.watchProject).toHaveBeenCalledWith('/q', 9101);
    once.mock.calls[0][1]();
    expect(m.dropSubscriber).toHaveBeenCalledWith(9101);
    // After destroy, a new subscribe by the same id re-attaches a listener.
    await h({ projectRoot: '/p' }, desktopCtx({ sender }));
    expect(once).toHaveBeenCalledTimes(2);
  });

  it('handler: a page reload or renderer crash releases the old page\'s watch counts (same window id)', async () => {
    const h = chan(IPC.ARTIFACTS_WATCH_PROJECT).handler;
    const on = vi.fn();
    const sender = { id: 9202, once: vi.fn(), on };
    await h({ projectRoot: '/p' }, desktopCtx({ sender }));
    const handlers = Object.fromEntries(on.mock.calls.map(([ev, fn]) => [ev, fn]));
    // Embedded frame or same-page hash change: keep the counts.
    handlers['did-start-navigation']({ isMainFrame: false, isSameDocument: false });
    handlers['did-start-navigation']({ isMainFrame: true, isSameDocument: true });
    expect(m.dropSubscriber).not.toHaveBeenCalled();
    handlers['did-start-navigation']({ isMainFrame: true, isSameDocument: false });
    expect(m.dropSubscriber).toHaveBeenCalledWith(9202);
    m.dropSubscriber.mockClear();
    handlers['render-process-gone']();
    expect(m.dropSubscriber).toHaveBeenCalledWith(9202);
  });

  it('unwatch: a phone with no watcher yet is a no-op ok; with one it unwatches and forgets the root', async () => {
    const h = chan(IPC.ARTIFACTS_UNWATCH_PROJECT).handler;
    const watchedRoots = new Set(['/p']);
    expect(await h({ projectRoot: '/p' }, remoteCtx({ remote: { watchedRoots, currentWatchId: () => undefined } }))).toEqual({ ok: true });
    expect(m.unwatchProject).not.toHaveBeenCalled();
    expect(watchedRoots.has('/p')).toBe(true);
    expect(await h({ projectRoot: '/p' }, remoteCtx({ remote: { watchedRoots, currentWatchId: () => -2 } }))).toEqual({ ok: true });
    expect(m.unwatchProject).toHaveBeenCalledWith('/p', -2);
    expect(watchedRoots.has('/p')).toBe(false);
    expect(await h({ projectRoot: '' }, desktopCtx({ sender: { id: 1 } }))).toEqual({ ok: false });
    expect(await h({ projectRoot: '/p' }, desktopCtx({ sender: { id: 4 } }))).toEqual({ ok: true });
    expect(m.unwatchProject).toHaveBeenLastCalledWith('/p', 4);
  });
});

describe('download', () => {
  const h = () => chan(IPC.ARTIFACTS_DOWNLOAD).handler;
  it('refuses on the computer with the not-remote code', async () => {
    expect(await h()({ absolutePath: '/x' }, desktopCtx())).toEqual({ ok: false, code: 'not-remote' });
  });
  it('uses the record route only for a root the computer (or a live session) shows; otherwise the path alone decides', async () => {
    const mintDownload = vi.fn(async (r: any) => ({ minted: r }));
    const remote = { mintDownload, sessionRoots: () => ['/live'] };
    m.isKnownRoot.mockResolvedValueOnce(true);
    expect(await h()({ absolutePath: '/p/a', projectRoot: '/p', artifactId: 'a' }, remoteCtx({ remote }))).toEqual({ minted: { absolutePath: '/p/a', projectRoot: '/p', artifactId: 'a' } });
    expect(m.isKnownRoot).toHaveBeenLastCalledWith('/p', ['/live']);
    m.isKnownRoot.mockResolvedValueOnce(false);
    expect(await h()({ absolutePath: '/p/a', projectRoot: '/p', artifactId: 'a' }, remoteCtx({ remote }))).toEqual({ minted: { absolutePath: '/p/a' } });
    // No artifactId: the record route is not even considered.
    m.isKnownRoot.mockClear();
    expect(await h()({ absolutePath: '/p/a', projectRoot: '/p' }, remoteCtx({ remote }))).toEqual({ minted: { absolutePath: '/p/a' } });
    expect(m.isKnownRoot).not.toHaveBeenCalled();
    // An undefined payload does not throw.
    expect(await h()(undefined, remoteCtx({ remote }))).toEqual({ minted: { absolutePath: undefined } });
  });
});

describe('append-version', () => {
  const args = { path: 'a.md', kind: 'internal', absolutePath: null, type: 'create', author: 'claude', toolUseId: 'tu1' };
  beforeEach(() => {
    m.ensureProjectCoalesced.mockResolvedValue({ project: { id: 'pid', name: 'Proj' } });
  });
  it('records, invalidates caches after the append, and announces a real edit with the real artifact id', async () => {
    const root = mkTemp('append-root-');
    m.appendVersion.mockResolvedValue({ committed: true, deduped: false, artifactId: 'art-1' });
    const order: string[] = [];
    m.appendVersion.mockImplementation(async () => { order.push('append'); return { committed: true, deduped: false, artifactId: 'art-1' }; });
    m.invalidateSidecarIdCache.mockImplementation(() => order.push('invalidate'));
    const ctx = desktopCtx();
    ctx.runtime.sessionState.sessionIdMap.set('s', 'conv');
    const r = await chan(IPC.ARTIFACTS_APPEND_VERSION).handler({ projectRoot: root, sessionId: 's', args }, ctx);
    expect(r).toEqual({ ok: true, project: { id: 'pid', name: 'Proj' } });
    expect(m.appendVersion).toHaveBeenCalledWith(root, 'pid', 'Proj', expect.objectContaining({ sessionId: 's', conversationId: 'conv', toolUseId: 'tu1' }));
    // The stale-map invalidate must come AFTER the queued append resolves.
    expect(order.lastIndexOf('invalidate')).toBeGreaterThan(order.indexOf('append'));
    expect(m.invalidateDiscoveryCache).toHaveBeenCalledWith(root);
    expect(sendToWindows).toHaveBeenCalledWith(IPC.ARTIFACTS_CHANGED, { projectRoot: root, artifactId: 'art-1', kind: 'create', by: 'claude' });
  });
  // A tapped path can name anything on the computer; what can never be shown must not be left in the chat's file list.
  it.skipIf(process.platform === 'win32')('a tapped path that is not a regular file is refused and leaves no record', async () => {
    const dir = mkTemp('yc-append-');
    execFileSync('mkfifo', [path.join(dir, 'pipe')]);
    fs.symlinkSync('/dev/zero', path.join(dir, 'device-link'));
    const tap = (p: object) => chan(IPC.ARTIFACTS_APPEND_VERSION).handler({ projectRoot: dir, sessionId: 's', args: { type: 'read', author: 'user', ...p } }, desktopCtx());
    for (const absolutePath of ['/dev/zero', path.join(dir, 'pipe'), path.join(dir, 'device-link'), dir]) {
      expect(await tap({ path: 'x', kind: 'external', absolutePath }), absolutePath).toEqual({ ok: false, error: 'not-a-file' });
    }
    expect(await tap({ path: 'pipe', kind: 'internal', absolutePath: null })).toEqual({ ok: false, error: 'not-a-file' });
    expect(m.ensureProjectCoalesced).not.toHaveBeenCalled();
    expect(m.appendVersion).not.toHaveBeenCalled();
    expect(sendToWindows).not.toHaveBeenCalled();
  });

  it('a tapped ordinary file, and one that is already gone, are recorded as before', async () => {
    m.appendVersion.mockResolvedValue({ committed: true, deduped: false, artifactId: 'art-1' });
    const dir = mkTemp('yc-append-');
    fs.writeFileSync(path.join(dir, 'a.md'), 'x');
    for (const name of ['a.md', 'gone.md']) {
      const r = await chan(IPC.ARTIFACTS_APPEND_VERSION).handler({ projectRoot: dir, sessionId: 's', args: { path: name, kind: 'external', absolutePath: path.join(dir, name), type: 'read', author: 'user' } }, desktopCtx());
      expect(r, name).toMatchObject({ ok: true });
    }
    expect(m.appendVersion).toHaveBeenCalledTimes(2);
  });

  it('a deduped (replayed) append announces nothing, and a blank toolUseId is dropped', async () => {
    m.appendVersion.mockResolvedValue({ committed: false, deduped: true, artifactId: 'art-1' });
    const r = await chan(IPC.ARTIFACTS_APPEND_VERSION).handler({ projectRoot: mkTemp('append-root-'), sessionId: 's', args: { ...args, toolUseId: '' } }, desktopCtx());
    expect(r.ok).toBe(false);
    expect(sendToWindows).not.toHaveBeenCalled();
    expect(m.appendVersion.mock.calls[0][3].toolUseId).toBeUndefined();
  });
  // WHY: a chat watched from another computer replays its writes with that computer's folder path; recording one used to create the folder here, which made "Continue here" think the project was present.
  it('never creates a folder that is not on this computer', async () => {
    const missing = path.join(mkTemp('append-root-'), 'other-computers-project');
    const r = await chan(IPC.ARTIFACTS_APPEND_VERSION).handler({ projectRoot: missing, sessionId: 's', args }, desktopCtx());
    expect(r).toEqual({ ok: false, project: undefined });
    expect(fs.existsSync(missing)).toBe(false);
    expect(m.ensureProjectCoalesced).not.toHaveBeenCalled();
    expect(m.appendVersion).not.toHaveBeenCalled();
  });
});

describe('rename / remove-record broadcast only on success', () => {
  it.each([[IPC.ARTIFACTS_RENAME, 'renameArtifact', 'rename'], [IPC.ARTIFACTS_REMOVE_RECORD, 'removeArtifactRecord', 'remove']] as const)('%s', async (name, svc, kind) => {
    (m as any)[svc].mockResolvedValueOnce({ ok: false, error: 'nope' });
    expect(await chan(name).handler({ projectRoot: '/p', artifactId: 'a', newName: 'n' }, desktopCtx())).toEqual({ ok: false, error: 'nope' });
    expect(sendToWindows).not.toHaveBeenCalled();
    expect(m.invalidateSidecarIdCache).toHaveBeenCalledWith('/p');
    (m as any)[svc].mockResolvedValueOnce({ ok: true });
    await chan(name).handler({ projectRoot: '/p', artifactId: 'a', newName: 'n' }, desktopCtx());
    expect(sendToWindows).toHaveBeenCalledWith(IPC.ARTIFACTS_CHANGED, { projectRoot: '/p', artifactId: 'a', kind, by: 'user' });
  });
});

describe('save', () => {
  let root: string;
  beforeEach(() => {
    root = mkTemp('yc-art-save-');
    m.readSidecarShared.mockResolvedValue(null);
    m.judgeRecordLocation.mockResolvedValue(null);
    m.authorizeArtifactWrite.mockImplementation(async ({ fullPath }: any) => ({ ok: true, realPath: fullPath }));
  });
  const save = (p: any, ctx = desktopCtx()) => chan(IPC.ARTIFACTS_SAVE).handler({ projectRoot: root, projectId: 'pid', projectName: 'Proj', sessionId: 's', ...p }, ctx);

  it('rejects a discovered id that escapes the folder without consulting the authorizer or writing', async () => {
    const outside = path.join(path.dirname(root), `${path.basename(root)}-evil.txt`);
    expect(await save({ artifactId: '../' + path.basename(root) + '-evil.txt', content: 'x' })).toEqual({ ok: false, error: 'artifact-not-found' });
    expect(m.authorizeArtifactWrite).not.toHaveBeenCalled();
    expect(fs.existsSync(outside)).toBe(false);
  });

  it('writes a discovered file atomically, leaves no tmp, never touches the sidecar, and announces the edit', async () => {
    fs.writeFileSync(path.join(root, 'doc.md'), 'old');
    const r = await save({ artifactId: 'doc.md', content: 'new text', baseMtimeMs: 123, confirmed: true });
    expect(r.ok).toBe(true);
    expect(typeof r.mtimeMs).toBe('number');
    expect(fs.readFileSync(path.join(root, 'doc.md'), 'utf8')).toBe('new text');
    expect(fs.readdirSync(root)).toEqual(['doc.md']);
    expect(m.authorizeArtifactWrite).toHaveBeenCalledWith({ projectRoot: root, fullPath: path.join(root, 'doc.md'), mustStayInRoot: true, baseMtimeMs: 123, confirmed: true });
    expect(m.noteOwnWrite).toHaveBeenCalledWith(path.join(root, 'doc.md'));
    expect(m.appendVersion).not.toHaveBeenCalled();
    expect(m.invalidateDiscoveryCache).toHaveBeenCalledWith(root);
    expect(sendToWindows).toHaveBeenCalledWith(IPC.ARTIFACTS_CHANGED, { projectRoot: root, artifactId: 'doc.md', kind: 'edit', by: 'user' });
  });

  // WHY skipIf: Windows has no executable/private mode bits (chmod only toggles read-only), so this is POSIX-only.
  it.skipIf(process.platform === 'win32')('keeps the original file permissions (executable bit, private mode) when saving', async () => {
    const f = path.join(root, 'run.sh');
    fs.writeFileSync(f, 'old');
    fs.chmodSync(f, 0o755);
    expect((await save({ artifactId: 'run.sh', content: 'new' })).ok).toBe(true);
    expect(fs.statSync(f).mode & 0o777).toBe(0o755);
    fs.chmodSync(f, 0o600);
    await save({ artifactId: 'run.sh', content: 'newer' });
    expect(fs.statSync(f).mode & 0o777).toBe(0o600);
  });

  // Network and FUSE folders can refuse chmod: the mode was only being kept, so the save still happens.
  it('saves where the folder refuses to set permissions', async () => {
    fs.writeFileSync(path.join(root, 'n.md'), 'old');
    vi.spyOn(fs.promises, 'chmod').mockRejectedValueOnce(Object.assign(new Error('not supported'), { code: 'ENOTSUP' }));
    expect((await save({ artifactId: 'n.md', content: 'new' })).ok).toBe(true);
    expect(fs.readFileSync(path.join(root, 'n.md'), 'utf8')).toBe('new');
    vi.restoreAllMocks();
  });

  it('reports a written file as saved even when its history cannot be updated', async () => {
    fs.writeFileSync(path.join(root, 'a.md'), 'old');
    m.readSidecarShared.mockResolvedValue({ artifacts: [{ id: 'rec1', kind: 'internal', path: 'a.md', absolutePath: null }] });
    m.appendVersion.mockRejectedValueOnce(new Error('disk full'));
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await save({ artifactId: 'rec1', content: 'v2' })).toMatchObject({ ok: true, mtimeMs: expect.any(Number) });
    expect(fs.readFileSync(path.join(root, 'a.md'), 'utf8')).toBe('v2');
  });

  it('saves a file whose name is close to the system limit', async () => {
    const name = `${'a'.repeat(237)}.md`;
    fs.writeFileSync(path.join(root, name), 'old');
    expect((await save({ artifactId: name, content: 'new' })).ok).toBe(true);
    expect(fs.readdirSync(root)).toEqual([name]);
  });

  // Replacing the file by rename would get round the lock the person put on it.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('does not replace a file locked as read-only', async () => {
    const f = path.join(root, 'locked.md');
    fs.writeFileSync(f, 'old');
    fs.chmodSync(f, 0o444);
    expect(await save({ artifactId: 'locked.md', content: 'new' })).toEqual({ ok: false, error: 'not-writable' });
    expect(fs.readFileSync(f, 'utf8')).toBe('old');
    expect(sendToWindows).not.toHaveBeenCalled();
  });

  it('returns the authorizer refusal untouched and writes nothing', async () => {
    fs.writeFileSync(path.join(root, 'doc.md'), 'old');
    m.authorizeArtifactWrite.mockResolvedValueOnce({ ok: false, error: 'conflict' });
    expect(await save({ artifactId: 'doc.md', content: 'new' })).toEqual({ ok: false, error: 'conflict' });
    expect(fs.readFileSync(path.join(root, 'doc.md'), 'utf8')).toBe('old');
    expect(sendToWindows).not.toHaveBeenCalled();
  });

  it('a tracked internal record saves, is held to the folder, and appends a user edit version (not the discovery path)', async () => {
    fs.writeFileSync(path.join(root, 'a.md'), 'old');
    m.readSidecarShared.mockResolvedValue({ artifacts: [{ id: 'rec1', kind: 'internal', path: 'a.md', absolutePath: null }] });
    await save({ artifactId: 'rec1', content: 'v2' });
    expect(m.authorizeArtifactWrite).toHaveBeenCalledWith(expect.objectContaining({ fullPath: path.join(root, 'a.md'), mustStayInRoot: true }));
    expect(m.appendVersion).toHaveBeenCalledWith(root, 'pid', 'Proj', { path: 'a.md', kind: 'internal', absolutePath: null, sessionId: 's', type: 'edit', author: 'user' });
    expect(m.invalidateDiscoveryCache).not.toHaveBeenCalled();
  });

  it('a tracked external record is written at its absolute path and is not forced inside the folder', async () => {
    const ext = mkTemp('yc-art-ext-');
    fs.writeFileSync(path.join(ext, 'e.md'), 'old');
    m.readSidecarShared.mockResolvedValue({ artifacts: [{ id: 'ext', kind: 'external', path: 'e.md', absolutePath: path.join(ext, 'e.md') }] });
    await save({ artifactId: 'ext', content: 'ext-new' });
    expect(m.authorizeArtifactWrite).toHaveBeenCalledWith(expect.objectContaining({ fullPath: path.join(ext, 'e.md'), mustStayInRoot: false }));
    expect(fs.readFileSync(path.join(ext, 'e.md'), 'utf8')).toBe('ext-new');
  });

  it('a corrupted sidecar is treated as no record (discovered-file path)', async () => {
    fs.writeFileSync(path.join(root, 'doc.md'), 'old');
    m.readSidecarShared.mockResolvedValue({ corrupted: true });
    expect((await save({ artifactId: 'doc.md', content: 'n' })).ok).toBe(true);
    expect(m.appendVersion).not.toHaveBeenCalled();
  });

  it('a record whose real location is missing answers artifact-not-found; any other judged refusal passes through', async () => {
    m.readSidecarShared.mockResolvedValue({ artifacts: [{ id: 'r', kind: 'internal', path: 'a.md', absolutePath: null }] });
    m.judgeRecordLocation.mockResolvedValueOnce({ ok: false, error: 'missing' });
    expect(await save({ artifactId: 'r', content: 'x' })).toEqual({ ok: false, error: 'artifact-not-found' });
    m.judgeRecordLocation.mockResolvedValueOnce({ ok: false, error: 'not-allowed' });
    expect(await save({ artifactId: 'r', content: 'x' })).toEqual({ ok: false, error: 'not-allowed' });
    expect(m.authorizeArtifactWrite).not.toHaveBeenCalled();
  });

  it('a judged (resolved) record location is what gets authorized', async () => {
    m.readSidecarShared.mockResolvedValue({ artifacts: [{ id: 'r', kind: 'internal', path: '../x.md', absolutePath: null }] });
    const real = path.join(root, 'real.md');
    fs.writeFileSync(real, 'old');
    m.judgeRecordLocation.mockResolvedValueOnce({ ok: true, realPath: real });
    await save({ artifactId: 'r', content: 'z' });
    expect(m.authorizeArtifactWrite).toHaveBeenCalledWith(expect.objectContaining({ fullPath: real }));
  });

  it('a failed write rethrows and leaves no tmp file behind', async () => {
    m.authorizeArtifactWrite.mockResolvedValueOnce({ ok: true, realPath: path.join(root, 'no-such-dir', 'f.md') });
    await expect(save({ artifactId: 'f.md', content: 'x' })).rejects.toThrow();
    expect(sendToWindows).not.toHaveBeenCalled();
    expect(fs.readdirSync(root)).toEqual([]);
  });
});

describe('include / exclude (legacy pins)', () => {
  const sidecar = (over: any = {}) => ({ updatedAt: 't0', manualIncludes: [], manualExcludes: [], artifacts: [], ...over });
  beforeEach(() => {
    m.ensureProject.mockResolvedValue({ project: { id: 'pid', name: 'P' } });
    m.appendVersion.mockResolvedValue({ artifactId: 'aid' });
    m.writeSidecar.mockResolvedValue({ committed: true });
  });

  it('exclude: drops the pin, adds a sticky exclude once, and reports sidecar-missing for a corrupted or absent sidecar', async () => {
    const sc = sidecar({ manualIncludes: [{ path: '/e/x.md' }], manualExcludes: ['/e/x.md'] });
    m.readSidecar.mockResolvedValue(sc);
    expect(await chan(IPC.ARTIFACTS_EXCLUDE).handler({ projectRoot: '/p', canonicalPath: '/e/x.md' }, desktopCtx())).toEqual({ ok: true });
    expect(sc.manualIncludes).toEqual([]);
    expect(sc.manualExcludes).toEqual(['/e/x.md']); // not duplicated
    expect(sendToWindows).toHaveBeenCalledWith(IPC.ARTIFACTS_CHANGED, { projectRoot: '/p', artifactId: null, kind: 'exclude', by: 'user' });
    m.readSidecar.mockResolvedValue({ corrupted: true });
    expect(await chan(IPC.ARTIFACTS_EXCLUDE).handler({ projectRoot: '/p', canonicalPath: '/e/x.md' }, desktopCtx())).toEqual({ ok: false, error: 'sidecar-missing' });
    m.readSidecar.mockResolvedValue(null);
    expect(await chan(IPC.ARTIFACTS_EXCLUDE).handler({ projectRoot: '/p', canonicalPath: '/e/x.md' }, desktopCtx())).toEqual({ ok: false, error: 'sidecar-missing' });
  });

  it('exclude: normalizes a relative path against the project root and retries a lost compare-and-swap up to 5 times', async () => {
    m.readSidecar.mockImplementation(async () => sidecar());
    m.writeSidecar.mockResolvedValue({ committed: false });
    await chan(IPC.ARTIFACTS_EXCLUDE).handler({ projectRoot: '/p', canonicalPath: 'sub\\f.md' }, desktopCtx());
    expect(m.writeSidecar).toHaveBeenCalledTimes(5);
    expect(m.writeSidecar.mock.calls[0][2].manualExcludes).toEqual(['/p/sub/f.md']);
    expect(m.writeSidecar.mock.calls[0][1]).toBe('t0');
  });

  it('include: an external file is pinned by absolute path with its basename as the record path', async () => {
    const sc = sidecar({ manualExcludes: ['/ext/n.md'] });
    m.readSidecar.mockResolvedValue(sc);
    expect(await chan(IPC.ARTIFACTS_INCLUDE_EXTERNAL).handler({ projectRoot: '/p', absolutePath: '/ext/n.md' }, desktopCtx())).toEqual({ ok: true });
    expect(m.appendVersion).toHaveBeenCalledWith('/p', 'pid', 'P', expect.objectContaining({ path: 'n.md', kind: 'external', absolutePath: '/ext/n.md', type: 'read', author: 'user', sessionId: 'manual-include' }));
    expect(sc.manualIncludes.map((i: any) => i.path)).toEqual(['/ext/n.md']);
    expect(sc.manualExcludes).toEqual([]); // standing exclude cleared
    expect(sendToWindows).toHaveBeenCalledWith(IPC.ARTIFACTS_CHANGED, { projectRoot: '/p', artifactId: 'aid', kind: 'include', by: 'user' });
  });

  it('include: a file inside the project is an internal record with a root-relative path; a lookalike sibling folder is external', async () => {
    m.readSidecar.mockResolvedValue(sidecar());
    await chan(IPC.ARTIFACTS_INCLUDE_EXTERNAL).handler({ projectRoot: '/p', absolutePath: '/p/docs/a.md' }, desktopCtx());
    expect(m.appendVersion).toHaveBeenLastCalledWith('/p', 'pid', 'P', expect.objectContaining({ path: 'docs/a.md', kind: 'internal', absolutePath: null }));
    await chan(IPC.ARTIFACTS_INCLUDE_EXTERNAL).handler({ projectRoot: '/p', absolutePath: '/p-other/a.md' }, desktopCtx());
    expect(m.appendVersion).toHaveBeenLastCalledWith('/p', 'pid', 'P', expect.objectContaining({ path: 'a.md', kind: 'external', absolutePath: '/p-other/a.md' }));
  });

  it('include: an already-pinned, not-excluded file is not rewritten; a missing sidecar fails', async () => {
    m.readSidecar.mockResolvedValue(sidecar({ manualIncludes: [{ path: '/ext/n.md' }] }));
    await chan(IPC.ARTIFACTS_INCLUDE_EXTERNAL).handler({ projectRoot: '/p', absolutePath: '/ext/n.md' }, desktopCtx());
    expect(m.writeSidecar).not.toHaveBeenCalled();
    m.readSidecar.mockResolvedValue(null);
    expect(await chan(IPC.ARTIFACTS_INCLUDE_EXTERNAL).handler({ projectRoot: '/p', absolutePath: '/ext/n.md' }, desktopCtx())).toEqual({ ok: false, error: 'sidecar-missing' });
  });
});

describe('delete-project', () => {
  it('answers project-not-found without removing anything', async () => {
    m.listProjects.mockResolvedValue([{ id: 'other', path: '/o' }]);
    expect(await chan(IPC.ARTIFACTS_DELETE_PROJECT).handler({ projectId: 'x', deleteSidecar: true }, desktopCtx())).toEqual({ ok: false, error: 'project-not-found' });
    expect(m.removeProject).not.toHaveBeenCalled();
  });
  it('removes the index entry only by default, and also the sidecar file on request (tolerating one already gone)', async () => {
    const dir = mkTemp('yc-art-del-');
    fs.mkdirSync(path.join(dir, '.youcoded'));
    fs.writeFileSync(path.join(dir, '.youcoded', 'artifacts.json'), '{}');
    fs.writeFileSync(path.join(dir, 'keep.md'), 'user file');
    m.listProjects.mockResolvedValue([{ id: 'p1', path: dir }]);
    const h = chan(IPC.ARTIFACTS_DELETE_PROJECT).handler;
    expect(await h({ projectId: 'p1' }, desktopCtx())).toEqual({ ok: true });
    expect(m.removeProject).toHaveBeenCalledWith(expect.any(String), 'p1');
    expect(fs.existsSync(path.join(dir, '.youcoded', 'artifacts.json'))).toBe(true);
    expect(await h({ projectId: 'p1', deleteSidecar: true }, desktopCtx())).toEqual({ ok: true });
    expect(fs.existsSync(path.join(dir, '.youcoded', 'artifacts.json'))).toBe(false);
    expect(fs.readFileSync(path.join(dir, 'keep.md'), 'utf8')).toBe('user file');
    expect(await h({ projectId: 'p1', deleteSidecar: true }, desktopCtx())).toEqual({ ok: true });
  });
});

describe('import-file', () => {
  it('forwards exactly the policy fields the renderer disclosed', async () => {
    m.importFile.mockResolvedValue({ ok: true });
    await chan(IPC.ARTIFACTS_IMPORT_FILE).handler({ projectRoot: '/p', sourcePath: '/s', destDir: 'd', opts: { mode: 'copy', onCollision: 'replace', disclosedCollisions: ['a.md'], extra: 1 } }, desktopCtx());
    expect(m.importFile).toHaveBeenCalledWith({ projectRoot: '/p', sourcePath: '/s', destDir: 'd', mode: 'copy', onCollision: 'replace', disclosedCollisions: ['a.md'] });
  });
});

describe('restoring an earlier version', () => {
  it('records the change, so the file list redraws its little picture', async () => {
    const record = { id: 'a1', path: 'notes.txt', kind: 'internal', lastModified: '2026-01-01T00:00:00.000Z', versions: [] };
    m.readSidecarShared.mockResolvedValue({ projectId: 'p1', name: 'garden', artifacts: [record] });
    m.judgeRecordLocation.mockResolvedValue({ ok: true, realPath: '/p/notes.txt' });
    m.restoreVersionStore.mockResolvedValue({ ok: true });
    m.appendVersion.mockResolvedValue({ committed: true, artifactId: 'a1' });
    await chan(IPC.ARTIFACTS_RESTORE_VERSION).handler({ projectRoot: '/p', artifactId: 'a1', versionId: 'v1' }, desktopCtx());
    expect(m.appendVersion).toHaveBeenCalledWith('/p', 'p1', 'garden', expect.objectContaining({ path: 'notes.txt', type: 'edit', author: 'user' }));
  });
});

describe('resolve-path and a file attached on another device', () => {
  it('a screen is offered the copy held of the version that message sent, from that chat only; with no folder the path is not looked at', async () => {
    const { activeMeshUi, setActiveMeshUi } = await import('../src/main/mesh/active');
    const before = activeMeshUi(); const asked: unknown[] = [];
    setActiveMeshUi({ chatKeyFor: (kind: string, id: string) => `${kind}:${id}`, attachmentCopy: async (_p: string, o: { at?: number }) => { asked.push(o); return { copy: `/mesh/copy/${o.at ?? 'newest'}.png`, use: true }; } } as never);
    try {
      const c = chan(IPC.ARTIFACTS_RESOLVE_PATH);
      m.resolveArtifactPath.mockResolvedValue({ ok: false, error: 'outside-project' });
      expect(await c.handler({ projectRoot: '/p', path: '/not/here/shot.png', at: 7 }, desktopCtx())).toEqual({ ok: false, error: 'outside-project', copy: '/mesh/copy/7.png', use: true });
      m.resolveArtifactPath.mockClear();
      expect(await c.handler({ projectRoot: '', path: '/not/here/shot.png', sessionId: 'preview:abc' }, remoteCtx())).toEqual({ ok: false, error: 'not-found', copy: '/mesh/copy/newest.png', use: true });
      expect(m.resolveArtifactPath).not.toHaveBeenCalled();
      expect(asked.at(-1)).toMatchObject({ lookAtPath: false, chats: expect.arrayContaining(['claude-code:abc', 'native:abc']) });
    } finally { setActiveMeshUi(before as never); }
  });
});
