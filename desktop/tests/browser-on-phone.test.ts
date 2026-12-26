// A phone and the computer watching one Browser page: whose shape it has, who paces the pictures, and what a phone may not do.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'events';

const client = vi.hoisted(() => ({
  alive: true, handlers: new Map<string, (v?: any) => void>(),
  on(e: string, f: (v?: any) => void) { this.handlers.set(e, f); },
  cachedState: () => ({ run: 'running' }),
  commandIfAlive: vi.fn(), command: vi.fn(async (_c: any): Promise<any> => true),
}));
vi.mock('electron', () => ({ BrowserWindow: { getAllWindows: () => [] } }));
vi.mock('../src/main/assistant-browser/browser-electron', () => ({ getBrowserClient: () => client }));
import { browserChannels } from '../src/main/ipc/browser';
import { TYPING_SEED as S, typingSteps } from '../src/renderer/components/browser/soft-typing';

let ids = 100;
function screen(phone: boolean) {
  const events = new EventEmitter();
  const sender = { id: phone ? -ids++ : ids++, send: vi.fn(), once: (e: string, f: () => void) => events.once(e, f), isDestroyed: () => false };
  const ctx = phone ? { remote: { browserScreen: () => sender } } : { sender };
  const call = (name: string, payload: any) => browserChannels.find((c) => c.name === `browser:${name}`)!.handler(payload, ctx as any);
  return { sender, call, gone: () => events.emit('destroyed'), pictures: () => sender.send.mock.calls.filter((c) => c[0] === 'browser:frame').map((c) => c[1].data) };
}
const picture = (sessionId: string, data: string) => client.handlers.get('frame')!({ sessionId, data });
const sent = (cmd: string) => client.commandIfAlive.mock.calls.map((c) => c[0]).filter((c) => c.cmd === cmd);
beforeEach(() => { client.commandIfAlive.mockClear(); client.command.mockClear(); });

describe('one page, two screens', () => {
  it('a slow phone skips pictures and never holds up the computer', async () => {
    const pc = screen(false), phone = screen(true);
    await pc.call('watch', { sessionId: 'a' });
    await phone.call('watch', { sessionId: 'a' });
    picture('a', '1');
    await pc.call('frame-ack', { sessionId: 'a' });
    picture('a', '2');
    await pc.call('frame-ack', { sessionId: 'a' });
    picture('a', '3');
    expect(sent('ack')).toHaveLength(2);
    expect(pc.pictures()).toEqual(['1', '2', '3']);
    expect(phone.pictures()).toEqual(['1']);
    await phone.call('frame-ack', { sessionId: 'a' });
    expect(phone.pictures()).toEqual(['1', '3']);
    pc.gone(); // with the newest picture unacknowledged: the phone's own ack must keep the stream alive
    await phone.call('frame-ack', { sessionId: 'a' });
    expect(sent('ack')).toHaveLength(3);
  });

  it('the computer\'s panel opening by itself does not take the page\'s shape from a phone; a click there does', async () => {
    const pc = screen(false), phone = screen(true);
    await phone.call('watch', { sessionId: 'k' });
    await phone.call('view-size', { sessionId: 'k', width: 390, height: 600, phone: true });
    await pc.call('watch', { sessionId: 'k' });
    await pc.call('view-size', { sessionId: 'k', width: 700, height: 600 });
    expect(sent('view-size').at(-1)).toMatchObject({ width: 390, phone: true });
    await pc.call('input', { sessionId: 'k', event: { type: 'click', x: 1, y: 1 } });
    expect(sent('view-size').at(-1)).toMatchObject({ width: 700 });
    phone.gone(); pc.gone();
  });

  it('a screen that joins a still page gets the picture, and the stream outlives the one that was drawing', async () => {
    const pc = screen(false), phone = screen(true);
    await phone.call('watch', { sessionId: 'j' });
    picture('j', '1');
    await phone.call('frame-ack', { sessionId: 'j' });
    await pc.call('watch', { sessionId: 'j' });
    expect(pc.pictures()).toEqual(['1']);
    await pc.call('frame-ack', { sessionId: 'j' });
    await pc.call('unwatch', { sessionId: 'j' });
    await pc.call('watch', { sessionId: 'j' });
    await pc.call('frame-ack', { sessionId: 'j' });
    client.commandIfAlive.mockClear();
    picture('j', '2');
    pc.gone();
    expect(sent('ack')).toHaveLength(0); // the phone is still drawing it
    phone.gone();
    expect(sent('unwatch')).toHaveLength(1);
  });

  it('the page takes the shape of the screen in use, and goes back when the phone leaves', async () => {
    const pc = screen(false), phone = screen(true);
    await pc.call('watch', { sessionId: 'b' });
    await pc.call('view-size', { sessionId: 'b', width: 700, height: 600 });
    await phone.call('watch', { sessionId: 'b' });
    await phone.call('view-size', { sessionId: 'b', width: 390, height: 600, phone: true });
    expect(sent('view-size').at(-1)).toMatchObject({ width: 390, phone: true });
    await pc.call('input', { sessionId: 'b', event: { type: 'mouse', action: 'move', x: 1, y: 1 } });
    expect(sent('view-size').at(-1)).toMatchObject({ width: 390 });
    await pc.call('input', { sessionId: 'b', event: { type: 'wheel', x: 1, y: 1, dx: 0, dy: 5 } });
    expect(client.commandIfAlive.mock.calls.slice(-2).map((c) => c[0].cmd)).toEqual(['input', 'view-size']);
    expect(sent('view-size').at(-1)).toMatchObject({ width: 700 });
    await phone.call('input', { sessionId: 'b', event: { type: 'click', x: 1, y: 1 } });
    phone.gone();
    expect(sent('view-size').at(-1)).toMatchObject({ width: 700 });
    expect(sent('view-reset')).toHaveLength(0);
  });

  it('a phone that was alone leaves the assistant its own page size', async () => {
    const phone = screen(true);
    await phone.call('watch', { sessionId: 'c' });
    await phone.call('view-size', { sessionId: 'c', width: 390, height: 600, phone: true });
    await phone.call('unwatch', { sessionId: 'c' });
    expect(sent('view-reset')).toEqual([{ cmd: 'view-reset', sessionId: 'c' }]);
    await phone.call('watch', { sessionId: 'c' });
    expect(sent('view-size').at(-1)).toMatchObject({ width: 390, phone: true });
  });
});

