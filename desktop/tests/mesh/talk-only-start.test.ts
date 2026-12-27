// Talk-only start, the app-side seam and the engine's choice (mesh-move-host.ts, move-follow.ts ensureRunning): without the project a chat either starts talk-only (asked for) or is refused. Never the home folder,
// never a fresh empty chat. Also pins the sentences live in ONE file.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { makeMoveHost, type MoveHostDeps } from '../../src/main/mesh-move-host';
import { claudeModels } from '../../src/main/host-models';
import { bindMeshHost } from '../../src/main/mesh/watch/app-bridge';
import { ensureRunning } from '../../src/main/mesh/move-follow';
import { safeDeviceName, talkOnlyNote, FILES_BACK_NOTE } from '../../src/main/mesh/talk-only-words';
import type { MoveHostApp } from '../../src/main/mesh/move-bridge';

afterEach(() => bindMeshHost(null));
const GONE = path.join(os.tmpdir(), 'no-such-project-' + process.pid);

function host(over: Partial<MoveHostDeps> = {}) {
  const created: Array<Record<string, unknown>> = []; const live = new Map<string, string>();
  bindMeshHost({ sessionIdForChat: (c: string) => live.get(c) ?? null, chatIdForSession: () => null } as never);
  const deps: MoveHostDeps = {
    busy: () => ({ reply: false, waiting: false }), providerOf: () => null, destroySession: async () => true, ownerOf: () => null,
    createSession: async (o) => { created.push(o as never); live.set('claude-code:c2', 's2'); return null; },
    talkOnlyDir: async (chat) => path.join(os.tmpdir(), 'talk-scratch-' + chat.length),
    claudeSignIn: async () => 'signed-in', modelsFor: async () => claudeModels(), ...over,
  };
  return { app: makeMoveHost(deps), created };
}
const facts = { chat: 'claude-code:c2', runtime: 'claude-code' as const, model: 'claude-sonnet-4-5', provider: null };

describe('the app seam', () => {
  it('without the project an ordinary start is refused (canStart names it; startSession starts nothing)', async () => {
    const { app, created } = host();
    expect(await app.canStart({ ...facts, cwd: GONE })).toBe('project-missing');
    expect(await app.startSession({ ...facts, cwd: GONE, sessionId: 'c2' })).toBe(false);
    expect(await app.startSession({ ...facts, cwd: null, sessionId: 'c2' })).toBe(false);
    expect(created).toEqual([]);
  });
  it('a talk-only start runs in the scratch folder (never the project, never home), marked as the Mesh\'s own start, with the project path kept for the transcript and the note passed on', async () => {
    const { app, created } = host();
    expect(await app.canStart({ ...facts, cwd: GONE, talkOnly: true })).toBeNull();
    expect(await app.startSession({ ...facts, cwd: GONE, talkOnly: true, note: 'N', sessionId: 'c2' })).toBe(true);
    expect(created).toHaveLength(1);
    expect(created[0]).toMatchObject({ cwd: path.join(os.tmpdir(), 'talk-scratch-' + 'claude-code:c2'.length), meshStart: true, talkOnly: { transcriptCwd: GONE }, contextNote: 'N', resumeSessionId: 'c2', provider: 'claude' });
    expect(created[0].cwd).not.toBe(os.homedir());
  });
  it('a talk-only start with no scratch folder available is refused, not run somewhere else', async () => {
    const { app, created } = host({ talkOnlyDir: undefined });
    expect(await app.startSession({ ...facts, cwd: GONE, talkOnly: true, sessionId: 'c2' })).toBe(false);
    expect(created).toEqual([]);
  });
  it('an ordinary start with the project is marked as the Mesh\'s start and carries no talk-only mark', async () => {
    const { app, created } = host();
    expect(await app.startSession({ ...facts, cwd: os.tmpdir(), sessionId: 'c2' })).toBe(true);
    expect(created[0]).toMatchObject({ meshStart: true, cwd: os.tmpdir() });
    expect(created[0].talkOnly).toBeUndefined(); expect(created[0].contextNote).toBeUndefined();
  });
});

