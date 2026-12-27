// "Continue here" on a chat another device runs (watching deck W-6..W-9, chats-3 O-2), the engine layer: the window names the VERSION it is watching, the engine's own
// takeOver does the work, and every refusal comes back as a NAMED reason (never a guessed cause). Also the channel: switched off it does nothing, and it refuses a visiting browser.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { failureWords } from '../../src/renderer/components/mesh/mesh-words';
import { MeshDevicesUi } from '../../src/main/mesh/devices-ui';
import { meshChannels } from '../../src/main/ipc/mesh';
import { setActiveMeshUi } from '../../src/main/mesh/active';
import { Presses } from '../../src/main/mesh/presses';

afterEach(() => setActiveMeshUi(null));
const ui = (takeOver: (chat: string, o?: unknown) => Promise<string>, chatOfVersion: (v: string) => string | null = (v) => (v === 'ab12' ? 'claude-code:abc' : null)) =>
  new MeshDevicesUi({ presses: new Presses(), takeOver, chatOfVersion, inSet: () => true, hostStatus: () => ({ outcome: 'placed' }), placedSessionOf: () => null, removedHere: () => false, roster: { activeDevices: () => [], removedIds: () => new Set() } } as never);

describe('MeshDevicesUi.continueHere', () => {
  it('takes over the chat the version belongs to, and says ok once it is done', async () => {
    const takeOver = vi.fn(async () => 'entry');
    expect(await ui(takeOver).continueHere({ version: 'ab12' })).toEqual({ ok: true, sessionId: 'abc' });
    expect(takeOver).toHaveBeenCalledWith('claude-code:abc', { reason: 'host-offline', knowing: true, press: expect.any(String) });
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
  // the picked model is saved in one place, once the chat is here to run: a press that ends short of that leaves nothing behind
  it.each([
    ['the takeover is refused', async (): Promise<string> => { throw new Error('chat-too-big'); }, 'placed', 0],
    ['the files are still arriving', async (): Promise<string> => 'entry', 'waiting', 0],
    ['the chat is here', async (): Promise<string> => 'entry', 'placed', 1],
  ] as const)('a model picked, and %s: saved %#', async (_n, takeOver, outcome, times) => {
    const chooseModel = vi.fn(async () => {});
    const svc = { presses: new Presses(), takeOver, chooseModel, chatOfVersion: () => null, inSet: () => true, hostStatus: () => ({ outcome }), placeForPress: async () => {}, placedSessionOf: () => null, removedHere: () => false, roster: { activeDevices: () => [], removedIds: () => new Set() } };
    await new MeshDevicesUi(svc as never).continueHere({ chatId: 'claude-code:abc', model: 'haiku' });
    expect(chooseModel).toHaveBeenCalledTimes(times);
  });
  it('a chat that is already this device\'s answers ok with its id (a second press)', async () => {
    expect(await ui(async () => { throw new Error('already-host'); }).continueHere({ version: 'ab12' })).toEqual({ ok: true, sessionId: 'abc' });
  });
  it('a chat whose lines are still arriving is the named "chat-arriving"', async () => {
    const waiting = new MeshDevicesUi({ presses: new Presses(), takeOver: async () => 'e', chatOfVersion: () => 'claude-code:abc', inSet: () => true, placedSessionOf: () => null, hostStatus: () => ({ outcome: 'waiting' }), placeForPress: async () => {}, removedHere: () => false, roster: { activeDevices: () => [], removedIds: () => new Set() } } as never);
    expect(await waiting.continueHere({ version: 'ab12' })).toEqual({ ok: false, failure: { reason: 'chat-arriving' } });
  });
  it('a failure that is not even an Error is plain "error"', async () => {
    expect(await ui(async () => { throw 'x'; }).continueHere({ version: 'ab12' })).toEqual({ ok: false, failure: { reason: 'error' } });
  });
});

describe('Continue here while the other device is on (that device gives the chat away, so a reply is never cut)', () => {
  const facts = (name: string, isThis: boolean, online = true) => [{ chatId: 'claude-code:abc', device: name, deviceName: name, isThisDevice: isThis, deviceOnline: online, cwd: null }];
  /** `answer`: what the other device says when asked. `seen`: the chat's facts before the press, then after it. */
  const asked = (answer: unknown, ...seen: unknown[]) => {
    const takeOver = vi.fn(async () => 'e'); const moveChatTo = vi.fn(async () => answer);
    const t = new MeshDevicesUi({ presses: new Presses(), moveChatTo, takeOver, chats: async () => [], status: () => ({ deviceId: 'aa' }), chatOfVersion: () => 'claude-code:abc', inSet: () => true, hostStatus: () => ({ outcome: 'placed' }), placedSessionOf: () => null, removedHere: () => false, roster: { activeDevices: () => [], removedIds: () => new Set() } } as never);
    let calls = 0;
    (t as never as { chatFacts: () => Promise<unknown> }).chatFacts = async () => seen[Math.min(calls++, seen.length - 1)];
    return { ui: t, takeOver, moveChatTo };
  };
  it.each(['reply-running', 'error'])('is refused by name (%s) as that device answers, and nothing is taken over', async (reason) => {
    const t = asked({ ok: false, reason }, facts('Laptop', false));
    expect(await t.ui.continueHere({ version: 'ab12' })).toEqual({ ok: false, failure: { reason } });
    expect(t.takeOver).not.toHaveBeenCalled();
  });
  it('a second device wanting the same chat is told where it runs now (never an invented cause), and takes nothing', async () => {
    const t = asked({ ok: false, reason: 'busy' }, facts('Laptop', false), facts('Desktop', false));
    expect(await t.ui.continueHere({ version: 'ab12' })).toEqual({ ok: false, failure: { reason: 'chat-moved-first', detail: 'Desktop' } });
    expect(t.takeOver).not.toHaveBeenCalled();
  });
  it('when the other device is busy only because it is moving the chat HERE (the same outcome), nobody lost: ok, nothing taken over twice, no error', async () => {
    const t = asked({ ok: false, reason: 'busy' }, facts('Laptop', false), facts('Desktop', true));
    expect(await t.ui.continueHere({ version: 'ab12' })).toMatchObject({ ok: true, sessionId: 'abc' });
    expect(t.takeOver).not.toHaveBeenCalled();
  });
  it('words: "This chat moved to Desktop first." and nothing about another chat being busy', () => {
    expect(failureWords({ reason: 'chat-moved-first', detail: 'Desktop' })).toEqual({ message: 'This chat moved to Desktop first.' });
  });
  it('goes ahead when that device gives it away', async () => {
    const t = asked({ ok: true }, facts('Laptop', false), facts('Desktop', true));
    expect(await t.ui.continueHere({ version: 'ab12' })).toMatchObject({ ok: true });
    expect(t.moveChatTo).toHaveBeenCalled(); expect(t.takeOver).not.toHaveBeenCalled();
  });
  it('a device that is off cannot be asked: the chat is taken over', async () => {
    const t = asked({ ok: true }, facts('Laptop', false, false), facts('Desktop', true));
    expect(await t.ui.continueHere({ version: 'ab12' })).toMatchObject({ ok: true });
    expect(t.moveChatTo).not.toHaveBeenCalled(); expect(t.takeOver).toHaveBeenCalled();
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

describe('a resume our full server blocked says so', () => {
  const press = async (full: boolean, deviceOnline: boolean, said = 'chat-body-on-no-device-that-is-on: Phone') => {
    const t = new MeshDevicesUi({ presses: new Presses(), takeOver: async () => { throw new Error(said); }, moveChatTo: async () => ({ ok: false, reason: 'chat-unreachable' }), serverFull: () => full, chats: async () => [], status: () => ({ deviceId: 'aa' }), chatOfVersion: () => 'claude-code:abc', inSet: () => true, hostStatus: () => ({ outcome: 'placed' }), placedSessionOf: () => null, removedHere: () => false, roster: { activeDevices: () => [], removedIds: () => new Set() } } as never);
    (t as never as { chatFacts: () => Promise<unknown> }).chatFacts = async () => [{ chatId: 'claude-code:abc', device: 'Phone', deviceName: 'Phone', isThisDevice: false, deviceOnline, cwd: null }];
    const r = await t.continueHere({ version: 'ab12' });
    return r.ok ? 'ok' : r.failure.reason;
  };
  it('when the chat is only on a device that is off and the server has no room', async () => { expect(await press(true, false)).toBe('server-full'); });
  it('not when the server has room', async () => { expect(await press(false, false)).toBe('chat-unreachable'); });
  it('not when the other device is on: the server is not what stands in the way', async () => { expect(await press(true, true)).toBe('chat-unreachable'); });
  it('not for a refusal with a cause of its own', async () => { expect(await press(true, false, 'chat-too-big')).toBe('chat-too-big'); });
});
