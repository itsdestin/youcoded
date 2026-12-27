// Any chat opens with its device off (every device keeps every chat): the Resume preview and the phone's previous chats read the Mesh's
// stored copy when there is no current file here. Two real MeshServices, synthetic chats in temporary folders.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cc } from './support/store/fixtures';
import { serviceWorld } from './service-world';
import { MeshDevicesUi } from '../../src/main/mesh/devices-ui';
import { setActiveMeshUi } from '../../src/main/mesh/active';
import { readConversation } from '../../src/main/chatsearch-index/refs-service';
import { copyOfCursor, type ChatsearchProvider, type ChatsearchReadResponse } from '../../src/shared/chatsearch-refs';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { setActiveMeshUi(null); vi.restoreAllMocks(); await W?.stopAll(); });

const ID = '0b8f3e52-6c1e-4f0a-9d57-3a1c2e4b7f10';
const line = (o: object): Buffer => Buffer.from(`${JSON.stringify(o)}\n`);
const event = (type: string, n: number, data: object): Buffer => line({ type, sessionId: ID, uuid: `${type}-${n}`, timestamp: n, data });
const KINDS = [
  { provider: 'claude' as ChatsearchProvider, kind: 'claude-code' as const, root: ['.claude', 'projects'], header: null as Buffer | null,
    turn: (n: number) => [cc.user(`question ${n}`, { sessionId: ID, uuid: `u${n}` }), line({ type: 'assistant', uuid: `a${n}`, sessionId: ID, message: { id: `m${n}`, model: 'synthetic-model-1', stop_reason: 'end_turn', content: [{ type: 'text', text: `answer ${n}` }] } })] },
  { provider: 'native' as ChatsearchProvider, kind: 'native' as const, root: ['.youcoded', 'sessions'], header: line({ v: 1, sessionId: ID, cwd: '/synthetic/project', createdAt: 1 }),
    turn: (n: number) => [event('user-message', n, { text: `question ${n}` }), event('turn-complete', n, {})] },
  { provider: 'antigravity' as ChatsearchProvider, kind: 'antigravity' as const, root: ['.youcoded', 'antigravity-sessions'], header: line({ v: 1, provider: 'antigravity', sessionId: ID, cwd: '/synthetic/project', createdAt: 1 }),
    turn: (n: number) => [event('user-message', n, { text: `question ${n}` }), event('turn-complete', n, {})] },
];

/** A writes a chat, B gets it, A goes off; returns B set up as the app is (its screen layer, its home folder). */
async function offline(k: (typeof KINDS)[number], turns: number) {
  W = serviceWorld(['A', 'B']);
  const roots = (name: string) => ({ chatRoots: KINDS.map((x) => ({ runtime: x.kind, dir: path.join(W.dirs[name], 'home', ...x.root) })) });
  const A = await W.boot('A', roots('A')); const B = await W.boot('B', roots('B'));
  await A.svc.createSet();
  await W.pair('A', 'B');
  await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both devices know both devices', 60_000);
  const dir = path.join(A.home, ...k.root, '-synthetic-project');
  fs.mkdirSync(dir, { recursive: true });
  const lines = [...(k.header ? [k.header] : []), ...Array.from({ length: turns }, (_, n) => k.turn(n + 1)).flat()];
  const file = path.join(dir, `${ID}.jsonl`);
  fs.writeFileSync(file, Buffer.concat(lines));
  await A.svc.chatFeedPoke();
  await W.until(async () => (await B.svc.chats()).find((r) => r.chatId === `${k.kind}:${ID}`)?.versions[0]?.lines === lines.length, 'B holds the whole chat', 120_000);
  await W.stop('A');
  await W.until(async () => !(await B.svc.devicesOnline()).includes(A.svc.status().deviceId), 'B sees A off', 120_000);
  setActiveMeshUi(new MeshDevicesUi(B.svc) as never);
  vi.spyOn(os, 'homedir').mockReturnValue(B.home);
  return { A, B, aFile: file, lines };
}
const said = (r: ChatsearchReadResponse): string[] => (r.ok ? r.events.filter((e) => e.type === 'user-message').map((e) => String((e.data as { text?: string }).text)) : [r.error]);
const jsonlUnder = (home: string): string[] => fs.readdirSync(home, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.jsonl') && !f.includes('mesh'));
const asked = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => `question ${from + i}`);

describe('a chat of a device that is off', () => {
  it.each(KINDS)('is read from the Mesh, and nothing is written: $kind', async (k) => {
    const { B } = await offline(k, 3);
    const page = await readConversation({ provider: k.provider, id: ID });
    expect(said(page)).toEqual(asked(1, 3));
    expect(page).toMatchObject({ ok: true, hasMore: false });
    expect(jsonlUnder(B.home)).toEqual([]);
    expect(await readConversation({ provider: k.provider, id: '11111111-1111-4111-8111-111111111111' })).toMatchObject({ ok: false });
  });

  it('a long chat comes a page at a time, every message once, from the same copy', async () => {
    const k = KINDS[0];
    const { B } = await offline(k, 130);
    const reads = vi.spyOn(B.svc, 'chatLines');
    const seen: string[] = [];
    let page = await readConversation({ provider: k.provider, id: ID });
    let pages = 0;
    for (;;) {
      expect(page.ok).toBe(true);
      if (!page.ok) break;
      pages++;
      seen.unshift(...said(page));
      if (!page.hasMore || !page.cursor) break;
      expect(copyOfCursor(page.cursor).copy).toMatch(/^[0-9a-f]+$/);
      page = await readConversation({ provider: k.provider, id: ID, before: page.cursor.offset, ...copyOfCursor(page.cursor) });
    }
    expect(pages).toBeGreaterThan(3);
    expect(seen).toEqual(asked(1, 130));
    expect(reads).toHaveBeenCalled();
  });

  it('an older file of the chat on this device does not hide what was said since', async () => {
    const k = KINDS[0];
    const { B, lines } = await offline(k, 4);
    const dir = path.join(B.home, ...k.root, '-synthetic-project');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${ID}.jsonl`), Buffer.concat(lines.slice(0, 2)));
    expect(said(await readConversation({ provider: k.provider, id: ID, projectSlug: '-synthetic-project' }))).toEqual(asked(1, 4));
  });
});

describe('a chat that is not all here yet', () => {
  const ui = (version: object, online: string[]) => new MeshDevicesUi({
    inSet: () => true, status: () => ({ deviceId: 'me' }), chatKeyFor: (kind: string, id: string) => `${kind}:${id}`, devicesOnline: async () => online, localProjectFolder: async () => null,
    chats: async () => [{ chatId: `claude-code:${ID}`, hostDevice: 'other', mainVersion: 'ab', versions: [{ version: 'ab', writer: 'other', heldBy: ['other'], moreAt: ['other'], bytes: 10, behindBy: 5, ...version }] }],
  } as never);
  it.each([
    ['still downloading', { lines: 3, state: 'pulling' }, ['other'], 'Downloading messages...'],
    ['none of it here, its device off', { lines: 0, state: 'not-copied-yet' }, [], "This chat isn't on this device yet."],
  ])('%s is never shown in part', async (_n, version, online, words) => {
    setActiveMeshUi(ui(version, online) as never);
    expect(await readConversation({ provider: 'claude', id: ID })).toEqual({ ok: false, error: words });
  });
});