describe('the engine\'s choice at every start (ensureRunning)', () => {
  const fakeApp = () => {
    const started: unknown[] = []; const asked: unknown[] = [];
    const app = { hasSession: () => false, canStart: async (a: unknown) => { asked.push(a); return null; }, startSession: async (a: unknown) => { started.push(a); return true; }, endSession: async () => ({ windowId: null }) } as unknown as MoveHostApp;
    return { app, started, asked };
  };
  const deps = (app: MoveHostApp, talk: NonNullable<Parameters<typeof ensureRunning>[0]['talk']>, chat: string) => ({ app: () => app, factsOf: async () => ({ cwd: GONE, runtime: 'claude-code' as const, model: null, provider: null }), sessionIdOf: () => 'c', stillMine: async () => true, talk }) as never;
  it('refuse: nothing is asked of the app and nothing starts', async () => {
    const { app, started, asked } = fakeApp();
    expect(await ensureRunning(deps(app, async () => ({ refuse: true }), 'claude-code:x1'), 'claude-code:x1')).toBe(false);
    expect(started).toEqual([]); expect(asked).toEqual([]);
  });
  it('talk-only: the app is asked with the talk-only mark and the note, and the control entry is written only after it started', async () => {
    const { app, started } = fakeApp(); const order: string[] = [];
    const ok = await ensureRunning(deps(app, async () => ({ talkOnly: true, note: 'N', after: async () => { order.push('entry'); expect(started).toHaveLength(1); } }), 'claude-code:x2'), 'claude-code:x2');
    expect(ok).toBe(true);
    expect(started[0]).toMatchObject({ talkOnly: true, note: 'N' });
    expect(order).toEqual(['entry']);
  });
  it('a failed control entry ends the session again and the failure is loud', async () => {
    const { app } = fakeApp(); const ended = vi.spyOn(app, 'endSession');
    await expect(ensureRunning(deps(app, async () => ({ talkOnly: true, after: async () => { throw new Error('log down'); } }), 'claude-code:x3'), 'claude-code:x3')).rejects.toThrow('log down');
    expect(ended).toHaveBeenCalled();
  });
});

describe('a talk-only start that joins a plain start already under way (reviewer item 5)', () => {
  it('is not handed the plain start\'s refusal: the hook is asked again once and the chat starts talk-only', async () => {
    const started: unknown[] = []; let release: () => void = () => {};
    const gate = new Promise<void>((r) => { release = r; });
    const app = { hasSession: () => false, canStart: async () => null, startSession: async (a: unknown) => { started.push(a); return true; }, endSession: async () => ({ windowId: null }) } as unknown as MoveHostApp;
    let calls = 0;   // the first look (the plain start, nobody asked yet) refuses; a later look (the person has asked) starts talk-only
    const d = { app: () => app, factsOf: async () => { await gate; return { cwd: GONE, runtime: 'claude-code' as const, model: null, provider: null }; }, stillMine: async () => true, sessionIdOf: () => 'r1',
      talk: async () => (calls++ === 0 ? { refuse: true as const } : { talkOnly: true, note: 'N' }) };
    const plain = ensureRunning(d as never, 'claude-code:r1');          // an on-demand open: nobody has asked for talk-only yet
    const talk = ensureRunning(d as never, 'claude-code:r1');           // joins the start in flight
    release();
    expect(await plain).toBe(false);
    expect(await talk).toBe(true);
    expect(started).toHaveLength(1); expect(started[0]).toMatchObject({ talkOnly: true });
  });
  it('a refusal that stands (nobody asked) is still a refusal, with no endless re-run', async () => {
    const app = { hasSession: () => false, canStart: async () => null, startSession: async () => true, endSession: async () => ({ windowId: null }) } as unknown as MoveHostApp;
    let calls = 0;
    const d = { app: () => app, factsOf: async () => ({ cwd: GONE, runtime: 'claude-code' as const, model: null, provider: null }), stillMine: async () => true, sessionIdOf: () => 'r2', talk: async () => { calls++; return { refuse: true as const }; } };
    const a = ensureRunning(d as never, 'claude-code:r2'); const b = ensureRunning(d as never, 'claude-code:r2');
    expect(await a).toBe(false); expect(await b).toBe(false);
    expect(calls).toBeLessThanOrEqual(2);
  });
});

describe('what reaches the command line (reviewer item 3)', () => {
  const HOSTILE = 'Dad\'s "PC" & calc | del *.* > x < y ^ %PATH% `id` $(id);\r\nrm -rf / ' + 'x'.repeat(200);
  it('a device name is cut to letters, digits, spaces and . _ - and at most 60 characters', () => {
    const n = safeDeviceName(HOSTILE);
    expect(n).not.toBeNull(); expect(n!.length).toBeLessThanOrEqual(60);
    expect(n).toMatch(/^[\p{L}\p{N} ._-]+$/u);
    expect(safeDeviceName('Destin\'s Laptop')).toBe('Destin s Laptop');
    expect(safeDeviceName('&|<>^%"\r\n')).toBeNull(); expect(safeDeviceName('   ')).toBeNull(); expect(safeDeviceName(null)).toBeNull();
  });
  it('the whole note, for any name, holds nothing cmd.exe or a shell reads as syntax (so a .cmd shim cannot be made to run anything)', () => {
    for (const note of [talkOnlyNote(HOSTILE), talkOnlyNote(null), talkOnlyNote('Laptop'), FILES_BACK_NOTE]) expect(note).not.toMatch(/[&|<>^%"`$\\\r\n!(){}\[\]*?~#]/);
  });
});

describe('the sentences', () => {
  it('live in talk-only-words.ts and nowhere else in the app', () => {
    const root = path.join(__dirname, '..', '..', 'src');
    const hits: string[] = [];
    const walk = (d: string): void => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else if (/\.(ts|tsx)$/.test(e.name) && fs.readFileSync(f, 'utf8').includes('You cannot read, search, create')) hits.push(path.relative(root, f)); } };
    walk(root);
    expect(hits).toEqual([path.join('main', 'mesh', 'talk-only-words.ts')]);
  });
});
