// What happens when a person taps a file name in chat (or the assistant's finished file opens by itself).
// openFilepath is the ONE resolve-and-open path: a tap opens the side drawer up front, an auto-open
// (`drawerOpensImmediately: false`) shows nothing until a file matches. The host answers one question per path
// (artifacts:resolve-path); an older host that cannot answer falls back to listing the project. A test that
// installs NO `resolvePath` stub is such an older bridge.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { openFilepath } from '../src/renderer/hooks/useOpenFilepath';
import { setConnectionMode } from '../src/renderer/platform';
import { DESKTOP_WINDOW_CAPABILITIES, REMOTE_SCREEN_CAPABILITIES } from '../src/shared/capabilities';
import type { ArtifactState } from '../src/renderer/state/artifact-tracker';
import type { ArtifactAction } from '../src/renderer/state/artifact-actions';
import type { ArtifactRecord } from '../src/shared/artifacts/types';

const record = (id: string, path: string): ArtifactRecord =>
  ({ id, kind: 'internal', path, absolutePath: null } as unknown as ArtifactRecord);

/** The record the host answers for an on-disk file nobody tracked. */
const discoveredRecord = (path: string): ArtifactRecord => ({
  id: path, path, kind: 'internal', absolutePath: null, lastModified: '',
  status: 'active', versions: [], comments: [], tags: [], discovered: true,
});

type Stubs = {
  listProject?: (cwd: string) => Promise<any>;
  listAllFiles?: (cwd: string) => Promise<any>;
  listSession?: (sessionId: string, cwd: string) => Promise<any>;
  resolvePath?: (cwd: string, path: string, sessionId?: string) => Promise<any>;
};

let originalWindow: unknown;
const savedWindow = () => { if (originalWindow === undefined) originalWindow = (globalThis as any).window ?? null; };
afterEach(() => {
  setConnectionMode('local');
  if (originalWindow === null) delete (globalThis as any).window; else if (originalWindow) (globalThis as any).window = originalWindow;
  originalWindow = undefined;
});

/** One chat (s1, in `cwd` unless null) and a fake host; `mode` picks the screen the host would describe. */
function setup(stubs: Stubs = {}, { cwd = '/proj', mode = 'local', olderHost = false, sessionArtifacts = {} as ArtifactState['sessionArtifacts'], extraCwd = {} as Record<string, string> } = {}) {
  savedWindow();
  setConnectionMode(mode as 'local' | 'remote');
  const fns = {
    listProject: vi.fn(stubs.listProject ?? (async () => ({ ok: true, artifacts: [] }))),
    listAllFiles: vi.fn(stubs.listAllFiles ?? (async () => ({ ok: true, files: [] }))),
    listSession: vi.fn(stubs.listSession ?? (async () => ({ ok: true, artifacts: [] }))),
    appendVersion: vi.fn(async () => ({ ok: true })),
    resolvePath: stubs.resolvePath ? vi.fn(stubs.resolvePath) : undefined,
  };
  (globalThis as any).window = {
    ...(globalThis as any).window,
    claude: {
      // Today's computers let a paired screen write (`projectWrites`); an older one does not.
      capabilities: mode === 'remote' ? { ...REMOTE_SCREEN_CAPABILITIES, projectWrites: !olderHost } : DESKTOP_WINDOW_CAPABILITIES,
      artifacts: { ...fns },
    },
  };
  if (!fns.resolvePath) delete (globalThis as any).window.claude.artifacts.resolvePath; // an older bridge has no such channel
  const dispatched: ArtifactAction[] = [];
  const ctx = {
    state: { sessionArtifacts, sessionCwd: { ...(cwd ? { s1: cwd } : {}), ...extraCwd } } as unknown as ArtifactState,
    dispatch: (a: ArtifactAction) => dispatched.push(a),
  };
  return { ...fns, ctx, dispatched };
}

