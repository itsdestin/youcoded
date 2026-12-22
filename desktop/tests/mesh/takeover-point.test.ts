// A chat taken over (moved, or "Continue here") must arrive with its LAST finished reply, line for line.
// The store names a reply end as the 0-based position of the reply's last line; the takeover point is a COUNT of lines kept. Reading the position as the count cut the finished reply's own final line off:
// a chat moved to another device arrived without its last answer, and the assistant there did not know what it had said.
import { describe, expect, it } from 'vitest';
import { SimNet, claimBody, rawHashAt, CHAT } from './combine-kit/kit';
import { L } from './combine-kit/lines';
import { isRealUserPrompt } from '../../src/main/mesh/real-prompt';
import { analyseLine, replyEndStep } from '../../src/main/mesh/store/classify';
import type { ReplyState } from '../../src/main/mesh/store/classify';

const u1 = L.user('plan the trip'); const a1 = L.assistantText('here is a plan', 'msg_1'); const u2 = L.user('and the hotel'); const a2 = L.assistantText('book the central one', 'msg_2');

describe('the takeover point', () => {
  it('keeps the last finished reply and the person\'s message after it', async () => {
    const n = new SimNet(2); const [A, B] = n.devs;
    A.setOwn([u1, a1, u2, a2, L.user('and the car')]); // the third question has no answer yet: unfinished
    B.setOwn([u1, a1, u2, a2, L.user('and the car')]);
    A.write(CHAT, await claimBody(A.id, CHAT, A.own!.lines, true), []); n.syncAll();
    await B.hc.takeOver(CHAT, { reason: 'chip', knowing: true });
    const take = [...B.entries.values()].find((e) => e.body?.kind === 'takeover')!.body as { atLines: number };
    expect(take.atLines).toBe(5); // user, answer, user, answer, and the question not yet answered (it may have been stopped before anything came back)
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
  // WHY (run 19c): the point is right after the reply, so the copy the new host resumes from holds no line that CONFIRMS that reply. What it was handed as finished still counts when the chat moves on without a new message.
  it('a chat moved on again before any new message keeps the last reply it was handed', async () => {
    const turnTime = Buffer.from(JSON.stringify({ type: 'system', subtype: 'turn_duration', uuid: 'td-1' }) + '\n');
    const n = new SimNet(2); const [A, B] = n.devs;
    A.setOwn([u1, a1, u2, a2, turnTime]);   // B holds only its replica until it resumes the chat
    A.write(CHAT, await claimBody(A.id, CHAT, A.own!.lines, true), []); n.syncAll();
    await B.hc.takeOver(CHAT, { reason: 'chip', knowing: true });
    B.setOwn([u1, a1, u2, a2]); n.syncAll();   // what B resumed: the lines up to the point, nothing after the reply
    await A.hc.takeOver(CHAT, { reason: 'host-offline', knowing: true });
    const points = [...A.entries.values()].filter((e) => e.body?.kind === 'takeover').map((e) => (e.body as { atLines: number }).atLines);
    expect(points).toEqual([4, 4]);
  });
  it('a stopped message stays when the chat moves on again before any new message', async () => {
    const stop = Buffer.from(JSON.stringify({ type: 'user', uuid: 'int-1', message: { role: 'user', content: [{ type: 'text', text: '[Request interrupted by user]' }] } }) + '\n');
    const n = new SimNet(2); const [A, B] = n.devs;
    A.setOwn([u1, a1, u2, stop]);
    A.write(CHAT, await claimBody(A.id, CHAT, A.own!.lines, true), []); n.syncAll();
    await B.hc.takeOver(CHAT, { reason: 'chip', knowing: true });
    B.setOwn([u1, a1, u2, stop]); n.syncAll();
    await A.hc.takeOver(CHAT, { reason: 'host-offline', knowing: true });
    const points = [...A.entries.values()].filter((e) => e.body?.kind === 'takeover').map((e) => (e.body as { atLines: number }).atLines);
    expect(points).toEqual([4, 4]);
  });
  // Stopped before anything came back: the question is the last line that means anything, with no interrupt line and no reply.
  it('a sealed head is taken whole, and what was handed over stays when the chat moves on with the other device off', async () => {
    const n = new SimNet(2); const [A, B] = n.devs; const own = [u1, a1, u2];
    A.setOwn(own);
    A.write(CHAT, await claimBody(A.id, CHAT, A.own!.lines, true), []); n.syncAll();
    await B.hc.takeOver(CHAT, { reason: 'chip', knowing: true, final: { v: '', lines: 3, hash: rawHashAt(own, 3) as string } });
    B.setOwn(own); n.syncAll();
    await A.hc.takeOver(CHAT, { reason: 'host-offline', knowing: true });
    expect([...A.entries.values()].filter((e) => e.body?.kind === 'takeover').map((e) => (e.body as { atLines: number }).atLines)).toEqual([3, 3]);
  });
  it('a device that drops off with no seal keeps the old rule: a reply still being written does not cross', async () => {
    const half = Buffer.from(JSON.stringify({ type: 'assistant', uuid: 'h-1', message: { id: 'msg_h', role: 'assistant', model: 'synthetic-model-1', stop_reason: null, content: [{ type: 'text', text: 'half' }] } }) + '\n');
    const n = new SimNet(2); const [A, B] = n.devs;
    A.setOwn([u1, a1, u2, half]); B.setOwn([u1, a1, u2, half]);
    A.write(CHAT, await claimBody(A.id, CHAT, A.own!.lines, true), []); n.syncAll();
    await B.hc.takeOver(CHAT, { reason: 'host-offline', knowing: true });
    expect(([...B.entries.values()].find((e) => e.body?.kind === 'takeover')!.body as { atLines: number }).atLines).toBe(3); // the question, never the half reply
  });
  // ---- an old seal the holder has written past (a move that failed after sealing)
  /** A holds `copies` (by generation), B holds the same, and A's seal names the first `lines` lines of `sealedOf`. B then moves with no copy named. */
  const afterSeal = async (copies: Buffer[][], sealedOf: Buffer[], lines: number, onB: Buffer[][] = copies) => {
    const n = new SimNet(2); const [A, B] = n.devs;
    copies.forEach((c, gen) => A.setOwn(c, gen));
    const claim = A.write(CHAT, await claimBody(A.id, CHAT, sealedOf, true), []);
    A.write(CHAT, { kind: 'seal', lease: claim.entry.id, lines, hash: rawHashAt(sealedOf, lines) as string, replyEndLines: lines } as never);
    n.syncAll();
    for (const [gen, c] of onB.entries()) B.held.set(`0:${gen}`, { writer: 0, gen, lines: [...c] });
    await B.hc.takeOver(CHAT, { reason: 'chip', knowing: true, finalWaitMs: 600 });
    return [...B.entries.values()].find((e) => e.body?.kind === 'takeover')!.body as { atLines: number; atHash: string };
  };
  const older = [u1, a1, L.user('an older branch'), L.assistantText('long ago', 'msg_o'), L.user('older still'), L.assistantText('more', 'msg_p'), L.user('and more')];
  const sealedCopy = [u1, a1, u2, a2];
  it('a longer copy that does not hold the sealed lines never sets the seal aside: the move waits for the sealed copy', async () => {
    await expect(afterSeal([older, sealedCopy], sealedCopy, 4, [older, sealedCopy.slice(0, 2)])).rejects.toThrow('checking');
  });
  it('the sealed copy is found behind an unrelated copy', async () => {
    const take = await afterSeal([older.slice(0, 2), sealedCopy], sealedCopy, 4);
    expect([take.atLines, take.atHash]).toEqual([4, rawHashAt(sealedCopy, 4)]);
  });
  it('a seal that is set aside stays the least that is kept', async () => {
    // the reply the seal named went on with another block: by the ordinary rule alone it is unfinished, and the cut would fall inside what was sealed
    const wentOn = [...sealedCopy, L.assistantText('and a taxi', 'msg_2')];
    const take = await afterSeal([wentOn], sealedCopy, 4);
    expect(take.atLines).toBe(4);
  });
  it('after the seal is set aside the point is taken from the copy that holds the sealed lines, not from a longer unrelated one', async () => {
    const wentOn = [...sealedCopy, L.user('and the car'), L.assistantText('the small one', 'msg_3')];
    const take = await afterSeal([older.concat(L.assistantText('x', 'msg_q'), L.user('y')), wentOn], sealedCopy, 4);
    expect([take.atLines, take.atHash]).toEqual([5, rawHashAt(wentOn, 5)]);
  });
  it('when the holder never wrote a copy of its own, the copy holding what it was handed is used, not whichever is listed first', async () => {
    const full = [u1, a1, u2, a2];
    const n = new SimNet(2); const [A, B] = n.devs;
    A.setOwn([u1, L.assistantText('another try', 'msg_z')], 0); A.setOwn(full, 1);
    A.write(CHAT, await claimBody(A.id, CHAT, full, true), []); n.syncAll();
    await B.hc.takeOver(CHAT, { reason: 'chip', knowing: true, final: { v: '', lines: 4, hash: rawHashAt(full, 4) as string } });
    n.syncAll();
    await A.hc.takeOver(CHAT, { reason: 'chip', knowing: true });   // B's program would not start: A takes the chat back
    const points = [...A.entries.values()].filter((e) => e.body?.kind === 'takeover').map((e) => e.body as { atLines: number; atHash: string });
    expect(points.map((p) => [p.atLines, p.atHash])).toEqual([[4, rawHashAt(full, 4)], [4, rawHashAt(full, 4)]]);
  });
  // With no confirmed finished reply the cut is right after the LAST REAL PROMPT: nothing the old device may still be writing crosses.
  const cutFor = async (own: Buffer[]): Promise<number> => {
    const n = new SimNet(2); const [A, B] = n.devs;
    A.setOwn(own); B.setOwn(own);
    A.write(CHAT, await claimBody(A.id, CHAT, A.own!.lines, true), []); n.syncAll();
    await B.hc.takeOver(CHAT, { reason: 'chip', knowing: true });
    return ([...B.entries.values()].find((e) => e.body?.kind === 'takeover')!.body as { atLines: number }).atLines;
  };
  it('no finished reply: a tool call still without its result is left behind, the person\'s prompt is kept', async () => {
    expect(await cutFor([u1, L.assistantTool('msg_9')])).toBe(1);
  });
  it('no finished reply: a trailing tool result is not a prompt, so the cut stays before the tool call', async () => {
    expect(await cutFor([u1, u2, L.assistantTool('msg_9'), L.toolResult()])).toBe(2);
  });
  it('a single finished reply that is not yet confirmed is cut off (it reaches the new device as the other copy; nothing is lost)', async () => {
    expect(await cutFor([u1, a1])).toBe(1);
  });
  it('a helper agent\'s own user line is not the person\'s prompt', async () => {
    expect(await cutFor([u1, L.assistantTool('msg_9'), L.sidechainUser('helper')])).toBe(1);
  });
  it('the summary written when Claude Code compacts is not the person\'s prompt', async () => {
    expect(await cutFor([u1, L.compactSummaryUser('summary')])).toBe(1);
  });
  it('a message typed while a reply runs (recorded as a queued attachment) is not a prompt, so the open tool call before it is not carried', async () => {
    expect(await cutFor([u1, L.assistantTool('msg_9'), L.attQueuedPrompt('typed meanwhile')])).toBe(1);
  });
  it('a prompt straight after an unanswered tool call is skipped: the cut falls back to the previous prompt', async () => {
    expect(await cutFor([u1, L.assistantTool('msg_9'), u2])).toBe(1);
  });
  it('a chat holding only tool results and no real prompt is refused', async () => {
    const n = new SimNet(2); const [A, B] = n.devs;
    A.setOwn([L.toolResult()]); B.setOwn([L.toolResult()]);
    A.write(CHAT, await claimBody(A.id, CHAT, A.own!.lines, true), []); n.syncAll();
    await expect(B.hc.takeOver(CHAT, { reason: 'chip', knowing: true })).rejects.toThrow('nothing-to-continue');
  });
  it('what counts as a real prompt, for both runtimes', () => {
    const b = (o: object): Uint8Array => Buffer.from(JSON.stringify(o));
    expect(isRealUserPrompt('claude-code', u1)).toBe(true);
    expect(isRealUserPrompt('claude-code', L.toolResult())).toBe(false);
    expect(isRealUserPrompt('claude-code', L.metaUser())).toBe(false);
    expect(isRealUserPrompt('claude-code', b({ type: 'user', message: { content: [{ type: 'text', text: '[Request interrupted by user]' }] } }))).toBe(false);
    expect(isRealUserPrompt('native', b({ type: 'user-message' }))).toBe(true);
    expect(isRealUserPrompt('native', b({ type: 'assistant-message' }))).toBe(false);
  });
});
