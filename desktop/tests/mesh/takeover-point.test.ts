// A chat taken over (moved, or "Continue here") must arrive with its LAST finished reply, line for line.
// The store names a reply end as the 0-based position of the reply's last line; the takeover point is a COUNT of lines kept. Reading the position as the count cut the finished reply's own final line off:
// a chat moved to another device arrived without its last answer, and the assistant there did not know what it had said.
import { describe, expect, it } from 'vitest';
import { SimNet, claimBody, CHAT } from './combine-kit/kit';
import { L } from './combine-kit/lines';
import { analyseLine, replyEndStep } from '../../src/main/mesh/store/classify';
import type { ReplyState } from '../../src/main/mesh/store/classify';

const u1 = L.user('plan the trip'); const a1 = L.assistantText('here is a plan', 'msg_1'); const u2 = L.user('and the hotel'); const a2 = L.assistantText('book the central one', 'msg_2');

describe('the takeover point', () => {
  it('keeps every line through the last finished reply (the reply itself included)', async () => {
    const n = new SimNet(2); const [A, B] = n.devs;
    A.setOwn([u1, a1, u2, a2, L.user('and the car')]); // the third question has no answer yet: unfinished
    B.setOwn([u1, a1, u2, a2, L.user('and the car')]);
    A.write(CHAT, await claimBody(A.id, CHAT, A.own!.lines, true), []); n.syncAll();
    await B.hc.takeOver(CHAT, { reason: 'chip', knowing: true });
    const take = [...B.entries.values()].find((e) => e.body?.kind === 'takeover')!.body as { atLines: number };
    expect(take.atLines).toBe(4); // user, answer, user, answer: the finished reply is kept, the unanswered question is not
  });
  it('a chat with no finished reply is taken over at the end of its last whole line (the person\'s own messages), never at line 0', async () => {
    const n = new SimNet(2); const [A, B] = n.devs;
    A.setOwn([u1, u2]); B.setOwn([u1, u2]);
    A.write(CHAT, await claimBody(A.id, CHAT, A.own!.lines, true), []); n.syncAll();
    await B.hc.takeOver(CHAT, { reason: 'chip', knowing: true });
    const take = [...B.entries.values()].find((e) => e.body?.kind === 'takeover')!.body as { atLines: number };
    expect(take.atLines).toBe(2);
  });
  it('a chat whose copy holds no line at all is refused and no takeover is written', async () => {
    const n = new SimNet(2); const [A, B] = n.devs;
    A.setOwn([]); B.setOwn([]);
    A.write(CHAT, await claimBody(A.id, CHAT, A.own!.lines, true), []); n.syncAll();
    await expect(B.hc.takeOver(CHAT, { reason: 'chip', knowing: true })).rejects.toThrow('nothing-to-continue');
    expect([...B.entries.values()].some((e) => e.body?.kind === 'takeover')).toBe(false);
  });
  it('the reply-end rule of the real store really is a 0-based position of the last line (what the takeover relies on)', () => {
    let rs: ReplyState | null = null; const ends: number[] = [];
    [u1, a1, u2].forEach((l, i) => { const s = replyEndStep('claude-code', rs, analyseLine('claude-code', l), i); rs = s.rs; ends.push(...s.confirmed); });
    expect(ends).toEqual([1]); // the first answer is line index 1 = the second line
  });
});