it('takes the ids the Browser hands out, which start from the clock', async () => {
  const id = Date.now(), pc = screen(false);
  await pc.call('open', { sessionId: 'e', pick: { id, index: 1 } });
  await pc.call('open', { sessionId: 'e', cancelDownload: id });
  expect(client.command.mock.calls.map((c) => c[0])).toEqual([
    { cmd: 'open', sessionId: 'e', pick: { id, index: 1 } }, { cmd: 'open', sessionId: 'e', cancelDownload: id }]);
});

describe('what a phone hears and may change', () => {
  it('is told only about chats it asked about, until its connection ends', async () => {
    const phone = screen(true);
    await phone.call('state', { sessionId: 'd' });
    const push = (sessionId: string) => client.handlers.get('state')!({ sessionId, run: 'running', prompt: null });
    push('d'); push('other');
    expect(phone.sender.send.mock.calls.map((c) => c[1].sessionId)).toEqual(['d']);
    phone.gone(); push('d');
    expect(phone.sender.send).toHaveBeenCalledTimes(1);
  });

  it('may dismiss the explainer and nothing else in the settings', async () => {
    client.command.mockResolvedValueOnce({ browsers: [], chosen: null, settings: { alwaysAllowedSites: ['x.example'], alwaysAllowedFormSites: [] } });
    const got: any = await screen(true).call('update-settings', { useMyChrome: true, showWindow: true });
    expect(client.command).toHaveBeenCalledWith({ cmd: 'update-settings', patch: { explainerSeen: true } });
    expect(got.settings.alwaysAllowedSites).toEqual([]);
  });
});

describe('typing with an on-screen keyboard', () => {
  const back = { type: 'key', key: 'Backspace' };
  const text = (t: string) => ({ type: 'text', text: t });
  it.each([
    ['a letter', S + 'he', S + 'hel', [text('l')]],
    ['autocorrect rewriting a word', S + 'teh', S + 'the ', [back, back, text('he ')]],
    ['Backspace', S + 'he', S + 'h', [back]],
    ['Backspace over text typed earlier', S, S.slice(1), [back]],
    ['a held Backspace that takes everything', S + 'hi', '', [back, back, back]],
    ['Enter', S + 'hi', S + 'hi\n', [{ type: 'key', key: 'Enter' }]],
    ['one emoji swapped for another', S + '😀', S + '😁', [back, text('😁')]],
  ])('%s', (_n, before, after, steps) => { expect(typingSteps(before, after)).toEqual(steps); });
});

it('Backspace takes an emoji whole, and an accent apart from its letter', () => {
  const back = (n: number) => Array.from({ length: n }, () => ({ type: 'key', key: 'Backspace' }));
  expect(typingSteps(`${S}a\u{1F44D}\u{1F3FD}`, `${S}a`)).toEqual(back(1));
  expect(typingSteps(`${S}a\u{1F44D}\u{1F3FD}`, `${S}a\u{1F44D}`)).toEqual([...back(1), { type: 'text', text: '\u{1F44D}' }]);
  expect(typingSteps(`${S}e\u0301`, S)).toEqual(back(2));
});
