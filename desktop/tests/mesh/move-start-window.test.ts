// "Continue this chat here?" and refused messages are for a program left open on the chat's old file. A program started since is the chat's own:
// while it comes up, a message from another computer reaches it once and nothing is asked. Real services (in-memory relay, virtual clock), the real channel handlers.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cc } from './support/store/fixtures';
import { bindMeshHost } from '../../src/main/mesh/watch/app-bridge';
import { setActiveMeshUi } from '../../src/main/mesh/active';
import { bindSessionOps } from '../../src/main/ipc/session';
import { onClosedChatInput } from '../../src/main/ipc/watched';
import { findChannel } from '../../src/main/ipc/channel-table';
import { SessionRecords } from '../../src/main/session-record';
import { openSession } from '../../src/main/session-open';
import { serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { bindMeshHost(null); bindSessionOps(null); setActiveMeshUi(null); onClosedChatInput(() => undefined); await W?.stopAll(); });

const SESSION = '5c1d9a72-4e0b-4b8a-9f3e-7d2a1c6b8e90';
const CHAT = `claude-code:${SESSION}`;
type Dev = Awaited<ReturnType<ReturnType<typeof serviceWorld>['boot']>>;
const turn = (n: number): Buffer => Buffer.concat([cc.user(`question ${n}`, { sessionId: SESSION }), cc.block(`h${n}`, 'end_turn', 'text', { sessionId: SESSION }), cc.turnDuration()]);

describe('a message from another computer while a chat that moved in is starting', () => {
  it('is refused only while the old program is still the one open; once a new program is started it is delivered to it once, and nothing is asked', async () => {
    W = serviceWorld(['A', 'B']);
    const open = { A: false, B: false }; let program = 'first';
    const A = await W.boot('A', { chatInUse: () => open.A }); const B = await W.boot('B', { chatInUse: () => open.B });
    await A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => [A, B].every((d) => d.svc.status().rosterCount >= 3), 'known', 90_000);
    const delivered: string[] = []; const asked: string[] = [];
    const records = new SessionRecords(); records.open('s1');
    bindSessionOps({ sessionManager: { control: async (_s: string, req: { text: string }) => { delivered.push(`${program}: ${req.text}`); return { status: 'accepted' }; }, sendInput: () => undefined, isControlReady: () => true, getSession: () => ({ provider: 'claude' }) }, liveFacts: undefined } as never);
    bindMeshHost({
      sessionIdForChat: (c: string) => (c === CHAT ? 's1' : null), chatIdForSession: () => CHAT, instanceOf: () => program,
      open: (sid: string) => openSession({ records, knows: () => true, page: async () => ({ events: [], hasMore: false, cursor: null } as never), native: () => null }, { sessionId: sid }, { remote: true }),
      call: async (_peer: unknown, channel: string, payload: unknown) => findChannel(channel)!.handler(payload as never, { runtime: { records }, door: 'peer' } as never),
      closeChat: async () => undefined,
    } as never);
    setActiveMeshUi({ sendHeld: (c: string) => B.svc.sendHeld(c) } as never);
    onClosedChatInput((s) => asked.push(s));

    const dir = path.join(A.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, `${SESSION}.jsonl`), turn(1));
    await A.svc.chatFeedPoke();
    await W.until(async () => (await B.svc.chats()).some((x) => x.chatId === CHAT), 'B lists the chat', 30_000);
    const take = async (d: Dev, n: number): Promise<void> => {
      await d.svc.takeOver(CHAT, { reason: 'host-offline', knowing: true });
      const st = d.svc.hostStatus(CHAT) as { file?: string };
      if (st.file) { fs.appendFileSync(st.file, turn(n)); await d.svc.chatFeedPoke(); }
      await W.quiet(); await W.elapse(30_000, 1_000);
    };
    await take(B, 2);
    open.B = true;                       // B's program stays open on its file
    await take(A, 3);
    await take(B, 4);                    // back on B while that program is still open: it is on the old file
    expect(B.svc.sendHeld(CHAT)).toEqual({ why: 'closed' });

    const row = (await A.svc.chats()).find((r) => r.chatId === CHAT)!;
    const proxy = A.svc.watchChat(B.svc.status().deviceId, row.versions.find((v) => v.version === row.mainVersion)!.version);
    await W.until(() => proxy.state === 'live', `A watches B (${proxy.state})`, 30_000);
    const landed = (r: { state: string; result?: unknown }): boolean => r.state === 'sent' && (r.result as { status?: string } | undefined)?.status === 'accepted';
    expect(landed(await proxy.sendText('to the old one', 'send-old-0123456789abc'))).toBe(false);
    expect(delivered).toEqual([]);

    program = 'second';                  // the old one ended and the chat's program was started again
    expect(B.svc.sendHeld(CHAT), 'nothing held, so nothing is asked and no key is dropped').toBeNull();
    asked.length = 0;
    findChannel('session:input')!.handler({ sessionId: 's1', text: '\r' } as never, {} as never);
    expect(asked).toEqual([]);
    expect(landed(await proxy.sendText('to the new one', 'send-new-0123456789abc'))).toBe(true);
    expect(delivered).toEqual(['second: to the new one']);
  }, 300_000);
});
