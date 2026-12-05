// conversationHashAt: the conversation chain value after n conversation lines (used when combining chats two devices both hold, control/combine.ts).
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { createHash } from 'node:crypto';
import { analyseLine } from './classify';
import { ccConversation, cc } from './fixtures';
import { V, openWith, seedsFor, tmpRoot } from './testkit';

let t: Awaited<ReturnType<typeof tmpRoot>>;
beforeEach(async () => { t = await tmpRoot(); });
afterEach(async () => { await t.cleanup(); });

/** An independent walk of the chain: value after k conversation lines, for every k. */
function refConv(lines: Buffer[]): string[] {
  let c = Buffer.from(seedsFor().conversation); const out = [c.toString('hex')];
  for (const l of lines) if (analyseLine('claude-code', l).conversation) { c = createHash('sha256').update(c).update(l).digest(); out.push(c.toString('hex')); }
  return out;
}

describe('conversationHashAt', () => {
  it('gives the reference value for every conversation count, and null past the end', async () => {
    const { lines } = ccConversation(); const ref = refConv(lines);
    const s = await openWith(t.dir);
    await s.append(V(1), 0, 0, lines);
    for (let n = 0; n < ref.length; n++) expect(await s.conversationHashAt(V(1), n)).toBe(ref[n]);
    expect(await s.conversationHashAt(V(1), ref.length)).toBeNull();
    expect(await s.conversationHashAt(V(1), -1)).toBeNull();
  });
  it('bookkeeping lines never change it: a copy with extra bookkeeping lines has the same value at every conversation count', async () => {
    const { lines } = ccConversation();
    const noisy: Buffer[] = [];
    for (const l of lines) { noisy.push(l); noisy.push(cc.bookkeeping('last-prompt')); }
    const a = await openWith(t.dir, V(1)); await a.append(V(1), 0, 0, lines);
    await a.registerVersion(V(2), { chatId: 'synthetic:chat-1', runtime: 'claude-code' }); await a.append(V(2), 0, 0, noisy);
    const n = (await a.head(V(1))).conversationLines;
    for (let k = 0; k <= n; k++) expect(await a.conversationHashAt(V(2), k)).toBe(await a.conversationHashAt(V(1), k));
    expect((await a.head(V(2))).hash).not.toBe((await a.head(V(1))).hash); // the raw chains DO differ: the reason this exists
  });
});