const types = (d: ArtifactAction[]) => d.map((a) => a.type);
const selectedIds = (d: ArtifactAction[]) => d.filter((a) => a.type === 'ACTIVE_ARTIFACT_SET').map((a) => (a as any).artifactId);
const last = (d: ArtifactAction[]) => d[d.length - 1] as any;
const failureOf = (d: ArtifactAction[]) => (d.find((a) => a.type === 'PILL_RESOLVE_FAILED') as any)?.message as string | undefined;
/** A lookup that answers only when the test lets it. */
function gate() {
  const release: Record<string, (v: any) => void> = {};
  return { release, resolvePath: (_c: string, p: string) => new Promise<any>((r) => { release[p] = r; }) };
}

describe('tapping a file name when the host cannot answer one path (older bridge)', () => {
  const DEFERRED = { drawerOpensImmediately: false };
  const START = ['DRAWER_OPENED', 'PILL_ERROR_CLEARED', 'PILL_RESOLVE_STARTED'];
  // WHY the order matters: the drawer must be open (tap) or stay untouched (auto-open) at exactly these moments.
  it.each([
    ['tap, path the host can never artifactify (~)', '~/no-such-file.md', undefined, {}, [...START, 'PILL_RESOLVE_FAILED']],
    ['tap, file recorded but not listed back', '/proj/orphan.md', undefined, {}, [...START, 'SESSION_ARTIFACTS_LOADED', 'PILL_RESOLVE_FAILED']],
    ['tap, file recorded and listed back', '/proj/new-doc.md', undefined, { listSession: async () => ({ ok: true, artifacts: [record('art-5', 'new-doc.md')] }) }, [...START, 'SESSION_ARTIFACTS_LOADED', 'ACTIVE_ARTIFACT_SET'], 'art-5'],
    ['auto-open, file in the chat\'s own list', 'a.md', DEFERRED, 'session', ['DRAWER_OPENED', 'ACTIVE_ARTIFACT_SET'], 'art-1'],
    ['auto-open, file in the project list', 'b.md', DEFERRED, { listProject: async () => ({ ok: true, artifacts: [record('art-2', 'b.md')] }) }, ['DRAWER_OPENED', 'SESSION_ARTIFACT_UPSERTED', 'ACTIVE_ARTIFACT_SET'], 'art-2'],
    ['auto-open, nothing matches: nothing dispatched', '/proj/nowhere.md', DEFERRED, {}, []],
    ['auto-open, recorded and listed back', '/proj/new-doc.md', DEFERRED, { listSession: async () => ({ ok: true, artifacts: [record('art-6', 'new-doc.md')] }) }, ['DRAWER_OPENED', 'SESSION_ARTIFACTS_LOADED', 'ACTIVE_ARTIFACT_SET'], 'art-6'],
  ] as Array<[string, string, any, any, string[], string?]>)('%s', async (_n, p, opts, stubs, expected, id) => {
    const s = setup(stubs === 'session' ? {} : stubs, { sessionArtifacts: stubs === 'session' ? { s1: [record('art-1', 'a.md')] } : {} });
    await openFilepath(s.ctx, 's1', p, opts);
    expect(types(s.dispatched)).toEqual(expected);
    if (id) expect(selectedIds(s.dispatched)).toEqual([id]);
  });

  it('a tap opens the drawer and the pending note at once, before any answer arrives', async () => {
    let resolveProject!: (v: any) => void;
    const s = setup({ listProject: () => new Promise((r) => { resolveProject = r; }) });
    const p = openFilepath(s.ctx, 's1', '/proj/a.md');
    expect(types(s.dispatched)).toEqual(START);
    resolveProject({ ok: true, artifacts: [] });
    await p;
  });

  it('an auto-open in a chat with no known folder does nothing at all', async () => {
    const s = setup({}, { cwd: null as any });
    await openFilepath(s.ctx, 's1', '/proj/x.md', DEFERRED);
    expect(s.dispatched).toEqual([]);
  });

  it.each([
    ['tracked hit: the full-disk scan never runs', [record('art-3', 'c.md')], [], 'art-3', 0],
    ['tracked miss: the scan runs and its match is used', [], [record('art-4', 'c.md')], 'art-4', 1],
  ])('the cheap tracked list is asked first (%s)', async (_n, tracked, scanned, id, scans) => {
    const s = setup({ listProject: async () => ({ ok: true, artifacts: tracked }), listAllFiles: async () => ({ ok: true, files: scanned }) });
    await openFilepath(s.ctx, 's1', 'c.md');
    expect(s.listProject).toHaveBeenCalledTimes(1);
    expect(s.listAllFiles).toHaveBeenCalledTimes(scans);
    expect(selectedIds(s.dispatched)).toContain(id);
  });

  it('an auto-open on a tracked miss never selects the throwaway record from the scan; it opens the saved one', async () => {
    // WHY: a discovered record's id is a relative path a tracker refresh would wipe from under the selection.
    const s = setup({
      listAllFiles: async () => ({ ok: true, files: [record('e.md', 'e.md')] }),
      listSession: async () => ({ ok: true, artifacts: [record('art-9', 'e.md')] }),
    });
    await openFilepath(s.ctx, 's1', '/proj/e.md', DEFERRED);
    expect(s.listProject).toHaveBeenCalledTimes(1);
    expect(s.listAllFiles).not.toHaveBeenCalled();
    expect(s.appendVersion).toHaveBeenCalledTimes(1);
    expect(selectedIds(s.dispatched)).toEqual(['art-9']);
  });

  it('a host that rejects the lookup (older host, timeout) falls back to the list lookup; so does the Android app\'s not-implemented answer', async () => {
    const rejecting = setup({
      resolvePath: async () => { throw new Error('remote-unsupported: artifacts:resolve-path'); },
      listAllFiles: async () => ({ ok: true, files: [record('d.md', 'd.md')] }),
    });
    await openFilepath(rejecting.ctx, 's1', '/proj/d.md');
    expect(rejecting.listProject).toHaveBeenCalledTimes(1);
    expect(rejecting.listAllFiles).toHaveBeenCalledTimes(1);
    expect(last(rejecting.dispatched)).toMatchObject({ type: 'ACTIVE_ARTIFACT_SET', artifactId: 'd.md' });

    // The bridge RESOLVES this one as data rather than throwing.
    const android = setup({
      resolvePath: async () => ({ ok: false, error: 'not-implemented-on-mobile' }),
      listProject: async () => ({ ok: true, artifacts: [record('art-2', 'b.md')] }),
    });
    await openFilepath(android.ctx, 's1', '/proj/b.md');
    expect(android.listProject).toHaveBeenCalledTimes(1);
    expect(types(android.dispatched)).not.toContain('PILL_RESOLVE_FAILED');
    expect(last(android.dispatched)).toMatchObject({ type: 'ACTIVE_ARTIFACT_SET', artifactId: 'art-2' });
  });
});

