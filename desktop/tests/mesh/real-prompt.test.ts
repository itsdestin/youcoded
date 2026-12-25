// Where a chat with no finished reply may be cut: right after the person's last real prompt that has no unanswered tool call anywhere before it.
import { describe, expect, it } from 'vitest';
import { keepThroughLastPrompt, pointToKeep } from '../../src/main/mesh/real-prompt';
import { L } from './combine-kit/lines';

const nl = (o: object): Buffer => Buffer.from(JSON.stringify(o) + '\n');
const call = (...ids: string[]): Buffer => nl({ type: 'assistant', message: { id: `m-${ids.join('')}`, role: 'assistant', content: ids.map((id) => ({ type: 'tool_use', id, name: 'Bash', input: {} })) } });
const result = (id: string): Buffer => nl({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: 'ok' }] } });
const snapshot = (): Buffer => nl({ type: 'file-history-snapshot', messageId: 'x', snapshot: {} });
const store = (lines: Buffer[]) => ({ head: async () => ({ lines: lines.length }) as never, read: async (_l: Buffer, _s: number, a: number, b: number) => lines.slice(a, b) as never });
const keep = (lines: Buffer[], runtime: 'claude-code' | 'native' = 'claude-code'): Promise<number> => keepThroughLastPrompt(store(lines) as never, Buffer.alloc(0), runtime);
const u1 = L.user('one'); const u2 = L.user('two');

describe('the cut for a chat with no finished reply', () => {
  it('a prompt that follows a call with no result (with bookkeeping between them) is not a cut: the previous prompt is', async () => {
    expect(await keep([u1, call('a'), snapshot(), u2])).toBe(1);
  });
  it('parallel calls with one still unanswered keep the later prompt out', async () => {
    expect(await keep([u1, call('a', 'b'), result('a'), snapshot(), u2])).toBe(1);
    expect(await keep([u1, call('a', 'b'), result('a'), result("b"), snapshot(), u2])).toBe(6);
  });
  it('a call that has its result does not block a later prompt', async () => {
    expect(await keep([u1, call('a'), result('a'), u2])).toBe(4);
  });
  it('a helper agent\'s user line and a compact summary are not prompts', async () => {
    expect(await keep([u1, L.assistantText('done', 'msg_1'), L.sidechainUser('helper')])).toBe(1);
    expect(await keep([u1, L.assistantText('done', 'msg_1'), L.compactSummaryUser('summary')])).toBe(1);
  });
  it('a message typed while a reply runs (a queued attachment) is not a prompt', async () => {
    // (no open call here, so nothing else could be the reason the cut stays at the first prompt)
    expect(await keep([u1, L.assistantText('done', 'msg_1'), L.attQueuedPrompt('meanwhile')])).toBe(1);
  });
  it('native chats follow the same rule with their own line kinds', async () => {
    const n = (type: string, data: object = {}): Buffer => nl({ type, uuid: type, timestamp: 1, data });
    expect(await keep([n('user-message'), n('tool-use', { toolUseId: 'a' }), n('user-message')], 'native')).toBe(1);
    expect(await keep([n('user-message'), n('tool-use', { toolUseId: 'a' }), n('tool-result', { toolUseId: 'a' }), n('user-message')], 'native')).toBe(4);
  });
  it('no prompt at all gives 0', async () => { expect(await keep([call('a'), result('a')])).toBe(0); });
  it('a call made by the server itself (server_tool_use) is not a call that needs a result', async () => {
    const server = nl({ type: 'assistant', message: { id: 'ms', role: 'assistant', content: [{ type: 'server_tool_use', id: 'srv1', name: 'web_search', input: {} }] } });
    expect(await keep([u1, server, u2])).toBe(3);
  });
  it('an early call that never gets a result keeps every later prompt out: the cut stays at the last prompt before it (the rest stays in the other copy)', async () => {
    expect(await keep([u1, call('orphan'), u2, L.assistantText('later', 'msg_2'), L.user('three')])).toBe(1);
  });
  it('a call left unanswered before a finished reply does not keep a later message out: it crosses with that reply anyway', async () => {
    // (the program died mid-tool, the chat went on and finished a reply, then the person asked again)
    const lines = [u1, call('orphan'), u2, L.assistantText('later', 'msg_2'), L.user('three')];
    const s = { ...store(lines), replyEnds: async () => ({ confirmed: [3] }) };
    expect(await pointToKeep(s as never, Buffer.alloc(0), 'claude-code', { handed: null })).toBe(5);
  });
  it('lines that are not held any more (evicted head) are skipped as "nothing open", not an error', async () => {
    const lines = [u1, call('a'), u2, u1];
    const evicting = { head: async () => ({ lines: lines.length, evictedLines: 2 }) as never, read: async (_l: Buffer, _s: number, a: number, b: number) => (a < 2 ? 'evicted' : lines.slice(a, b)) as never };
    expect(await keepThroughLastPrompt(evicting as never, Buffer.alloc(0), 'claude-code')).toBe(4);
  });
  it('a long assistant line (type after the message, over 64 KiB) with a call still open is seen as one', async () => {
    const big = nl({ parentUuid: 'p', isSidechain: false, message: { id: 'mb', role: 'assistant', content: [{ type: 'text', text: 'x'.repeat(70_000) }, { type: 'tool_use', id: 'big1', name: 'Bash', input: {} }] }, type: 'assistant', uuid: 'u9', timestamp: '2026-04-05T06:00:00.000Z' });
    expect(await keep([u1, big, u2])).toBe(1);
    expect(await keep([u1, big, result('big1'), u2])).toBe(4);
  });
  it('a long line is parsed even when its type sits far from both ends', async () => {
    // the type and the open call are in the middle; 30 KiB of other keys follow it (nobody promised a key order)
    const odd = nl({ pad1: 'p'.repeat(40_000), message: { id: 'mo', role: 'assistant', content: [{ type: 'tool_use', id: 'odd1', name: 'Bash', input: {} }] }, type: 'assistant', pad2: 'q'.repeat(40_000), uuid: 'u7', timestamp: '2026-04-05T06:00:00.000Z' });
    expect(await keep([u1, odd, u2])).toBe(1);
  });
  it('a long result line with a bookkeeping-looking type nested inside its data still answers its call', async () => {
    const res = nl({ parentUuid: 'p', type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'n1', content: 'ok' }] }, uuid: 'u8', timestamp: '2026-04-05T06:00:00.000Z', toolUseResult: { rows: Array.from({ length: 4000 }, (_, i) => ({ type: 'system', i, pad: 'x'.repeat(20) })) } });
    expect(await keep([u1, call('n1'), res, u2])).toBe(4);
  });
  it('a long attachment line is left alone even when its data mentions a tool call', async () => {
    const att = nl({ parentUuid: 'p', isSidechain: false, attachment: { type: 'hook_additional_context', content: [{ type: 'tool_use', id: 'att1' }], pad: 'a'.repeat(80_000) }, type: 'attachment', uuid: 'u9', timestamp: '2026-04-05T06:00:00.000Z' });
    expect(await keep([u1, att, u2])).toBe(3);
  });
});
