// Where a chat with no finished reply may be cut: right after the person's last real prompt that has no unanswered tool call anywhere before it.
import { describe, expect, it } from 'vitest';
import { keepThroughLastPrompt } from '../../src/main/mesh/real-prompt';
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
    expect(await keep([u1, call('a'), L.attQueuedPrompt('meanwhile')])).toBe(1);
  });
  it('native chats follow the same rule with their own line kinds', async () => {
    const n = (type: string, data: object = {}): Buffer => nl({ type, uuid: type, timestamp: 1, data });
    expect(await keep([n('user-message'), n('tool-use', { toolUseId: 'a' }), n('user-message')], 'native')).toBe(1);
    expect(await keep([n('user-message'), n('tool-use', { toolUseId: 'a' }), n('tool-result', { toolUseId: 'a' }), n('user-message')], 'native')).toBe(4);
  });
  it('no prompt at all gives 0', async () => { expect(await keep([call('a'), result('a')])).toBe(0); });
});
