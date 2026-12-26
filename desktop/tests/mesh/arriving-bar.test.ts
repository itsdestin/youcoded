// The "Downloading messages..." bar on a device that watches a chat: a first copy, a long catch-up and a stopped copy show it; a reply
// streaming on the other device, or someone typing into it, never does.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MeshDevicesUi } from '../../src/main/mesh/devices-ui';
import { cc, nl } from './support/store/fixtures';
import { serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });

const SESSION = '7c0d5a11-9d0e-4f6c-8a43-5a2f0c9d1e77';
const CHAT = `claude-code:${SESSION}`;
const user = (n: number) => cc.user(`q${n}`, { sessionId: SESSION, cwd: os.tmpdir(), timestamp: new Date(Date.UTC(2026, 11, 13, 13, 0, n)).toISOString() });
const piece = (n: number, text: string) => nl({ type: 'assistant', uuid: `r${n}`, sessionId: SESSION, message: { id: `m${n}`, model: 'synthetic-model-1', stop_reason: null, content: [{ type: 'text', text }] } });

describe('the arriving bar while a chat is followed live', () => {
  it('never appears while a reply streams on the device that runs the chat', async () => {
    W = serviceWorld(['A', 'B']);
    const A = await W.boot('A'); const B = await W.boot('B');
    await A.svc.createSet(); await W.pair('A', 'B');
    const dir = path.join(A.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${SESSION}.jsonl`);
    fs.writeFileSync(file, Buffer.concat([user(1), piece(1, 'a1'), cc.turnDuration()]));
    await A.svc.chatFeedPoke();
    const ui = new MeshDevicesUi(B.svc);
    const fact = async () => (await ui.chatFacts(CHAT))?.find((f) => f.chatId === CHAT);
    await W.until(async () => (await fact())?.contents === 'here', 'B has the chat', 60_000);

    const seen: string[] = [];
    const look = async () => { const c = (await fact())?.contents ?? 'none'; if (seen[seen.length - 1] !== c) seen.push(c); };
    fs.appendFileSync(file, user(2));
    for (let n = 0; n < 30; n++) {
      fs.appendFileSync(file, piece(2 + n, `word ${n} `.repeat(20)));
      const poked = A.svc.chatFeedPoke();
      for (let t = 0; t < 40; t++) { await W.clock.advance(25, W.quiet); await look(); }
      await poked;
    }
    await W.elapse(30_000, 1_000); await look();
    expect(seen).toEqual(['here']);
  }, 240_000);

  it('appears while a long catch-up after being away is under way, and goes when it is whole', async () => {
    W = serviceWorld(['A', 'B']);
    const A = await W.boot('A'); const B = await W.boot('B');
    await A.svc.createSet(); await W.pair('A', 'B');
    const dir = path.join(A.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${SESSION}.jsonl`);
    fs.writeFileSync(file, Buffer.concat([user(1), piece(1, 'a1'), cc.turnDuration()]));
    await A.svc.chatFeedPoke();
    const ui = new MeshDevicesUi(B.svc);
    const fact = async () => (await ui.chatFacts(CHAT))?.find((f) => f.chatId === CHAT);
    await W.until(async () => (await fact())?.contents === 'here', 'B has the chat', 60_000);
    B.carrier.setOnline(false); B.carrier.announcePresence();
    for (let n = 0; n < 40; n++) fs.appendFileSync(file, Buffer.concat([user(2 + n), piece(2 + n, 'x'.repeat(60_000))]));
    await W.during(A.svc.chatFeedPoke(), 'A copies', 60_000);
    B.carrier.setOnline(true); B.carrier.announcePresence();
    const seen: string[] = [];
    // (the clock moves without waiting for the work to finish, so the copy is looked at while it is under way)
    const brief = () => new Promise<void>((r) => setTimeout(r, 1));
    for (let n = 0; n < 6000; n++) {
      await W.clock.advance(20, brief);
      const c = (await fact())?.contents ?? 'none'; if (seen[seen.length - 1] !== c) seen.push(c);
      if (c === 'here' && (await B.svc.chats()).find((r) => r.chatId === CHAT)?.versions[0].lines === 83) break;
    }
    expect(seen).toContain('arriving');
    expect(seen[seen.length - 1]).toBe('here');
  }, 240_000);
});
