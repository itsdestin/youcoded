// "Continue here" on a chat another device runs (watching deck W-6..W-9, chats-3 O-2), the engine layer: the window names the VERSION it is watching, the engine's own
// takeOver does the work, and every refusal comes back as a NAMED reason (never a guessed cause). Also the channel: switched off it does nothing, and it refuses a visiting browser.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { failureWords } from '../../src/renderer/components/mesh/mesh-words';
import { MeshDevicesUi } from '../../src/main/mesh/devices-ui';
import { meshChannels } from '../../src/main/ipc/mesh';
import { setActiveMeshUi } from '../../src/main/mesh/active';

afterEach(() => setActiveMeshUi(null));
const ui = (takeOver: (chat: string, o?: unknown) => Promise<string>, chatOfVersion: (v: string) => string | null = (v) => (v === 'ab12' ? 'claude-code:abc' : null)) =>
  new MeshDevicesUi({ holdForContinue: async () => ({ refused: null, notes: [], held: null }), releaseContinue: () => {}, takeOver, chatOfVersion, inSet: () => true, hostStatus: () => ({ outcome: 'placed' }), placedSessionOf: () => null, removedHere: () => false, roster: { activeDevices: () => [] } } as never);

describe('MeshDevicesUi.continueHere', () => {
  it('takes over the chat the version belongs to, and says ok once it is done', async () => {
    const takeOver = vi.fn(async () => 'entry');
    expect(await ui(takeOver).continueHere({ version: 'ab12' })).toEqual({ ok: true, sessionId: 'abc' });
    expect(takeOver).toHaveBeenCalledWith('claude-code:abc', { reason: 'host-offline', knowing: true });
  });
  it('a version it does not know is "no copy", and nothing is taken over', async () => {
    const takeOver = vi.fn(async () => 'entry');
    expect(await ui(takeOver).continueHere({ version: 'ff00' })).toEqual({ ok: false, failure: { reason: 'chat-not-found' } });
    expect(await ui(takeOver).continueHere({ version: 'not hex!' })).toEqual({ ok: false, failure: { reason: 'chat-not-found' } });
    expect(takeOver).not.toHaveBeenCalled();
  });
  it.each([
    ['no-such-chat', 'chat-not-found'],
    ['checking', 'chat-checking'],
    ['chat-body-on-no-device-that-is-on: Phone', 'chat-unreachable'],
    ['chat-too-big-to-fetch-back (limit 5 bytes)', 'chat-too-big'],
    ['something the engine never named', 'error'],
  ])('the engine\'s "%s" is the named reason "%s"', async (said, reason) => {
    expect(await ui(async () => { throw new Error(said); }).continueHere({ version: 'ab12' })).toEqual({ ok: false, failure: { reason } });
  });
  it('a chat that is already this device\'s answers ok with its id (a second press)', async () => {
    expect(await ui(async () => { throw new Error('already-host'); }).continueHere({ version: 'ab12' })).toEqual({ ok: true, sessionId: 'abc' });
  });
  it('a chat whose lines are still arriving is the named "chat-arriving"', async () => {
    const waiting = new MeshDevicesUi({ holdForContinue: async () => ({ refused: null, notes: [], held: null }), releaseContinue: () => {}, takeOver: async () => 'e', chatOfVersion: () => 'claude-code:abc', inSet: () => true, placedSessionOf: () => null, hostStatus: () => ({ outcome: 'waiting' }), placeForPress: async () => {}, removedHere: () => false, roster: { activeDevices: () => [] } } as never);
    expect(await waiting.continueHere({ version: 'ab12' })).toEqual({ ok: false, failure: { reason: 'chat-arriving' } });
  });
  it('a failure that is not even an Error is plain "error"', async () => {
    expect(await ui(async () => { throw 'x'; }).continueHere({ version: 'ab12' })).toEqual({ ok: false, failure: { reason: 'error' } });
  });
});

