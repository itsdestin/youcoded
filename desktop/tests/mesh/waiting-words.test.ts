// A message waiting on a computer whose chat is continued elsewhere is kept by the computer that has the chat, and only there. Real
// MeshServices; each device's app is a fake that holds its own list.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { nl } from './support/store/fixtures';
import { serviceWorld } from './service-world';
import { bindMoveHost } from '../../src/main/mesh/move-bridge';
import { MeshDevicesUi } from '../../src/main/mesh/devices-ui';
import { carryWaiting } from '../../src/main/mesh/waiting-words';
import type { MeshUnsentRow } from '../../src/shared/mesh-devices-types';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });

const ID = '5e0c7a11-9b2d-4c3e-8a4f-6b5c4d3e2f10';
const CHAT = `claude-code:${ID}`;
const user = (u: string, text: string): Buffer => nl({ type: 'user', uuid: u, sessionId: ID, cwd: '/synthetic/project', message: { role: 'user', content: text } });
const answer = (u: string): Buffer => nl({ type: 'assistant', uuid: u, sessionId: ID, message: { id: `m-${u}`, model: 'synthetic-model-1', stop_reason: 'end_turn', content: [{ type: 'text', text: 'ok' }] } });

/** One device's app: what it keeps itself (`mine`), and what a watched tab has heard is waiting elsewhere (`watched`). */
function app() {
  const a = {
    mine: new Map<string, MeshUnsentRow>(), watched: [] as MeshUnsentRow[], taken: 0,
    hasSession: () => false, replyRunning: () => false, messageWaiting: () => false, endSession: async () => ({ windowId: null }),
    watchedWaiting: () => a.watched,
    takeInWaiting: async (_k: unknown, _id: string, rows: MeshUnsentRow[]) => { a.taken++; for (const r of rows) a.mine.set(r.id, r); },
    dropUnsent: async (_k: unknown, _ids: string[], id: string) => { a.mine.delete(id); },
  };
  return a;
}
const row: MeshUnsentRow = { id: 'waiting-one', content: 'the words', text: 'the words', attachments: ['/theirs/photo.png'], timestamp: 1 };

