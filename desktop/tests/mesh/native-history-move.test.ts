// A built-in chat moved back and forth between two computers that keep the project in different folders, written by the assistant's REAL
// session store. What is asserted is what the assistant would be GIVEN as history, never what a screen shows.
// (The random-moves stand-in writes only Claude Code chats, into one shared folder, so it cannot see any of this.)
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NativeHome } from '../../src/main/native-home';
import { SessionStore } from '../../src/main/harness/session-store';
import { rebuildHistory } from '../../src/main/harness/history-rebuild';
import { MeshDevicesUi } from '../../src/main/mesh/devices-ui';
import { bindMoveHost, type MoveHostApp } from '../../src/main/mesh/move-bridge';
import type { TranscriptEvent } from '../../src/shared/types';
import { serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { bindMoveHost(null); HOME = PAIRS['two home folders']; await W?.stopAll(); });

const SID = '7b2e4c10-9d3a-4f6b-8a21-5c0d9e8f1a33';
const CHAT = `native:${SID}`;
// (a different user name and place on each; the second pair is a Windows computer, whose folder names are written with backslashes)
const PAIRS = { 'two home folders': { A: '/home/anna/project', B: '/home/ben/work/project' }, 'a Windows computer and a Linux one': { A: 'C:\\Users\\Anna Smith\\Documents\\project', B: '/home/ben/work/project' } };
let HOME = PAIRS['two home folders'];
type Name = keyof typeof HOME;
type Dev = Awaited<ReturnType<ReturnType<typeof serviceWorld>['boot']>>;

let n = 0;
const event = (type: string, data: object): TranscriptEvent => ({ type, sessionId: SID, uuid: `u${++n}`, timestamp: n, data }) as unknown as TranscriptEvent;
const storeOf = (d: Dev) => new SessionStore(new NativeHome(d.home));

async function two() {
  W = serviceWorld(['A', 'B']);
  // (no session holds a chat's file at the moment it arrives: the giving device's hand-over ends it first)
  const d = { A: await W.boot('A', { chatInUse: () => false }), B: await W.boot('B', { chatInUse: () => false }) };
  await d.A.svc.createSet(); await W.pair('A', 'B');
  await W.until(() => [d.A, d.B].every((x) => x.svc.status().rosterCount >= 3), 'both know both', 60_000);
  // one project, two folders: each device reads the other's folder as its own
  for (const name of ['A', 'B'] as const) vi.spyOn(d[name].svc, 'localProjectFolder').mockImplementation(async (r) => (r === HOME.A || r === HOME.B ? HOME[name] : r));
  return d;
}
/** The person says `words` on `d`, and the assistant answers, through the real store. */
async function say(d: Dev, name: Name, words: string): Promise<void> {
  const s = storeOf(d);
  for (const e of [event('user-message', { text: words }), event('assistant-text', { text: `re ${words}` }), event('turn-complete', { model: 'm-1' })]) await s.append(HOME[name], e);
  await d.svc.chatFeedPoke();
}
/** What the assistant is given when `d` resumes the chat: every word the person said, in order. */
async function given(d: Dev, name: Name): Promise<string[]> {
  const s = storeOf(d);
  expect(s.readHeader(SID, HOME[name]), `${name} finds the record under its own folder`).not.toBeNull();
  const history = rebuildHistory(s.readEvents(SID, HOME[name]));
  return history.filter((m) => m.role === 'user').map((m) => (typeof m.content === 'string' ? m.content : m.content.map((p) => (p.type === 'text' ? p.text : '')).join('')));
}
async function move(from: Dev, to: Dev, words: string[]): Promise<void> {
  await W.until(async () => (await to.svc.chats()).some((r) => r.chatId === CHAT && r.versions.some((v) => v.lines === 1 + words.length * 3)), `${to.name} holds every line`, 60_000);
  from.carrier.setOnline(false);
  await to.svc.takeOver(CHAT, { reason: 'host-offline' });
  expect(to.svc.hostStatus(CHAT), JSON.stringify(to.svc.hostStatus(CHAT))).toMatchObject({ outcome: expect.stringMatching(/placed|kept-own-file/) });
  from.carrier.setOnline(true);
  await W.until(async () => (await from.svc.chats()).some((r) => r.chatId === CHAT && r.hostDevice === to.svc.status().deviceId), `${from.name} learns the chat moved`, 60_000);
}

