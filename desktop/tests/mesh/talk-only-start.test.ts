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
const facts = { chat: 'claude-code:c2', runtime: 'claude-code', model: 'claude-sonnet-4-5', provider: null };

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
  const deps = (app: MoveHostApp, talk: NonNullable<Parameters<typeof ensureRunning>[0]['talk']>, chat: string) => ({ app: () => app, factsOf: async () => ({ cwd: GONE, runtime: 'claude-code', model: null, provider: null }), sessionIdOf: () => 'c', stillMine: async () => true, talk }) as never;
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

describe('the sentences', () => {
  it('live in talk-only-words.ts and nowhere else in the app', () => {
    const root = path.join(__dirname, '..', '..', 'src');
    const hits: string[] = [];
    const walk = (d: string): void => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else if (/\.(ts|tsx)$/.test(e.name) && fs.readFileSync(f, 'utf8').includes('You cannot read, search, create')) hits.push(path.relative(root, f)); } };
    walk(root);
    expect(hits).toEqual([path.join('main', 'mesh', 'talk-only-words.ts')]);
  });
});
