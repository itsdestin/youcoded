// Stop pressed while a picture is still being shrunk: nothing is running yet, so the send itself must be called off.
import { describe, it, expect, vi } from 'vitest';
import { nativeChannels } from '../src/main/ipc/native';
import { IPC } from '../src/shared/backend-contract';

const channel = (name: string) => nativeChannels.find((c) => c.name === name)!.handler as (req: any, ctx: any) => any;

describe('Stop while a picture is being prepared', () => {
  it('does not send the message once preparation finishes, and the next message still goes', async () => {
    let finish!: () => void;
    const prepare = vi.fn(() => new Promise((r) => { finish = () => r({ kind: 'unchanged' }); }));
    const send = vi.fn(() => ({ status: 'sent' }));
    const token = {};
    const ctx = { runtime: {
      agy: { has: () => false }, imagePreparer: { prepare }, records: { noteSend: vi.fn() },
      nativeHost: { inputAdmission: () => token, inputAdmissionCurrent: () => true, imageLimitsFor: () => ({}), interrupt: vi.fn(), send },
    } };
    const first = channel(IPC.NATIVE_SEND)({ sessionId: 's', text: 'look', attachments: ['/a/huge.png'] }, ctx);
    await vi.waitFor(() => expect(prepare).toHaveBeenCalled());
    channel(IPC.NATIVE_INTERRUPT)({ sessionId: 's' }, ctx);
    finish();
    expect(await first).toEqual({ status: 'failed', reason: 'stopped' });
    expect(send).not.toHaveBeenCalled();
    expect(await channel(IPC.NATIVE_SEND)({ sessionId: 's', text: 'again' }, ctx)).toEqual({ status: 'sent' });
  });
});
