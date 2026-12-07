// "Continue here" on a chat another device runs (watching deck W-6..W-9, chats-3 O-2), the engine layer: the window names the VERSION it is watching, the engine's own
// takeOver does the work, and every refusal comes back as a NAMED reason (never a guessed cause). Also the channel: switched off it does nothing, and it refuses a visiting browser.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MeshDevicesUi } from '../../src/main/mesh/devices-ui';
import { meshChannels } from '../../src/main/ipc/mesh';
import { setActiveMeshUi } from '../../src/main/mesh/active';

afterEach(() => setActiveMeshUi(null));
const ui = (takeOver: (chat: string, o?: unknown) => Promise<string>, chatOfVersion: (v: string) => string | null = (v) => (v === 'ab12' ? 'claude-code:abc' : null)) =>
  new MeshDevicesUi({ takeOver, chatOfVersion } as never);

describe('MeshDevicesUi.continueHere', () => {
  it('takes over the chat the version belongs to, and says ok once it is done', async () => {
    const takeOver = vi.fn(async () => 'entry');
    expect(await ui(takeOver).continueHere('ab12')).toEqual({ ok: true });
    expect(takeOver).toHaveBeenCalledWith('claude-code:abc', { reason: 'host-offline' });
  });
  it('a version it does not know is "no copy", and nothing is taken over', async () => {
    const takeOver = vi.fn(async () => 'entry');
    expect(await ui(takeOver).continueHere('ff00')).toEqual({ ok: false, failure: { reason: 'chat-not-found' } });
    expect(await ui(takeOver).continueHere('not hex!')).toEqual({ ok: false, failure: { reason: 'chat-not-found' } });
    expect(takeOver).not.toHaveBeenCalled();
  });
  it.each([
    ['no-such-chat', 'chat-not-found'],
    ['checking', 'chat-checking'],
    ['already-host', 'already-here'],
    ['chat-body-on-no-device-that-is-on: Phone', 'chat-unreachable'],
    ['chat-too-big-to-fetch-back (limit 5 bytes)', 'chat-too-big'],
    ['something the engine never named', 'error'],
  ])('the engine\'s "%s" is the named reason "%s"', async (said, reason) => {
    expect(await ui(async () => { throw new Error(said); }).continueHere('ab12')).toEqual({ ok: false, failure: { reason } });
  });
  it('a failure that is not even an Error is plain "error"', async () => {
    expect(await ui(async () => { throw 'x'; }).continueHere('ab12')).toEqual({ ok: false, failure: { reason: 'error' } });
  });
});

describe('the mesh:continue-here channel', () => {
  const ch = meshChannels.find((c) => c.name === 'mesh:continue-here')!;
  it('exists, and a visiting browser is refused (the tap is on this device)', () => { expect(ch.remoteAllowed).toBe(false); });
  it('with the Mesh off it answers a named "off" and does nothing', async () => {
    expect(await ch.handler({ version: 'ab12' } as never, {} as never)).toEqual({ ok: false, failure: { reason: 'off' } });
  });
  it('passes the version to the engine layer', async () => {
    const continueHere = vi.fn(async () => ({ ok: true }));
    setActiveMeshUi({ continueHere } as never);
    await ch.handler({ version: 'ab12' } as never, {} as never);
    expect(continueHere).toHaveBeenCalledWith('ab12');
  });
});