// WHY: a phone tap once downloaded the whole project list (~1 MB) and then attempted a write it may not make;
// one host question replaces it.
describe('tapping a file name when the host answers for the one path', () => {
  const WS = '/home/destin/youcoded-dev';
  const TAPPED = `${WS}/wecoded-themes/CLAUDE.md`;

  it('a resolved file opens with no project listing and no write, and not the same-named file at the project root', async () => {
    const s = setup({ resolvePath: async () => ({ ok: true, artifact: discoveredRecord('wecoded-themes/CLAUDE.md') }) },
      { cwd: WS, sessionArtifacts: { s1: [record('root-claude', 'CLAUDE.md')] } });
    await openFilepath(s.ctx, 's1', TAPPED);
    // A tap names its chat, so the host can look beside that chat's files for a short path.
    expect(s.resolvePath).toHaveBeenCalledWith(WS, TAPPED, 's1');
    expect(types(s.dispatched)).toEqual([...['DRAWER_OPENED', 'PILL_ERROR_CLEARED', 'PILL_RESOLVE_STARTED'], 'SESSION_ARTIFACT_UPSERTED', 'ACTIVE_ARTIFACT_SET']);
    expect(selectedIds(s.dispatched)).toEqual(['wecoded-themes/CLAUDE.md']);
    for (const never of [s.listProject, s.listAllFiles, s.appendVersion, s.listSession]) expect(never).not.toHaveBeenCalled();
  });

  it('each refusal ends the pending note as a failure, says its own reason, and never writes', async () => {
    const cases: Array<[mode: 'local' | 'remote', error: string]> = [
      ['local', 'not-found'], ['local', 'not-a-file'], ['local', 'protected-path'],
      ['remote', 'not-allowed'], ['remote', 'not-tracked'], ['remote', 'outside-project'], ['remote', 'EACCES: permission denied'],
    ];
    const seen = new Set<string>();
    for (const [mode, error] of cases) {
      const s = setup({ resolvePath: async () => ({ ok: false, error }) }, { cwd: WS, mode, olderHost: true });
      await openFilepath(s.ctx, 's1', TAPPED);
      expect(last(s.dispatched).type, error).toBe('PILL_RESOLVE_FAILED');
      expect(last(s.dispatched).message, error).not.toMatch(/undefined|NaN/);
      seen.add(failureOf(s.dispatched)!);
      // An unknown code is shown as the host said it.
      if (error.startsWith('EACCES')) expect(failureOf(s.dispatched)).toContain(error);
      expect(s.appendVersion, error).not.toHaveBeenCalled();
      expect(s.listProject, error).not.toHaveBeenCalled();
    }
    expect(seen.size).toBe(cases.length);
  });

  it('a file outside the folder: the desktop records it and opens it; a phone on an older computer gets a note and no write', async () => {
    const desk = setup({
      resolvePath: async () => ({ ok: false, error: 'outside-project' }),
      listSession: async () => ({ ok: true, artifacts: [{ ...record('art-x', 'report.xlsx'), kind: 'external', absolutePath: '/tmp/out/report.xlsx' }] }),
    });
    await openFilepath(desk.ctx, 's1', '/tmp/out/report.xlsx');
    expect(desk.appendVersion).toHaveBeenCalledWith('/proj', 's1', expect.objectContaining({ kind: 'external', absolutePath: '/tmp/out/report.xlsx' }));
    expect(desk.listProject).not.toHaveBeenCalled();
    expect(last(desk.dispatched)).toMatchObject({ type: 'ACTIVE_ARTIFACT_SET', artifactId: 'art-x' });

    const phone = setup({ resolvePath: async () => ({ ok: false, error: 'outside-project' }) }, { mode: 'remote', olderHost: true });
    await openFilepath(phone.ctx, 's1', '/tmp/out/report.xlsx');
    expect(phone.appendVersion).not.toHaveBeenCalled();
    expect(last(phone.dispatched)).toMatchObject({ type: 'PILL_RESOLVE_FAILED' });
  });

  it('over remote access, a file outside the folder opens too; a private one says it stays on the computer', async () => {
    const outside = { resolvePath: async () => ({ ok: false, error: 'outside-project' }) };
    const opened = setup({ ...outside, listSession: async () => ({ ok: true, artifacts: [{ ...record('art-x', 'mid.png'), kind: 'external', absolutePath: '/tmp/out/mid.png' }] }) }, { mode: 'remote' });
    await openFilepath(opened.ctx, 's1', '/tmp/out/mid.png');
    expect(last(opened.dispatched)).toMatchObject({ type: 'ACTIVE_ARTIFACT_SET', artifactId: 'art-x' });

    const refused = setup(outside, { mode: 'remote' });
    refused.appendVersion.mockResolvedValue({ ok: false, error: 'kept-on-computer' } as never);
    await openFilepath(refused.ctx, 's1', '/tmp/out/id_rsa');
    expect(last(refused.dispatched)).toMatchObject({ type: 'PILL_RESOLVE_FAILED', message: expect.stringMatching(/computer/) });
  });

  it('a path outside the folder that is not an ordinary file is said to be that, and nothing is listed', async () => {
    const s = setup({ resolvePath: async () => ({ ok: false, error: 'outside-project' }) });
    s.appendVersion.mockResolvedValue({ ok: false, error: 'not-a-file' } as never);
    await openFilepath(s.ctx, 's1', '/dev/zero');
    expect(s.listSession).not.toHaveBeenCalled();
    expect(last(s.dispatched)).toMatchObject({ type: 'PILL_RESOLVE_FAILED', message: expect.stringContaining('isn’t a file') });
  });

  it('an auto-open: a tracked answer opens with the drawer, a discovered answer is recorded first (desktop) or ignored (older phone host), a refusal is silent', async () => {
    const tracked = { ...record('art-7', 'notes.md'), versions: [{ id: 'v1' }] } as unknown as ArtifactRecord;
    const a = setup({ resolvePath: async () => ({ ok: true, artifact: tracked }) });
    await openFilepath(a.ctx, 's1', '/proj/notes.md', { drawerOpensImmediately: false });
    expect(types(a.dispatched)).toEqual(['DRAWER_OPENED', 'SESSION_ARTIFACT_UPSERTED', 'ACTIVE_ARTIFACT_SET']);
    expect(a.appendVersion).not.toHaveBeenCalled();

    const desk = setup({ resolvePath: async () => ({ ok: true, artifact: discoveredRecord('e.md') }), listSession: async () => ({ ok: true, artifacts: [record('art-9', 'e.md')] }) });
    await openFilepath(desk.ctx, 's1', '/proj/e.md', { drawerOpensImmediately: false });
    expect(desk.appendVersion).toHaveBeenCalledTimes(1);
    expect(selectedIds(desk.dispatched)).toEqual(['art-9']);

    const phone = setup({ resolvePath: async () => ({ ok: true, artifact: discoveredRecord('e.md') }) }, { mode: 'remote', olderHost: true });
    await openFilepath(phone.ctx, 's1', '/proj/e.md', { drawerOpensImmediately: false });
    expect(phone.dispatched).toEqual([]);
    expect(phone.appendVersion).not.toHaveBeenCalled();

    const refused = setup({ resolvePath: async () => ({ ok: false, error: 'not-found' }) });
    await openFilepath(refused.ctx, 's1', '/proj/gone.md', { drawerOpensImmediately: false });
    expect(refused.dispatched).toEqual([]);
  });
});

