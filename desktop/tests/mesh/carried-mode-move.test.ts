// The permission mode a chat has when it moves to another device, through the REAL services (two devices, in-memory relay): the mode is written with the seal, the taking device reads it once, an older looser value never applies,
// and a chat taken over while the other device is off uses the latest recorded mode only within this device's own default. The app's own parts (sessions, window) are stand-ins.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cc } from '../../src/main/mesh/store/fixtures';
import { bindMeshHost } from '../../src/main/mesh/watch/app-bridge';
import { bindMoveHost } from '../../src/main/mesh/move-bridge';
import { chooseStartMode } from '../../src/main/mesh/carried-mode';
import { applyCarriedMode } from '../../src/main/carried-start';
import { serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { bindMeshHost(null); bindMoveHost(null); await W?.stopAll(); });

const SESSION = '7d1e2b71-8d3a-4f5b-a610-7c2d9e1f0a56';
const CHAT = `claude-code:${SESSION}`;
const APP_SESSION = 'app-desktop-9';
/** What device A's live session says its mode is right now (the app's own record of it). */
let aMode: string | null = 'plan';

async function setup() {
  aMode = 'plan';
  W = serviceWorld(['A', 'B']);
  const A = await W.boot('A'); const B = await W.boot('B');
  await A.svc.createSet(); await W.pair('A', 'B');
  await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
  const dir = path.join(A.claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `${SESSION}.jsonl`), Buffer.concat([cc.user('quince', { sessionId: SESSION, cwd: os.tmpdir() }), cc.block('c1', 'end_turn', 'text', { sessionId: SESSION })]));
  await A.svc.chatFeedPoke();
  await W.until(async () => { const r = (await B.svc.chats()).find((x) => x.chatId === CHAT); return !!r && r.hostDeviceName === 'A' && r.lines === 2; }, 'B holds the whole chat', 10_000);
  let live = true;
  (A.svc as { devicesOnline: () => Promise<string[]> }).devicesOnline = async () => [B.svc.status().deviceId];
  bindMeshHost({
    sessionIdForChat: (c: string) => (c === CHAT && live ? APP_SESSION : null), chatIdForSession: (s: string) => (s === APP_SESSION && live ? CHAT : null),
    instanceOf: () => null, open: async () => ({ ok: true, epoch: 'e', headSeq: 0, resume: 'events', before: [], page: null, after: [], facts: {} }), call: async () => ({ status: 'accepted' }), closeChat: async () => undefined,
  } as never);
  bindMoveHost({
    hasSession: (c) => c === CHAT && live, replyRunning: () => false, messageWaiting: () => false, providerOf: () => null,
    modeOf: (c) => (c === CHAT && live ? aMode : null),
    endSession: async (c) => { if (c === CHAT && live) live = false; return { windowId: 7 }; },
    canStart: async () => null, startSession: async () => true,
  });
  return { A, B };
}
// What device B's own start does with what the chat brought (ipc-handlers.ts startSession), for a device whose default is `claudeDefault` and which has / has not turned Skip permissions on
const startOn = async (carried: Awaited<ReturnType<import('../../src/main/mesh/service').MeshService['carriedModeFor']>>, o: { claudeDefault?: string; skip?: boolean } = {}) =>
  applyCarriedMode({ provider: 'claude', resumeSessionId: SESSION, cwd: '/p', skipPermissions: false } as { provider: string; resumeSessionId: string; cwd: string; skipPermissions: boolean; startMode?: string }, carried, {
    bypassAllowed: async () => o.skip === true, fullAutoAllowed: () => false, claudeDefault: () => o.claudeDefault ?? 'auto', setNativeMode: async () => undefined, log: () => undefined });

