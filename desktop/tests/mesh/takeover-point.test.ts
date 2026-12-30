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
  it('a chat whose last reply was an error moves on from the message, not the error', async () => {
    const err = Buffer.from(JSON.stringify({ type: 'assistant', uuid: 'e-1', isApiErrorMessage: true, message: { id: 'me', model: '<synthetic>', stop_reason: 'stop_sequence', content: [{ type: 'text', text: 'API Error' }] } }) + '\n');
    const turnTime = Buffer.from(JSON.stringify({ type: 'system', subtype: 'turn_duration', uuid: 'td-2' }) + '\n');
    const n = new SimNet(2); const [A, B] = n.devs;
    A.setOwn([u1, a1, u2, err, turnTime]);
    A.write(CHAT, await claimBody(A.id, CHAT, A.own!.lines, true), []); n.syncAll();
    await B.hc.takeOver(CHAT, { reason: 'chip', knowing: true });
    const take = [...B.entries.values()].find((e) => e.body?.kind === 'takeover')!.body as { atLines: number };
    expect(take.atLines).toBe(3); // the question is there once, and nothing after it
  });
  // Real Claude Code files often end on the answer with only its own bookkeeping after it (no next message, no turn time): a computer switched off then still holds a finished answer.
  const block = (content: object, stop: string | null, id = 'msg_2') => Buffer.from(JSON.stringify({ type: 'assistant', uuid: `b-${JSON.stringify(content).length}-${stop}`, message: { id, role: 'assistant', stop_reason: stop, content: [content] } }) + '\n');
  const hook = Buffer.from(JSON.stringify({ type: 'system', subtype: 'stop_hook_summary', uuid: 'sh-1' }) + '\n');
  const pointFor = async (lines: Buffer[]): Promise<number> => {
    const n = new SimNet(2); const [A, B] = n.devs;
    A.setOwn(lines);
    A.write(CHAT, await claimBody(A.id, CHAT, A.own!.lines, true), []); n.syncAll();
    await B.hc.takeOver(CHAT, { reason: 'host-offline', knowing: true });
    return ([...B.entries.values()].find((e) => e.body?.kind === 'takeover')!.body as { atLines: number }).atLines;
  };
  it('a finished answer at the very end of the file comes along', async () => {
    expect(await pointFor([u1, a1, u2, a2])).toBe(4);
    expect(await pointFor([u1, a1, u2, block({ type: 'thinking', thinking: 'hm' }, 'end_turn'), a2, hook])).toBe(5);
    expect(await pointFor([u1, a1, u2, block({ type: 'text', text: 'cut at the length limit' }, 'max_tokens')])).toBe(4);
  });
  it('an unfinished one stays out: no stop reason yet, only its thinking so far, or a tool call without its result', async () => {
    expect(await pointFor([u1, a1, u2, block({ type: 'text', text: 'half a sent' }, null)])).toBe(3);
    expect(await pointFor([u1, a1, u2, block({ type: 'thinking', thinking: 'hm' }, 'end_turn'), hook])).toBe(3);
    expect(await pointFor([u1, a1, u2, block({ type: 'text', text: 'let me look' }, 'tool_use'), block({ type: 'tool_use', id: 't1', name: 'Read', input: {} }, 'tool_use')])).toBe(3);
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
  it('a device that drops off with nothing handed over: a reply still being written does not cross', async () => {
    const half = Buffer.from(JSON.stringify({ type: 'assistant', uuid: 'h-1', message: { id: 'msg_h', role: 'assistant', model: 'synthetic-model-1', stop_reason: null, content: [{ type: 'text', text: 'half' }] } }) + '\n');
    const n = new SimNet(2); const [A, B] = n.devs;
    A.setOwn([u1, a1, u2, half]); B.setOwn([u1, a1, u2, half]);
    A.write(CHAT, await claimBody(A.id, CHAT, A.own!.lines, true), []); n.syncAll();
    await B.hc.takeOver(CHAT, { reason: 'host-offline', knowing: true });
    expect(([...B.entries.values()].find((e) => e.body?.kind === 'takeover')!.body as { atLines: number }).atLines).toBe(3); // the question, never the half reply
  });
  it('when the holder never wrote a copy of its own, the copy holding what it was handed is used, not whichever is listed first', async () => {
    const full = [u1, a1, u2, a2];
    const n = new SimNet(2); const [A, B] = n.devs;
    A.setOwn([u1, L.assistantText('another try', 'msg_z')], 0); A.setOwn(full, 1);
    A.write(CHAT, await claimBody(A.id, CHAT, full, true), []); n.syncAll();
    await A.hc.handOver(CHAT, B.id.deviceId.toString('hex'), { v: '', lines: 4, hash: rawHashAt(full, 4) as string }, null);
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
  it('a single finished reply comes along although no later line has confirmed it', async () => {
    expect(await cutFor([u1, a1])).toBe(2);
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
  it('a prompt straight after an unanswered tool call is kept: the person\'s last words stay in the chat', async () => {
    expect(await cutFor([u1, L.assistantTool('msg_9'), u2])).toBe(3);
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