describe('a waiting message and a chat continued on another computer', () => {
  it('names an attached file by the path of the copy kept here, in the words as well, so it is one file and not two', async () => {
    const got: MeshUnsentRow[] = [];
    const sent: MeshUnsentRow = { ...row, content: '/theirs/photo.png look', text: '/theirs/photo.png look' };
    await carryWaiting({}, { chat: CHAT, flags: async () => ({}), hostHere: true, self: 'b'.repeat(64), ids: () => [], setFlag: async () => {},
      copyOf: async () => '/here/photo.png', app: { watchedWaiting: () => [sent], takeInWaiting: async (_k, _id, rows) => { got.push(...rows); } } });
    expect(got).toEqual([{ ...sent, content: '/here/photo.png look', text: '/here/photo.png look', attachments: ['/here/photo.png'] }]);
  });
  it('is kept where the chat now is, forgotten on the other when it returns, and never comes back once sent or removed', async () => {
    W = serviceWorld(['A', 'B']);
    const apps = { A: app(), B: app() };
    const opts = (n: 'A' | 'B') => ({ chatRoots: [{ runtime: 'claude-code' as const, dir: path.join(W.dirs[n], 'home', '.claude', 'projects') }], chatInUse: () => false, projectIsHere: async () => true, sessions: apps[n] });
    for (const n of ['A', 'B'] as const) await W.boot(n, opts(n));
    await W.devs.A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => ['A', 'B'].every((n) => W.devs[n].svc.status().rosterCount >= 3), 'both', 60_000);
    const dir = path.join(W.dirs.A, 'home', '.claude', 'projects', '-synthetic-project'); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${ID}.jsonl`), Buffer.concat([user('u1', 'first'), answer('a1')]));
    await W.devs.A.svc.chatFeedPoke();
    await W.until(async () => (await W.devs.B.svc.chats()).some((c) => c.chatId === CHAT && c.lines === 2), 'B has the chat', 60_000);
    // A holds the message; B's watched tab has heard of it; A goes away and B continues the chat
    apps.A.mine.set(row.id, row); apps.B.watched = [row];
    await W.stop('A');
    await W.devs.B.svc.takeOver(CHAT, { reason: 'host-offline' });
    await W.until(() => apps.B.mine.has(row.id), 'B keeps it', 60_000);
    expect(apps.B.mine.get(row.id)).toMatchObject({ text: 'the words', attachments: ['/theirs/photo.png'] });
    await W.boot('A', opts('A'));
    await W.until(() => !apps.A.mine.has(row.id), 'A forgets its copy', 120_000, 500);
    // sent or removed on B: nothing that happens later brings it back, even while B's old watch still lists it
    apps.B.mine.delete(row.id);
    await W.devs.B.svc.flagChat(CHAT, 'something', true);
    await W.elapse(120_000);
    expect([apps.A.mine.size, apps.B.mine.size, apps.B.taken]).toEqual([0, 0, 1]);
    // the chat goes back to A with a message waiting there again: kept on A, forgotten on B
    apps.B.mine.set(row.id, row); apps.A.watched = [row]; apps.B.watched = [];
    await W.devs.A.svc.takeOver(CHAT, { reason: 'host-offline' });
    await W.until(() => apps.A.mine.has(row.id) && !apps.B.mine.has(row.id), 'on A only', 120_000, 500);
  }, 600_000);

  it('sent or deleted on the computer that typed it, before that one heard it was kept elsewhere, is gone from there too', async () => {
    W = serviceWorld(['A', 'B']);
    const apps = { A: app(), B: app() };
    const opts = (n: 'A' | 'B') => ({ chatRoots: [{ runtime: 'claude-code' as const, dir: path.join(W.dirs[n], 'home', '.claude', 'projects') }], chatInUse: () => false, projectIsHere: async () => true, sessions: apps[n] });
    for (const n of ['A', 'B'] as const) await W.boot(n, opts(n));
    await W.devs.A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => ['A', 'B'].every((n) => W.devs[n].svc.status().rosterCount >= 3), 'both', 60_000);
    const dir = path.join(W.dirs.A, 'home', '.claude', 'projects', '-synthetic-project'); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${ID}.jsonl`), Buffer.concat([user('u1', 'first'), answer('a1')]));
    await W.devs.A.svc.chatFeedPoke();
    await W.until(async () => (await W.devs.B.svc.chats()).some((c) => c.chatId === CHAT && c.lines === 2), 'B has the chat', 60_000);
    apps.A.mine.set(row.id, row); apps.B.watched = [row];
    await W.stop('A');
    await W.devs.B.svc.takeOver(CHAT, { reason: 'host-offline' });
    await W.until(() => apps.B.mine.has(row.id), 'B keeps it', 60_000);
    apps.B.watched = [];
    await W.stop('B');
    await W.boot('A', opts('A'), false);   // (no relay yet: it cannot have heard)
    await W.elapse(30_000);
    expect(apps.A.mine.has(row.id), 'A has not heard yet').toBe(true);
    bindMoveHost({ ...apps.A, unsent: async () => [...apps.A.mine.values()] } as never);
    const version = (await W.devs.A.svc.chats()).find((c) => c.chatId === CHAT)!.mainVersion!;
    expect(await new MeshDevicesUi(W.devs.A.svc).unsent({ version, drop: row.id })).toEqual([]);
    bindMoveHost(null as never);
    W.devs.A.carrier.dialing = false; W.devs.A.carrier.setOnline(true);
    await W.boot('B', opts('B'));
    await W.until(() => !apps.B.mine.has(row.id), 'B forgets it too', 120_000, 500);
  }, 600_000);
});
