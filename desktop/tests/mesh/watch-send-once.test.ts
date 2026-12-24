// A message a watching device sends again (it never heard the answer) is taken once, even after the chat or the app on the running device restarted.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { SendLedger, withSendLedger } from '../../src/main/mesh/watch/send-ledger';

const file = (): string => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'sends-')), 'sends.json');
const port = (ledger: SendLedger, call: (...a: any[]) => Promise<unknown>) => withSendLedger({ call }, () => 'claude-code:c1', ledger);
const sends = {
  'a Claude Code chat\'s queue': ['session:queue-action', { action: { kind: 'enqueue', queueId: 'q', payload: { sendEpoch: 'ep1', sendId: 'send-1', originalText: 'hi', displayContent: 'hi', attachments: [] } } }, { status: 'queued' }],
  'an assistant or Antigravity chat': ['native:send', { sendId: 'send-1', text: 'hi', attachments: [] }, { status: 'sent' }],
  'a typed line': ['session:claude-control', { kind: 'send-text', sendId: 'send-1', text: 'hi' }, { status: 'accepted' }],
} as const;

describe('a send repeated by a watching device', () => {
  for (const [kind, [channel, payload, taken]] of Object.entries(sends)) {
    it(`${kind}: reaches the chat once, also after the running app restarted`, async () => {
      const at = file(); const call = vi.fn(async () => taken);
      const first = port(new SendLedger(at), call);
      await first.call(null as never, 'v', channel, payload);
      expect(await first.call(null as never, 'v', channel, payload)).toMatchObject({ status: expect.stringMatching(/queued|accepted/) });
      await port(new SendLedger(at), call).call(null as never, 'v', channel, payload);   // the app restarted
      expect(call).toHaveBeenCalledTimes(1);
    });
  }
  it('two copies arriving together reach it once', async () => {
    let done: (v: unknown) => void = () => undefined;
    const call = vi.fn(() => new Promise((r) => { done = r; }));
    const p = port(new SendLedger(), call);
    const [channel, payload] = sends['an assistant or Antigravity chat'];
    const a = p.call(null as never, 'v', channel, payload); const b = p.call(null as never, 'v', channel, payload);
    await vi.waitFor(() => expect(call).toHaveBeenCalled());
    done({ status: 'sent' });
    await a; expect(await b).toMatchObject({ status: 'queued', duplicate: true });
    expect(call).toHaveBeenCalledTimes(1);
  });
  it('a send that was refused can be sent again', async () => {
    const call = vi.fn(async () => ({ status: 'failed' }));
    const p = port(new SendLedger(), call);
    const [channel, payload] = sends['an assistant or Antigravity chat'];
    await p.call(null as never, 'v', channel, payload); await p.call(null as never, 'v', channel, payload);
    expect(call).toHaveBeenCalledTimes(2);
  });
  it('asked "did it arrive?" after a restart, it says yes', async () => {
    const at = file(); const [channel, payload] = sends['a Claude Code chat\'s queue'];
    await port(new SendLedger(at), async () => ({ status: 'queued' })).call(null as never, 'v', channel, payload);
    const after = vi.fn(async (_p: unknown, _v: string, c: string) => (c === 'session:send-outcomes' ? { epoch: 'new', outcomes: { 'send-1': 'not-received' } } : { status: 'lookup', found: false }));
    const p = port(new SendLedger(at), after);
    expect(await p.call(null as never, 'v', 'session:queue-action', { action: { kind: 'lookup', queueId: 'q', sendId: 'send-1' } })).toEqual({ status: 'lookup', found: true, identity: { queueId: 'q', sendEpoch: 'ep1' } });
    expect(await p.call(null as never, 'v', 'session:send-outcomes', { ids: ['send-1'] })).toMatchObject({ outcomes: { 'send-1': 'received' } });
  });
});
