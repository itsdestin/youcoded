// What a phone or browser on Remote access is given in the past-chat lists: only chats a plain Resume starts on this computer. It cannot watch or "Continue here".
// A paired phone running the app itself, and this computer's own windows, keep the full list.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isVisit, withMeshChats } from '../../src/main/mesh-lists';
import { setActiveMeshUi } from '../../src/main/mesh/active';
import { MeshDevicesUi } from '../../src/main/mesh/devices-ui';
import type { MeshChatFact } from '../../src/shared/mesh-devices-types';
import type { PastSession } from '../../src/shared/types';
import { cc } from './support/store/fixtures';
import { serviceWorld, type SDev } from './service-world';

let W: ReturnType<typeof serviceWorld> | undefined;
afterEach(async () => { setActiveMeshUi(null); await W?.stopAll(); W = undefined; vi.restoreAllMocks(); });

const here = __dirname;   // a project folder that is on this computer
const gone = path.join(__dirname, 'no-such-project-folder');
const row = (sessionId: string, provider: PastSession['provider'], projectPath = here): PastSession => ({ sessionId, name: sessionId, projectSlug: 'p', projectPath, lastModified: 1, size: 1, provider } as PastSession);

describe.each([['claude-code', 'claude'], ['native', 'native'], ['antigravity', 'antigravity']] as const)('a visit\'s list, %s chats', (kind, provider) => {
  const fact = (id: string, over: Partial<MeshChatFact> = {}): MeshChatFact => ({ chatId: `${kind}:${id}`, sessionId: id, title: id, cwd: here, lastUsedMs: 1, model: null, runtime: kind, device: 'aa', deviceName: 'This one', isThisDevice: true, deviceOnline: true, contents: 'here', bytesHere: 1, bytesTotal: 1, heldOn: null, ...over });
  const other = { isThisDevice: false, device: 'bb', deviceName: 'Laptop' };
  const facts = [
    fact('mine'), fact('mine-unsettled', { needsContinue: 'unsettled' }), fact('mine-update', { updateNeeded: true }),
    fact('theirs-on', other), fact('theirs-off', { ...other, deviceOnline: false }),
    fact('theirs-arriving', { ...other, contents: 'arriving' }), fact('theirs-away', { ...other, contents: 'away', deviceOnline: false }),
    // the file is here and the gate lets a start through (the chat is nobody's)
    fact('nobodys', { ...other, deviceOnline: false }),
    fact('mine-no-folder', { cwd: gone }),
  ];
  const files = ['mine', 'mine-unsettled', 'mine-update', 'theirs-on', 'theirs-off', 'nobodys', 'unknown-to-mesh'];
  const rows = [...files.map((id) => row(id, provider)), row('mine-no-folder', provider, gone)];
  const use = (): void => setActiveMeshUi({
    chatFacts: async () => facts,
    chatElsewhere: async (_k: string, id: string) => (id.startsWith('theirs') ? `${kind}:${id}` : null),
    startPlanFor: async (_k: string, id: string) => (id === 'mine-no-folder' ? { refuse: true } : null),
    localFolder: async (d: string) => d,
  } as unknown as MeshDevicesUi);

  it('leaves out every row that needs watching or "Continue here", and draws the rest as ordinary chats', async () => {
    use();
    const got = await withMeshChats(Promise.resolve(rows), undefined, true);
    expect(got.map((r) => r.sessionId).sort()).toEqual(['mine', 'nobodys', 'unknown-to-mesh']);
    expect(got.every((r) => r.mesh === undefined)).toBe(true);
  });
  it('leaves this computer\'s own list whole', async () => {
    use();
    const got = await withMeshChats(Promise.resolve(rows));
    expect(got.map((r) => r.sessionId).sort()).toEqual(facts.map((f) => f.sessionId).concat('unknown-to-mesh').sort());
    expect(got.every((r) => r.mesh)).toBe(true);
  });
});

describe('who is a visit', () => {
  it('is Remote access only: not a window, not the phone\'s own app, not a paired device', () => {
    const own = {} as never;
    expect(isVisit({ door: 'remote' })).toBe(true);
    expect(isVisit({ door: 'desktop' })).toBe(false);
    expect(isVisit({ door: 'remote', desktop: own })).toBe(false);
    expect(isVisit({ door: 'remote', peer: true })).toBe(false);
  });
});

describe('through real services', () => {
  const id = (n: number): string => `6a3f9d2${n}-1b4c-4e8a-b5d7-2c9e0f1a7b44`;
  const chat = (n: number): string => `claude-code:${id(n)}`;
  const lines = (n: number): Buffer => Buffer.concat([cc.user('q', { sessionId: id(n) }), cc.block(`c${n}`, 'end_turn', 'text', { sessionId: id(n) }), cc.turnDuration()]);
  const write = (d: SDev, n: number): void => { const dir = path.join(d.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, `${id(n)}.jsonl`), lines(n)); };
  const chatRow = async (d: SDev, n: number) => (await d.svc.chats()).find((r) => r.chatId === chat(n));
  const visitList = async (d: SDev, ns: number[]): Promise<string[]> => {
    setActiveMeshUi(new MeshDevicesUi(d.svc));
    return (await withMeshChats(Promise.resolve(ns.map((n) => row(id(n), 'claude'))), new Set(), true)).map((r) => r.sessionId);
  };

  it('a resume from a visit is let through for exactly the chats it is shown, and the chat stays this computer\'s; the same file on the other computer is neither shown nor started', async () => {
    W = serviceWorld(['A', 'B']);
    const off = { chatInUse: () => false, projectIsHere: async () => true };
    const A = await W.boot('A', off); const B = await W.boot('B', off);
    await A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => [A, B].every((d) => d.svc.status().rosterCount >= 3), 'both know both', 90_000);
    write(A, 1); await A.svc.chatFeedPoke();
    await W.until(async () => (await chatRow(B, 1))?.lines === 3, 'B holds chat 1', 30_000);
    // the same file is on B too (today's sync), with no program running anywhere
    write(B, 1); await B.svc.chatFeedPoke(); await W.inSync(60_000);
    const aId = A.svc.status().deviceId;
    for (const d of [A, B]) expect((await chatRow(d, 1))?.hostDevice).toBe(aId);

    expect(await visitList(B, [1])).toEqual([]);
    expect(await new MeshDevicesUi(B.svc).chatElsewhere('claude-code', id(1))).toBe(chat(1));

    expect(await visitList(A, [1])).toEqual([id(1)]);
    expect(await new MeshDevicesUi(A.svc).chatElsewhere('claude-code', id(1))).toBeNull();
    await new MeshDevicesUi(A.svc).sessionAppeared('claude-code', id(1));
    await W.inSync(60_000);
    for (const d of [A, B]) expect((await chatRow(d, 1))?.hostDevice).toBe(aId);

    // after "Continue here" on B, it is B's visit that gets the row
    await B.svc.takeOver(chat(1), { reason: 'host-offline' });
    await W.until(async () => (await chatRow(A, 1))?.hostDevice === B.svc.status().deviceId, 'A learns', 30_000);
    expect(await visitList(B, [1])).toEqual([id(1)]);
    expect(await visitList(A, [1])).toEqual([]);
  }, 300_000);
});