describe('a slow lookup never lands after a newer one', () => {
  /** Tap A (held open), then tap B (answers at once); returns what is needed to let A answer late. */
  async function tapAThenB(cwds = { s1: '/proj' } as Record<string, string>, bChat = 's1') {
    let releaseA!: (v: any) => void;
    const s = setup({
      resolvePath: (_c, p) => (p.endsWith('/a.md') ? new Promise((r) => { releaseA = r; }) : Promise.resolve({ ok: true, artifact: discoveredRecord('b.md') })),
    }, { extraCwd: cwds });
    const tapA = openFilepath(s.ctx, 's1', '/proj/a.md');
    await openFilepath(s.ctx, bChat, '/proj/b.md');
    return { s, tapA, releaseA };
  }

  it('tap A then tap B: A answering late, with a file or with an outside-folder refusal, changes nothing and records nothing', async () => {
    for (const lateAnswer of [{ ok: true, artifact: discoveredRecord('a.md') }, { ok: false, error: 'outside-project' }]) {
      const { s, tapA, releaseA } = await tapAThenB();
      const afterB = s.dispatched.length;
      releaseA(lateAnswer);
      await tapA;
      expect(s.dispatched.length).toBe(afterB);
      expect(selectedIds(s.dispatched)).toEqual(['b.md']);
      // On the desktop an outside-project answer would record the file; not for a stale tap.
      expect(s.appendVersion).not.toHaveBeenCalled();
    }
  });

  it('a tap in another chat does not cancel this one', async () => {
    const { s, tapA, releaseA } = await tapAThenB({ s1: '/proj', s2: '/proj' }, 's2');
    releaseA({ ok: true, artifact: discoveredRecord('a.md') });
    await tapA;
    expect(s.dispatched).toContainEqual({ type: 'ACTIVE_ARTIFACT_SET', sessionId: 's1', artifactId: 'a.md' });
  });

  it('an auto-open that arrives while a tap is still looking up yields: the tap lands, the auto-open never asks', async () => {
    const g = gate();
    const s = setup({ resolvePath: g.resolvePath });
    const tap = openFilepath(s.ctx, 's1', '/proj/tapped.md');
    await openFilepath(s.ctx, 's1', '/proj/deliverable.md', { drawerOpensImmediately: false });
    expect(s.resolvePath).toHaveBeenCalledTimes(1);
    g.release['/proj/tapped.md']({ ok: true, artifact: discoveredRecord('tapped.md') });
    await tap;
    expect(selectedIds(s.dispatched)).toEqual(['tapped.md']);
  });

  it('a tap during an auto-open wins; the auto-open answering late changes nothing', async () => {
    const g = gate();
    const s = setup({ resolvePath: g.resolvePath });
    const auto = openFilepath(s.ctx, 's1', '/proj/deliverable.md', { drawerOpensImmediately: false });
    const tap = openFilepath(s.ctx, 's1', '/proj/tapped.md');
    g.release['/proj/tapped.md']({ ok: true, artifact: discoveredRecord('tapped.md') });
    await tap;
    const afterTap = s.dispatched.length;
    g.release['/proj/deliverable.md']({ ok: true, artifact: { ...discoveredRecord('deliverable.md'), discovered: undefined } });
    await auto;
    expect(s.dispatched.length).toBe(afterTap);
    expect(selectedIds(s.dispatched)).toEqual(['tapped.md']);
  });
});