describe('Continue here while the other device is on (a reply must not be cut)', () => {
  const withHold = (hold: unknown, takeOver = vi.fn(async () => 'e')) => ({ takeOver, release: vi.fn(), ui: new MeshDevicesUi({ holdForContinue: async () => hold, releaseContinue: (c: string, h: unknown) => (withHold as never as { rel?: (...a: unknown[]) => void }).rel?.(c, h), takeOver, chatOfVersion: () => 'claude-code:abc', inSet: () => true, hostStatus: () => ({ outcome: 'placed' }), placedSessionOf: () => null, removedHere: () => false, roster: { activeDevices: () => [] } } as never) });
  it('is refused by name while the device that runs the chat is writing a reply, and nothing is taken over', async () => {
    const t = withHold({ refused: { ok: false, reason: 'reply-running', notes: [] }, notes: [], held: null });
    expect(await t.ui.continueHere({ version: 'ab12' })).toEqual({ ok: false, failure: { reason: 'reply-running' } });
    expect(t.takeOver).not.toHaveBeenCalled();
  });
  it('is refused (error) when the device that runs the chat could not be asked, and nothing is taken over', async () => {
    const t = withHold({ refused: { ok: false, reason: 'error', notes: [] }, notes: [], held: null });
    expect(await t.ui.continueHere({ version: 'ab12' })).toEqual({ ok: false, failure: { reason: 'error' } });
    expect(t.takeOver).not.toHaveBeenCalled();
  });
  it('a second device wanting the same chat is told where it runs now (never an invented cause), and takes nothing', async () => {
    const facts = (device: string, name: string, isThis: boolean) => [{ chatId: 'claude-code:abc', device, deviceName: name, isThisDevice: isThis, cwd: null }];
    let calls = 0;
    const t = withHold({ refused: { ok: false, reason: 'busy', notes: [] }, notes: [], held: null }); const ui = t.ui;
    // the chat first runs on Laptop, then (the winner committed) on Desktop
    (ui as never as { chatFacts: () => Promise<unknown> }).chatFacts = async () => (calls++ < 1 ? facts('aa', 'Laptop', false) : facts('bb', 'Desktop', false)) as never;
    expect(await ui.continueHere({ version: 'ab12' })).toEqual({ ok: false, failure: { reason: 'chat-moved-first', detail: 'Desktop' } });
    expect(t.takeOver).not.toHaveBeenCalled();
  });
  // two-computer run 18: "Continue here" here and "Move to <this device>" there pressed within 19 ms; the move won and the chat arrived HERE, yet this press showed "something went wrong"
  it('when the other device is busy only because it is moving the chat HERE (the same outcome), nobody lost: ok, nothing taken over twice, no error', async () => {
    const facts = (device: string, name: string, isThis: boolean) => [{ chatId: 'claude-code:abc', device, deviceName: name, isThisDevice: isThis, cwd: null }];
    let calls = 0;
    const t = withHold({ refused: { ok: false, reason: 'busy', notes: [] }, notes: [], held: null });
    (t.ui as never as { chatFacts: () => Promise<unknown> }).chatFacts = async () => (calls++ < 1 ? facts('aa', 'Laptop', false) : facts('bb', 'Desktop', true)) as never;
    expect(await t.ui.continueHere({ version: 'ab12' })).toMatchObject({ ok: true, sessionId: 'abc' });
    expect(t.takeOver).not.toHaveBeenCalled();
  });
  it('words: "This chat moved to Desktop first." and nothing about another chat being busy', () => {
    expect(failureWords({ reason: 'chat-moved-first', detail: 'Desktop' })).toEqual({ message: 'This chat moved to Desktop first.' });
  });
  it('goes ahead when that device is not writing one', async () => {
    const t = withHold({ refused: null, notes: [], held: 'cc'.repeat(16) });
    expect(await t.ui.continueHere({ version: 'ab12' })).toMatchObject({ ok: true });
    expect(t.takeOver).toHaveBeenCalled();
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
    expect(continueHere).toHaveBeenCalledWith({ chatId: undefined, version: 'ab12' });
  });
});
