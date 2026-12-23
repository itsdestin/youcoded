// Stop pressed while a picture is still being shrunk: nothing is running yet, so the send itself must be called off.
import { describe, it, expect, vi } from 'vitest';
import { nativeChannels } from '../src/main/ipc/native';
import { IPC } from '../src/shared/backend-contract';

const channel = (name: string) => nativeChannels.find((c) => c.name === name)!.handler as (req: any, ctx: any) => any;

function chat(idle: boolean) {
  let finish!: () => void;
  const prepare = vi.fn(() => new Promise((r) => { finish = () => r({ kind: 'unchanged' }); }));
  const send = vi.fn(() => ({ status: 'sent' }));
  const token = {};
  const ctx = { runtime: {
    agy: { has: () => false }, imagePreparer: { prepare }, records: { noteSend: vi.fn() },
    nativeHost: { inputAdmission: () => token, inputAdmissionCurrent: () => true, imageLimitsFor: () => ({}), isIdle: () => idle, interrupt: vi.fn(), send },
  } };
  const first = channel(IPC.NATIVE_SEND)({ sessionId: 's', text: 'look', attachments: ['/a/huge.png'] }, ctx);
  const stop = async () => { await vi.waitFor(() => expect(prepare).toHaveBeenCalled()); channel(IPC.NATIVE_INTERRUPT)({ sessionId: 's' }, ctx); };
  return { ctx, send, first, stop, finish: () => finish() };
}

describe('Stop while a picture is being prepared', () => {
  it('answers at once, never sends it, and the next message still goes', async () => {
    const c = chat(true);
    await c.stop();
    // Answered before preparation ends, and the next message does not wait for it either.
    expect(await c.first).toEqual({ status: 'failed', reason: 'stopped' });
    expect(await channel(IPC.NATIVE_SEND)({ sessionId: 's', text: 'again' }, c.ctx)).toEqual({ status: 'sent' });
    c.finish();
    await new Promise((r) => setTimeout(r, 0));
    expect(c.send.mock.calls.map((call: unknown[]) => call[1])).toEqual(['again']);
  });

  it('while a reply is running, Stop leaves the message on its way to the queue', async () => {
    const c = chat(false);
    await c.stop();
    c.finish();
    expect(await c.first).toEqual({ status: 'sent' });
    expect(c.send).toHaveBeenCalledOnce();
  });
});