// A chat starts in one folder, the assistant works in another and names a file by a path relative to where it was
// working. The host finds it beside the chat's own files.
describe('a short path found beside this chat\'s other files', () => {
  const FOUND = '/home/u/banner/icon6/s-bands.png';
  const external = (id: string, abs: string): ArtifactRecord => ({
    id, path: abs.split('/').pop()!, kind: 'external', absolutePath: abs, lastModified: '', status: 'active', versions: [], comments: [], tags: [],
  });

  it('one match outside the folder is recorded by its FULL location and opened', async () => {
    const s = setup({
      resolvePath: async (_c, p) => (p === FOUND ? { ok: false, error: 'outside-project' } : { ok: false, error: 'not-found', searchedNearby: true, elsewhere: [FOUND] }),
      listSession: async () => ({ ok: true, artifacts: [external('rec-found', FOUND)] }),
    }, { cwd: '/home/u/youcoded-dev' });
    await openFilepath(s.ctx, 's1', 'icon6/s-bands.png');
    expect(s.resolvePath).toHaveBeenNthCalledWith(1, '/home/u/youcoded-dev', 'icon6/s-bands.png', 's1');
    expect(s.appendVersion).toHaveBeenCalledTimes(1);
    expect(JSON.stringify((s.appendVersion.mock.calls[0] as unknown[])[2])).toContain(FOUND);
    expect(selectedIds(s.dispatched)).toEqual(['rec-found']);
    expect(types(s.dispatched)).not.toContain('PILL_RESOLVE_FAILED');
  });

  it('one match inside the folder opens the host\'s record without any write', async () => {
    const inside = '/proj/sub/icon6/s.png';
    const s = setup({ resolvePath: async (_c, p) => (p === inside ? { ok: true, artifact: discoveredRecord('sub/icon6/s.png') } : { ok: false, error: 'not-found', searchedNearby: true, elsewhere: [inside] }) });
    await openFilepath(s.ctx, 's1', 'icon6/s.png');
    expect(s.appendVersion).not.toHaveBeenCalled();
    expect(selectedIds(s.dispatched)).toEqual(['sub/icon6/s.png']);
  });

  it('two matches open nothing and list both places; no match says where it looked', async () => {
    const two = setup({ resolvePath: async () => ({ ok: false, error: 'not-found', searchedNearby: true, elsewhere: ['/a/x/out.png', '/b/x/out.png'] }) });
    await openFilepath(two.ctx, 's1', 'x/out.png');
    expect(two.resolvePath).toHaveBeenCalledTimes(1);
    expect(two.appendVersion).not.toHaveBeenCalled();
    expect(types(two.dispatched)).not.toContain('ACTIVE_ARTIFACT_SET');
    expect(failureOf(two.dispatched)).toContain('/a/x/out.png');
    expect(failureOf(two.dispatched)).toContain('/b/x/out.png');

    const none = setup({ resolvePath: async () => ({ ok: false, error: 'not-found', searchedNearby: true }) });
    await openFilepath(none.ctx, 's1', 'x/out.png');
    expect(failureOf(none.dispatched)).toContain('/proj');
    expect(failureOf(none.dispatched)).not.toBe(failureOf(two.dispatched));
  });

  it('an auto-open never asks for the nearby search and never opens by it', async () => {
    const s = setup({ resolvePath: async () => ({ ok: false, error: 'not-found', searchedNearby: true, elsewhere: ['/a/x/out.png'] }) });
    await openFilepath(s.ctx, 's1', 'x/out.png', { drawerOpensImmediately: false });
    expect(s.resolvePath).toHaveBeenCalledWith('/proj', 'x/out.png');
    expect(s.resolvePath).toHaveBeenCalledTimes(1);
    expect(s.dispatched).toEqual([]);
  });

  it('a newer tap during the second look wins; the found file is not opened', async () => {
    let releaseSecond!: (v: any) => void;
    const s = setup({
      resolvePath: (_c, p) => (p === FOUND ? new Promise((r) => { releaseSecond = r; })
        : p === '/proj/other.md' ? Promise.resolve({ ok: true, artifact: discoveredRecord('other.md') })
          : Promise.resolve({ ok: false, error: 'not-found', searchedNearby: true, elsewhere: [FOUND] })),
    });
    const first = openFilepath(s.ctx, 's1', 'icon6/s-bands.png');
    await vi.waitFor(() => expect(releaseSecond).toBeTypeOf('function'));
    await openFilepath(s.ctx, 's1', '/proj/other.md');
    releaseSecond({ ok: false, error: 'outside-project' });
    await first;
    expect(selectedIds(s.dispatched)).toEqual(['other.md']);
  });
});

