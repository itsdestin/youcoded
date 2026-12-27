// A start stops waiting for the Mesh after a limit (active.ts). If the chat had moved to another device meanwhile, the program
// started here is ended once the news arrives, and what was typed into it is kept, never dropped.
// Run: npx vitest run tests/mesh/late-load.test.ts   (from desktop/)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MeshDevicesUi } from '../../src/main/mesh/devices-ui';
import { bindMoveHost } from '../../src/main/mesh/move-bridge';
import { cc, nl } from './support/store/fixtures';
import { serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { vi.restoreAllMocks(); bindMoveHost(null); await W?.stopAll(); });

const SESSION = '3b0d5a11-9d0e-4f6c-8a43-5a2f0c9d1e77';
const CHAT = `claude-code:${SESSION}`;

/** The chat ran on A; A was closed, and B continued it. Returns A started again, its connection still being made. */
async function movedWhileAway() {
  W = serviceWorld(['A', 'B']);
  const A = await W.boot('A'); const B = await W.boot('B');
  await A.svc.createSet(); await W.pair('A', 'B');
  const dir = path.join(A.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${SESSION}.jsonl`), Buffer.concat([
    cc.user('q1', { sessionId: SESSION, cwd: os.tmpdir(), parentUuid: null, timestamp: '2026-12-13T13:50:31.000Z' }),
    nl({ type: 'assistant', uuid: 'r1', sessionId: SESSION, message: { id: 'm1', model: 'synthetic-model-1', stop_reason: 'end_turn', content: [{ type: 'text', text: 'a1' }] } }), cc.turnDuration()]));
  await A.svc.chatFeedPoke();
  await W.until(async () => (await B.svc.chats()).some((r) => r.chatId === CHAT && r.hostDeviceName === 'A'), 'B lists it as A\'s', 60_000);
  await W.stop('A');
  await W.during(B.svc.takeOver(CHAT, { reason: 'host-offline', knowing: true }), 'B continues the chat', 60_000);
  await W.elapse(10_000, 1_000);
  const again = await W.boot('A', {}, false);
  return { A: again, B, hexB: B.svc.status().deviceId };
}

describe('the Mesh loaded late, after a chat that had moved away was already started here', () => {
  for (const order of ['news first', 'start first'] as const) {
    it(`what was typed while loading is kept (${order})`, async () => {
      const { A, B } = await movedWhileAway();
      const programs = new Set<string>(['A']); let ended = 0;
      bindMoveHost({ hasSession: (c: string) => c === CHAT && programs.has('A'), endSession: async () => { programs.delete('A'); ended++; return { windowId: null }; },
        replyRunning: () => false, messageWaiting: () => false, providerOf: () => null } as never);
      const file = path.join(A.claudeDir, '-synthetic-project', `${SESSION}.jsonl`);
      // the program on A runs; the person types and gets a reply
      fs.appendFileSync(file, Buffer.concat([
        cc.user('TYPED-ON-A', { sessionId: SESSION, cwd: os.tmpdir(), parentUuid: 'r1', timestamp: '2026-12-13T14:50:31.000Z' }),
        nl({ type: 'assistant', uuid: 'r2', sessionId: SESSION, message: { id: 'm2', model: 'synthetic-model-1', stop_reason: 'end_turn', content: [{ type: 'text', text: 'REPLY-ON-A' }] } }), cc.turnDuration()]));
      const ui = new MeshDevicesUi(A.svc);
      if (order === 'news first') { A.carrier.dialing = false; A.carrier.setOnline(true); await W.elapse(10_000, 1_000); await W.during(ui.sessionAppeared('claude-code', SESSION), 'appeared', 60_000); }
      else { await W.during(ui.sessionAppeared('claude-code', SESSION), 'appeared', 60_000); A.carrier.dialing = false; A.carrier.setOnline(true); }
      await W.elapse(60_000, 5_000);
      await W.during(A.svc.chatFeedPoke(), 'poke', 60_000); await W.elapse(60_000, 5_000);
      // Both devices keep A's words, as a second version named after A; the chat itself goes on with B.
      const check = async () => {
        for (const node of [A, B]) {
          const facts = (await new MeshDevicesUi(node.svc).chatFacts(CHAT))!.find((c) => c.chatId === CHAT)!;
          expect(facts.secondVersions?.map((v) => v.deviceName)).toEqual(['A']);
          const kept = facts.secondVersions![0].version;
          const lines = (await node.svc.chats()).find((r) => r.chatId === CHAT)!.versions.find((v) => v.version === kept)!.lines;
          expect(Buffer.concat(await node.svc.chatLines(kept, 0, lines)).includes('TYPED-ON-A')).toBe(true);
        }
      };
      expect(ended).toBe(1);
      await check();
      const findFile = (root: string): string[] => fs.readdirSync(root, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.jsonl')).map((f) => path.join(root, f));
      for (const f of findFile(B.claudeDir)) fs.appendFileSync(f, Buffer.concat([cc.user('TYPED-ON-B', { sessionId: SESSION, cwd: os.tmpdir(), parentUuid: 'r1', timestamp: '2026-12-13T15:50:31.000Z' }), cc.turnDuration()]));
      await W.during(B.svc.chatFeedPoke(), 'pokeB', 60_000); await W.elapse(60_000, 5_000);
      await check();
    }, 180_000);
  }
});