describe('the permission mode moves with the chat', () => {
  it('A moves the chat to B: B starts it in the mode the chat had at that moment, and only once', async () => {
    const { A, B } = await setup();
    expect((await A.svc.moveChatTo(B.svc.status().deviceId, CHAT)).ok).toBe(true);
    const carried = await B.svc.carriedModeFor(CHAT);
    expect(carried).toEqual({ mode: 'plan', sealed: true });
    expect((await startOn(carried)).startMode).toBe('plan');
    expect(await B.svc.carriedModeFor(CHAT)).toBeNull();   // consumed: a later restart never re-applies it over a change the person made since
  }, 180_000);

  it('an older, looser value never applies: the mode at the moment of the move is the one carried', async () => {
    const { A, B } = await setup();
    // an earlier move (or an older build) left a looser mode in the chat's settings
    await A.svc.setSetting(CHAT, 'permissionMode', 'bypass'); await A.svc.setSetting(CHAT, 'sealedMode', '0123456789abcdef:1:bypass');
    aMode = 'normal';
    expect((await A.svc.moveChatTo(B.svc.status().deviceId, CHAT)).ok).toBe(true);
    await W.until(async () => (await B.svc.settingsOf(CHAT)).sealedMode !== '0123456789abcdef:1:bypass', 'B sees the new sealed mode', 20_000);
    expect(await B.svc.carriedModeFor(CHAT)).toEqual({ mode: 'normal', sealed: true });
  }, 180_000);

  it('a chat that was in bypass does not turn Skip permissions on at a device that never did', async () => {
    const { A, B } = await setup();
    aMode = 'bypass';
    expect((await A.svc.moveChatTo(B.svc.status().deviceId, CHAT)).ok).toBe(true);
    const carried = await B.svc.carriedModeFor(CHAT);
    expect(carried).toEqual({ mode: 'bypass', sealed: true });
    const plain = await startOn(carried, { claudeDefault: 'auto' });
    expect(plain.skipPermissions).toBe(false); expect(plain.startMode).toBeUndefined();     // starts the way this device starts any chat
    expect((await startOn(carried, { skip: true })).skipPermissions).toBe(true);            // a device that did turn it on keeps the chat's mode
  }, 180_000);

  it('Continue here while A is on (B pulls): A seals its mode, B reads it', async () => {
    const { B } = await setup();
    // what "Continue here" does while A is on: ask A (it seals its head and its mode), then take the chat over at that head
    const held = await B.svc.holdForContinue(CHAT, false);
    expect(held.refused).toBeNull();
    await B.svc.takeOver(CHAT, { reason: 'chip', knowing: true, ...(held.fin ? { final: held.fin } : {}) });
    B.svc.releaseContinue(CHAT, held.held);
    expect(await B.svc.carriedModeFor(CHAT)).toEqual({ mode: 'plan', sealed: true });
  }, 180_000);

  it('Continue here with A off (nothing sealed): the latest recorded mode, and only when no looser than this device\'s own default', async () => {
    const { A, B } = await setup();
    await A.svc.setSetting(CHAT, 'permissionMode', 'auto');           // what A's session last reported (ipc-handlers.ts records every change)
    await W.until(async () => (await B.svc.settingsOf(CHAT)).permissionMode === 'auto', 'B has the recorded mode', 20_000);
    await W.stop('A');
    await B.svc.takeOver(CHAT, { reason: 'host-offline' });
    const carried = await B.svc.carriedModeFor(CHAT);
    expect(carried).toEqual({ mode: 'auto', sealed: false });
    expect((await startOn(carried, { claudeDefault: 'auto' })).startMode).toBe('auto');            // equal to the default: used
    expect((await startOn(carried, { claudeDefault: 'normal' })).startMode).toBeUndefined();       // looser than this device's default: the default is used
    expect(chooseStartMode({ kind: 'claude', carried: { mode: 'plan', sealed: false }, bypassAllowed: false, deviceDefault: 'normal' }).mode).toBe('plan');   // stricter: used
  }, 180_000);

  it('a holder that cannot tell its mode seals `none`, which carries nothing (not an older seal\'s mode)', async () => {
    const { A, B } = await setup();
    await A.svc.setSetting(CHAT, 'sealedMode', '0123456789abcdef:2:bypass');    // an older move's value, at the very same head (2 lines)
    aMode = null;
    expect((await A.svc.moveChatTo(B.svc.status().deviceId, CHAT)).ok).toBe(true);
    await W.until(async () => /:none$/.test(String((await B.svc.settingsOf(CHAT)).sealedMode)), 'B sees the `none` seal', 20_000);
    expect(await B.svc.carriedModeFor(CHAT)).toBeNull();
  }, 180_000);

  it('a chat with nothing recorded starts the ordinary way', async () => {
    const { B } = await setup();
    aMode = null;
    await B.svc.takeOver(CHAT, { reason: 'chip', knowing: true });
    expect(await B.svc.carriedModeFor(CHAT)).toBeNull();
  }, 180_000);
});