// WHY: openFilepath once said "the file wasn't found" for four causes where none of them checked the file exists.
// Each cause must read differently and say what is true for it (compared with each other, never pinned as sentences).
describe('a link that cannot be opened says why', () => {
  async function failureFor(cause: 'unknownFolder' | 'tilde' | 'threw' | 'orphan' | 'timeout') {
    const threw = "Error invoking remote method 'artifacts:list-project': Error: EACCES: permission denied, open '/proj/.youcoded/artifacts.json'";
    const s = cause === 'threw' ? setup({ listProject: async () => { throw new Error(threw); } })
      : cause === 'timeout' ? setup({ resolvePath: async () => { throw new Error('Request artifacts:resolve-path timed out'); } }, { mode: 'remote' })
        : setup({}, { cwd: cause === 'unknownFolder' ? (null as any) : '/proj' });
    const name = { unknownFolder: 'notes.md', tilde: '~/notes.md', threw: '/proj/notes.md', orphan: '/proj/orphan.md', timeout: '/proj/a.md' }[cause];
    await openFilepath(s.ctx, 's1', name);
    return { msg: failureOf(s.dispatched) ?? '', s };
  }

  it('every cause gives its own message that names the file', async () => {
    const got = {
      unknownFolder: await failureFor('unknownFolder'), tilde: await failureFor('tilde'),
      threw: await failureFor('threw'), orphan: await failureFor('orphan'), timeout: await failureFor('timeout'),
    };
    expect(new Set(Object.values(got).map((g) => g.msg)).size).toBe(5);
    expect(got.unknownFolder.msg).toContain('notes.md');
    expect(got.tilde.msg).toContain('notes.md');
    expect(got.tilde.msg).toMatch(/~/);
    expect(got.orphan.msg).toContain('orphan.md');
    // The reason from the bridge, without the transport wrapper around it.
    expect(got.threw.msg).toContain('EACCES: permission denied');
    expect(got.threw.msg).not.toMatch(/Error invoking remote method/);
    // A timeout shows what happened and does NOT fall back to downloading the project list.
    expect(got.timeout.msg).toContain('timed out');
    expect(got.timeout.s.listProject).not.toHaveBeenCalled();
    expect(got.timeout.s.listAllFiles).not.toHaveBeenCalled();
  });

  it('on the desktop, a ~ path outside the folder is refused with a note and nothing recorded', async () => {
    const s = setup({ resolvePath: async () => ({ ok: false, error: 'outside-project' }) });
    await openFilepath(s.ctx, 's1', '~/Downloads/report.md');
    expect(last(s.dispatched).type).toBe('PILL_RESOLVE_FAILED');
    expect(failureOf(s.dispatched)).toBeTruthy();
    expect(s.appendVersion).not.toHaveBeenCalled();
  });
});