describe('a built-in chat moved between two computers with different folders', () => {
  it.each(Object.keys(PAIRS) as Array<keyof typeof PAIRS>)('%s: the assistant is given the whole conversation after each of three moves', async (pair) => {
    HOME = PAIRS[pair];
    const d = await two();
    await storeOf(d.A).create({ v: 1, sessionId: SID, cwd: HOME.A, createdAt: 1, harnessId: 'assistant', binding: { providerId: 'p', modelId: 'm-1' } } as never);
    await say(d.A, 'A', 'W1');
    const said = ['W1'];
    for (const [from, to, words] of [['A', 'B', 'W2'], ['B', 'A', 'W3'], ['A', 'B', 'W4']] as const) {
      await move(d[from], d[to], said);
      expect(await given(d[to], to), `on ${to} after the move`).toEqual(said);
      await say(d[to], to, words); said.push(words);
      expect(await given(d[to], to)).toEqual(said);
    }
  }, 600_000);

  it('a model this computer lacks is asked about before the chat moves; the chat\'s own, and a picked one, move it', async () => {
    const d = await two();
    await storeOf(d.A).create({ v: 1, sessionId: SID, cwd: HOME.A, createdAt: 1, harnessId: 'assistant', binding: { providerId: 'p', modelId: 'm-0' } } as never);
    await storeOf(d.A).append(HOME.A, event('model-switch', { model: 'm-1', providerId: 'q' }));
    await d.A.svc.chatFeedPoke();
    await W.until(async () => (await d.B.svc.chats()).some((r) => r.chatId === CHAT && r.lines === 2), 'B holds the chat', 30_000);
    const has = new Set<string>();
    bindMoveHost({ nativeBinding: async (model: string, provider: string) => (has.has(`${provider}/${model}`) ? { providerId: provider, modelId: model } : null) } as unknown as MoveHostApp);
    // the record's LAST switch is the chat's model, not the one it started on
    expect(await d.B.svc.bindingHere(CHAT)).toEqual({ state: 'missing' });
    has.add('q/m-1');
    expect(await d.B.svc.bindingHere(CHAT)).toEqual({ state: 'ok', binding: { providerId: 'q', modelId: 'm-1' } });
    has.clear();
    const move = vi.spyOn(d.B.svc, 'moveChatTo');
    vi.spyOn(d.B.svc, 'projectIsHereFor').mockResolvedValue(true);
    const ui = new MeshDevicesUi(d.B.svc);
    expect(await ui.continueHere({ chatId: CHAT })).toMatchObject({ ok: false, failure: { reason: 'model-missing' } });
    expect(move, 'nothing was asked of the computer that runs it').not.toHaveBeenCalled();
    has.add('p/m-9');
    await d.B.svc.chooseModel(CHAT, { providerId: 'p', modelId: 'm-9' });
    expect(await d.B.svc.bindingHere(CHAT)).toEqual({ state: 'ok', binding: { providerId: 'p', modelId: 'm-9' } });
  }, 600_000);

  it('a chat whose record switched model without naming the provider is asked about, never started on the first one', async () => {
    const d = await two();
    await storeOf(d.A).create({ v: 1, sessionId: SID, cwd: HOME.A, createdAt: 1, harnessId: 'assistant', binding: { providerId: 'p', modelId: 'm-0' } } as never);
    await storeOf(d.A).append(HOME.A, event('model-switch', { model: 'm-1' }));
    await d.A.svc.chatFeedPoke();
    await W.until(async () => (await d.B.svc.chats()).some((r) => r.chatId === CHAT && r.lines === 2), 'B holds the chat', 30_000);
    // this device has the new model on the chat's FIRST provider, which may bill a different account: still asked
    bindMoveHost({ nativeBinding: async (model: string, provider: string) => ({ providerId: provider, modelId: model }) } as unknown as MoveHostApp);
    expect(await d.B.svc.bindingHere(CHAT)).toEqual({ state: 'missing' });
  }, 600_000);
});
