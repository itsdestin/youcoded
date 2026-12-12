// A chat that stays unnamed (its prompts all start with `<`) must not have its head read and parsed at every finished reply.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cc } from '../../src/main/mesh/store/fixtures';
import { serviceWorld } from './service-world';

const reads = vi.hoisted(() => ({ n: 0 }));
vi.mock('../../src/main/session-browser', async (orig) => {
  const real = await orig<typeof import('../../src/main/session-browser')>();
  return { ...real, readSessionTranscriptMeta: (...a: Parameters<typeof real.readSessionTranscriptMeta>) => { reads.n++; return real.readSessionTranscriptMeta(...a); } };
});

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });
const SESSION = '2d9a3e52-6c1e-4f0a-9d57-3a1c2e4b7f12';

describe('the first-message name of an unnamed chat', () => {
  it('is not looked for again at every finished reply', async () => {
    W = serviceWorld(['A']);
    const A = await W.boot('A');
    await A.svc.createSet();
    const d = path.join(A.claudeDir, '-synthetic-project'); fs.mkdirSync(d, { recursive: true });
    const file = path.join(d, `${SESSION}.jsonl`);
    fs.writeFileSync(file, Buffer.concat([cc.user('<command-name>x</command-name>', { sessionId: SESSION }), cc.block('m0', 'end_turn', 'text', { sessionId: SESSION })]));
    await A.svc.chatFeedPoke();
    const chat = `claude-code:${SESSION}`;
    await W.until(async () => (await A.svc.chats()).some((r) => r.chatId === chat), 'the chat is listed', 5_000);
    const before = reads.n;
    for (let i = 1; i <= 4; i++) {
      fs.appendFileSync(file, Buffer.concat([cc.user('<command-name>y</command-name>', { sessionId: SESSION }), cc.block(`m${i}`, 'end_turn', 'text', { sessionId: SESSION })]));
      await A.svc.chatFeedPoke();
      await W.until(async () => ((await A.svc.chats()).find((r) => r.chatId === chat)?.lines ?? 0) >= 2 + 2 * i, `reply ${i} stored`, 5_000);
    }
    // one look for the first summary at most; four more replies add no more
    expect(reads.n - before).toBeLessThanOrEqual(1);
  });
});
