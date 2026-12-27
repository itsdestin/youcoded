// People's devices run different versions for weeks. A pretend NEXT version writes things this build does not know, this build (the old one) takes them,
// and then it is "updated" (told to read them, restarted): nothing may be lost, and both devices must end up equal.
// WHY the next version is pretended with `UNDERSTANDS` / `TAKEOVER_REASONS` (what a build understands): both devices run in one process.
// The "review" cases are the seven faults an independent reviewer ran against the first version of this.
import { chooseStartMode, pickCarried } from '../../src/main/mesh/carried-mode';
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ControlLog } from '../../src/main/mesh/control/control-log';
import { TAKEOVER_REASONS, readStored, toStoreEntry } from '../../src/main/mesh/control/entries';
import { MAX_UNKNOWN_BYTES, RosterVerifier, UNDERSTANDS, encodeEntry, makeAddEntry, makeGenesisEntry, makeHelloEntry, makeRemoveEntry, makeSuperHostEntry, parseEntry, signEntry, type SignedEntry } from '../../src/main/mesh/crypto/roster';
import { generateIdentity, type DeviceIdentity } from '../../src/main/mesh/crypto/identity';
import { encodeStatement, parseStatement, signStatement, verifyStatement } from '../../src/main/mesh/crypto/generation';
import { setIdFor } from '../../src/main/mesh/crypto/identity';
import { carryOver } from '../../src/main/mesh/join-sets';
import { FRAME_VERSION } from '../../src/main/mesh/crypto/frames';
import { MeshDevicesUi } from '../../src/main/mesh/devices-ui';
import type { MeshService } from '../../src/main/mesh/service';
import { cc } from './support/store/fixtures';
import { serviceWorld, type SDev } from './service-world';
vi.setConfig({ testTimeout: 240_000 });

const reasons = TAKEOVER_REASONS as unknown as string[];
let W: ReturnType<typeof serviceWorld>;
afterEach(async () => {
  await W?.stopAll(); vi.restoreAllMocks();
  UNDERSTANDS.clear();
  const i = reasons.indexOf('from-the-future'); if (i >= 0) reasons.splice(i, 1);
});

const session = (n: number): string => `0000000${n}-6a7d-4e2c-9d11-5f0a8e7c2b64`;
const chatOf = (n: number): string => `claude-code:${session(n)}`;

async function twoDevices() {
  const logs: ControlLog[] = [];
  const start = ControlLog.prototype.start;
  vi.spyOn(ControlLog.prototype, 'start').mockImplementation(function (this: ControlLog) { logs.push(this); return start.call(this); });
  W = serviceWorld(['A', 'B']);
  const booted: Record<string, { dev: SDev; log: ControlLog }> = {};
  // WHY by order: a service starts its chat log, then its records log, once it is in a set
  const logFrom = async (at: number): Promise<ControlLog> => { await W.until(() => logs.length >= at + 2, 'the logs start', 60_000); return logs[at]; };
  const A = await W.boot('A'); const B = await W.boot('B');
  await A.svc.createSet(); booted.A = { dev: A, log: await logFrom(0) };
  const atB = logs.length; await W.pair('A', 'B'); booted.B = { dev: B, log: await logFrom(atB) };
  const boot = async (n: string) => { const at = logs.length; const dev = await W.boot(n); booted[n] = { dev, log: await logFrom(at) }; return booted[n]; };
  await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
  // two chats that run on B
  for (const n of [1, 2]) {
    const d = path.join(booted.B.dev.claudeDir, '-synthetic-project'); fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, `${session(n)}.jsonl`), Buffer.concat([cc.user('q', { sessionId: session(n) }), cc.block('c1', 'end_turn', 'text', { sessionId: session(n) }), cc.turnDuration()]));
  }
  await booted.B.dev.svc.chatFeedPoke();
  const row = async (svc: MeshService, n: number) => (await svc.chats()).find((c) => c.chatId === chatOf(n));
  await W.until(async () => (await row(booted.A.dev.svc, 1))?.lines === 3 && (await row(booted.A.dev.svc, 2))?.lines === 3, 'A holds both chats', 60_000);
  await W.inSync(60_000);
  /** A (the newer build) writes an entry of chat `n`; it reaches B as any entry does. */
  const fromA = async (n: number, f: { kind: string; body: Record<string, unknown>; must?: string[]; extra?: Record<string, string> }, signer?: DeviceIdentity): Promise<SignedEntry> => {
    const a = booted.A.log; const seen = (await a.entries(chatOf(n))).map((e) => e.entry.id);
    const e = signEntry(signer ?? (booted.A.dev.svc as unknown as { id: DeviceIdentity }).id, { ...f, body: f.body as never, seen, at: Date.now(), chat: chatOf(n) });
    await a.accept(encodeEntry(e)); await booted.B.log.accept(encodeEntry(e));
    await (booted.B.dev.svc as unknown as { onControlChanged(c: string): Promise<void> }).onControlChanged(chatOf(n));
    return e;
  };
  /** A moves chat `n` to itself. */
  const takeover = async (n: number, more: { reason: string; must?: string[]; extra?: Record<string, string>; mode?: string }, by?: DeviceIdentity) => {
    const id = by ?? (booted.A.dev.svc as unknown as { id: DeviceIdentity }).id;
    const claim = (await booted.A.log.entries(chatOf(n))).find((e) => e.body?.kind === 'claim')!;
    const head = (claim.body as { head: { lines: number; hash: string } }).head;
    return fromA(n, { kind: 'takeover', body: { parent: [claim.entry.id], to: id.deviceId, segment: 0, atLines: head.lines, atHash: Buffer.from(head.hash, 'hex'), knowing: true, reason: more.reason, newerField: 'x', ...(more.mode ? { mode: more.mode } : {}) }, ...(more.must ? { must: more.must, extra: more.extra } : {}) }, id);
  };
  const held = async (log: ControlLog, n: number): Promise<string[]> => (await log.entries(chatOf(n))).map((e) => e.idHex).sort();
  const hostOn = async (svc: MeshService, n: number) => (await row(svc, n))?.hostDevice;
  return { booted, boot, row, fromA, takeover, held, hostOn };
}

describe('a newer build\'s chat entries', () => {
  it('a new field, a new kind and a new setting choice: kept, nothing marked, nothing shown', async () => {
    const t = await twoDevices(); const B = t.booted.B.dev;
    const made = [
      await t.fromA(1, { kind: 'renamed', body: { title: 'Named there', colour: 'red' } }),
      await t.fromA(1, { kind: 'a-kind-from-the-future', body: { anything: 1 } }),
      await t.fromA(1, { kind: 'flag', body: { name: 'priority', on: true, until: 5 } }),
    ];
    const r = await t.row(B.svc, 1);
    expect(r).toMatchObject({ title: 'Named there', flags: { priority: true } });
    expect(r?.updateNeeded).toBeUndefined();
    expect(B.svc.sendHeld(chatOf(1))).toBeNull();
    const ids = await t.held(t.booted.B.log, 1);
    for (const e of made) expect(ids).toContain(e.id.toString('hex'));
    expect(ids).toEqual(await t.held(t.booted.A.log, 1));
  });

  for (const [name, more, update] of [
    ['a new value in a known entry', { reason: 'from-the-future' } as { reason: string; must?: string[]; extra?: Record<string, string> }, () => { reasons.push('from-the-future'); }],
    ['a `must` this build does not know', { reason: 'chip', must: ['later-limit'] as string[], extra: { alsoSigned: 'yes' } as Record<string, string> }, () => { UNDERSTANDS.add('later-limit'); }],
  ] as const) {
    it(`${name}: only that chat says to update and is not acted on; after the update it takes effect by itself`, async () => {
      const t = await twoDevices(); let B = t.booted.B.dev;
      const e = await t.takeover(1, more);
      expect((await t.row(B.svc, 1))?.updateNeeded).toBe(true);
      expect(B.svc.sendHeld(chatOf(1))).toEqual({ why: 'update' });
      expect(await t.hostOn(B.svc, 1)).toBe(B.svc.status().deviceId);   // not acted on
      expect(await B.svc.moveChatTo(t.booted.A.dev.svc.status().deviceId, chatOf(1))).toMatchObject({ ok: false, reason: 'update-needed' });
      expect((await t.row(B.svc, 2))?.updateNeeded).toBeUndefined();    // only that chat
      expect(B.svc.sendHeld(chatOf(2))).toBeNull();
      // review 4: the start gate, which asks before anything runs
      expect(await new MeshDevicesUi(B.svc).chatElsewhere('claude-code', session(1))).toBe(chatOf(1));
      expect(await new MeshDevicesUi(B.svc).chatElsewhere('claude-code', session(2))).toBeNull();
      expect(await t.held(t.booted.B.log, 1)).toContain(e.id.toString('hex'));
      const kept = (await t.booted.B.log.entries(chatOf(1))).find((x) => x.idHex === e.id.toString('hex'))!;
      expect(encodeEntry(kept.entry)).toEqual(encodeEntry(e));           // passed on byte for byte

      await W.stop('B'); update(); B = (await t.boot('B')).dev;
      // (A is the newer build all along; in this one process it must read its own entry again)
      await W.stop('A'); const A = (await t.boot('A')).dev;
      await W.until(async () => { const r = await t.row(B.svc, 1); return !!r && !r.updateNeeded && r.hostDevice === A.svc.status().deviceId; }, 'the kept entry takes effect', 60_000);
      expect(await t.held(t.booted.B.log, 1)).toEqual(await t.held(t.booted.A.log, 1));
      expect(await t.hostOn(t.booted.A.dev.svc, 1)).toBe(await t.hostOn(B.svc, 1));
    });
  }
});

describe('a newer build\'s choice that must not fall back', () => {
  const settings = (svc: MeshService, n: number) => svc.settingsOf(chatOf(n));
  /** What a reopened chat starts in, from everything B holds (the hand-over's value first). */
  const startsIn = async (svc: MeshService, n: number) => chooseStartMode({ kind: 'claude', carried: pickCarried(await settings(svc, n), null) }).mode;

  it('an unknown permission mode: nothing is marked, and the chat asks for everything instead of an earlier, looser choice', async () => {
    const t = await twoDevices(); const B = t.booted.B.dev;
    await t.fromA(1, { kind: 'setting', body: { field: 'permissionMode', value: 'bypass' } });
    expect(await startsIn(B.svc, 1)).toBe('bypass');
    await t.fromA(1, { kind: 'setting', body: { field: 'permissionMode', value: 'ask-always' } });
    await W.until(async () => (await startsIn(B.svc, 1)) === 'normal', 'asks for everything', 60_000);
    expect((await t.row(B.svc, 1))?.updateNeeded).toBeUndefined();
    expect(B.svc.sendHeld(chatOf(1))).toBeNull();
  });

  it('what a start writes down ("normal") does not erase the unreadable choice; a mode the person picks does', async () => {
    const t = await twoDevices(); const B = t.booted.B.dev;
    await t.fromA(1, { kind: 'setting', body: { field: 'permissionMode', value: 'ask-always' } });
    expect(await B.svc.setSetting(chatOf(1), 'permissionMode', 'normal')).toBe(false);
    expect((await settings(B.svc, 1)).permissionMode).toBe('unreadable');
    expect(await B.svc.setSetting(chatOf(1), 'permissionMode', 'auto-accept')).toBe(true);
    expect(await B.svc.setSetting(chatOf(1), 'permissionMode', 'normal')).toBe(true);
  });

  it('the same from a hand-over that names an unknown mode', async () => {
    const t = await twoDevices(); const B = t.booted.B.dev;
    await t.fromA(2, { kind: 'setting', body: { field: 'permissionMode', value: 'bypass' } });
    await t.takeover(2, { reason: 'hand-over', mode: 'ask-always' });
    expect((await t.row(B.svc, 2))?.updateNeeded).toBeUndefined();
    const read = (await t.booted.B.log.entries(chatOf(2))).find((e) => e.body?.kind === 'takeover')!.body as { mode?: string };
    expect(chooseStartMode({ kind: 'claude', carried: pickCarried({ permissionMode: 'bypass' }, read.mode!) }).mode).toBe('normal');
    expect(chooseStartMode({ kind: 'native', carried: pickCarried({}, read.mode!) }).mode).toBe('ask');
  });

  for (const [name, replying] of [['a reply being written', true], ['an idle chat\'s program', false]] as const) {
    it(`${name} is ended when the chat gets marked`, async () => {
      const t = await twoDevices(); const B = t.booted.B.dev;
      const ended: string[] = []; const told: string[] = [];
      (B.svc as unknown as { o: { sessions: unknown } }).o.sessions = { hasSession: (c: string) => c === chatOf(1) && !ended.length, replyRunning: () => replying, messageWaiting: () => false, needsUpdate: () => { told.push('told'); }, watchedWaiting: () => null, dropUnsent: async () => {}, takeInWaiting: async () => {}, endSession: async (c: string) => { ended.push(c + (told.length ? ' after the screen was told' : '')); return { windowId: null }; } };
      await t.takeover(1, { reason: 'chip', must: ['later-limit'] });
      await W.until(() => ended.length > 0, 'the program is ended', 60_000);
      expect(ended).toEqual([`${chatOf(1)} after the screen was told`]);
      // a session that was still starting then is ended when it appears
      ended.length = 0; told.length = 0;
      await B.svc.sessionAppeared(chatOf(1));
      expect(ended).toEqual([`${chatOf(1)} after the screen was told`]);
    });
  }
});

describe('a device a newer build added (review)', () => {
  /** A and B, then A admits C with something B does not understand. C is a key this test signs with. */
  async function withNewDevice() {
    const t = await twoDevices(); const B = t.booted.B.dev; const C = generateIdentity();
    const idA = (t.booted.A.dev.svc as unknown as { id: DeviceIdentity }).id;
    const put = async (e: SignedEntry): Promise<void> => { await t.booted.A.dev.svc.roster.append(e); await B.svc.roster.append(e); };
    await put(makeAddEntry(idA, { name: 'Tablet', platform: 'linux', signKey: C.signKey, agreeKey: C.agreeKey }, B.svc.roster.heads(), Date.now(), ['later-limit']));
    const hexC = C.deviceId.toString('hex');
    return { t, B, C, idA, put, hexC, ui: () => new MeshDevicesUi(B.svc) };
  }

  it('1: it is a member, not a removed one, and a chat B starts afterwards still reaches A', async () => {
    const { t, B, hexC, ui } = await withNewDevice();
    expect(B.svc.roster.excludedIds().size).toBe(0);
    expect((await ui().state()).devices!.find((d) => d.id === hexC)).toMatchObject({ name: 'Tablet', updateNeeded: true });
    expect(await ui().newChatOffer(hexC)).toMatchObject({ ok: false, reason: 'update-needed' });
    const d = path.join(B.claudeDir, '-synthetic-project');
    fs.writeFileSync(path.join(d, `${session(3)}.jsonl`), Buffer.concat([cc.user('q', { sessionId: session(3) }), cc.block('c1', 'end_turn', 'text', { sessionId: session(3) }), cc.turnDuration()]));
    await B.svc.chatFeedPoke();
    await W.until(async () => (await t.row(t.booted.A.dev.svc, 3))?.lines === 3, 'A gets the chat B started', 60_000);
  });

  it('once it is removed, what it wrote that this build cannot read marks nothing', async () => {
    const { t, B, C, idA, put } = await withNewDevice();
    await t.takeover(1, { reason: 'chip', must: ['later-limit'] }, C);
    expect((await t.row(B.svc, 1))?.updateNeeded).toBe(true);
    await put(makeRemoveEntry(idA, C.deviceId, B.svc.roster.heads(), Date.now()));
    await W.until(async () => !(await t.row(B.svc, 1))?.updateNeeded, 'the mark goes', 60_000);
    expect(B.svc.sendHeld(chatOf(1))).toBeNull();
  });

  it('once it is removed, its unreadable permission choice still keeps an earlier, looser one from applying', async () => {
    const { t, B, C, idA, put } = await withNewDevice();
    await t.fromA(1, { kind: 'setting', body: { field: 'permissionMode', value: 'bypass' } });
    await t.fromA(1, { kind: 'setting', body: { field: 'permissionMode', value: 'ask-always' }, must: ['later-limit'] }, C);
    expect((await t.row(B.svc, 1))?.updateNeeded).toBe(true);
    await put(makeRemoveEntry(idA, C.deviceId, B.svc.roster.heads(), Date.now()));
    await W.until(async () => !(await t.row(B.svc, 1))?.updateNeeded, 'the mark goes', 60_000);
    expect(chooseStartMode({ kind: 'claude', carried: pickCarried(await B.svc.settingsOf(chatOf(1)), null) }).mode).toBe('normal');
  });

  it('2 and 7: its removal of another device is obeyed, and once it is removed its row is gone', async () => {
    const { B, C, idA, put, hexC, ui } = await withNewDevice(); const D = generateIdentity(); const hexD = D.deviceId.toString('hex');
    await put(makeAddEntry(idA, { name: 'Phone', platform: 'android', signKey: D.signKey, agreeKey: D.agreeKey }, B.svc.roster.heads(), Date.now()));
    await put(makeRemoveEntry(C, D.deviceId, B.svc.roster.heads(), Date.now()));
    expect(B.svc.roster.signKeyFor(D.deviceId)).toBeUndefined();
    expect([...B.svc.roster.excludedIds()]).toEqual([hexD]);
    await put(makeRemoveEntry(idA, C.deviceId, B.svc.roster.heads(), Date.now()));
    expect((await ui().state()).devices!.map((d) => d.id)).not.toContain(hexC);
  });

  it('3: a chat it takes over in ordinary words is its chat; one it marks `must` is not startable here', async () => {
    const { t, B, C, hexC, ui } = await withNewDevice();
    await t.takeover(1, { reason: 'chip' }, C);
    expect((await t.row(B.svc, 1))?.updateNeeded).toBeUndefined();   // its ordinary entry is read like anyone's
    await W.until(async () => (await t.hostOn(B.svc, 1)) === hexC, 'B sees C runs it', 60_000);
    expect(await ui().chatElsewhere('claude-code', session(1))).toBe(chatOf(1));
    await t.takeover(2, { reason: 'chip', must: ['later-limit'] }, C);
    expect((await t.row(B.svc, 2))?.updateNeeded).toBe(true);
    expect(await ui().chatElsewhere('claude-code', session(2))).toBe(chatOf(2));
    expect(B.svc.sendHeld(chatOf(2))).toEqual({ why: 'update' });
  });
});

describe('a newer build\'s device list and key statements', () => {
  const A = generateIdentity(); const B = generateIdentity(); const C = generateIdentity();
  const info = (id: DeviceIdentity, name: string) => ({ name, platform: 'linux', signKey: id.signKey, agreeKey: id.agreeKey });
  const read = (entries: SignedEntry[]): RosterVerifier => { const v = new RosterVerifier(); for (const e of entries) v.add(parseEntry(encodeEntry(e))); return v; };
  const names = (v: RosterVerifier): string[] => v.active().map((d) => d.name).sort();
  const g = makeGenesisEntry(A, 'Desk', 'linux', 1);
  const b = makeAddEntry(A, info(B, 'Laptop'), [g.id], 2);

  it('unknown fields are ignored; an `add` with an unknown `must` still adds, flagged until the update', () => {
    const c = signEntry(A, { kind: 'add', seen: [b.id], at: 3, body: { ...info(C, 'Tablet'), signKey: C.signKey, onlyReads: true }, must: ['only-reads'], extra: { region: 'x' } });
    const later = signEntry(B, { kind: 'a-kind-from-the-future', body: {}, seen: [c.id], at: 4 });
    const old = read([g, b, c, later]);
    expect(names(old)).toEqual(['Desk', 'Laptop', 'Tablet']);
    expect([...old.unusable()]).toEqual([C.deviceId.toString('hex')]);
    expect(old.size).toBe(4);
    UNDERSTANDS.add('only-reads');
    expect(read([g, b, c, later]).unusable().size).toBe(0);
  });

  it('a device shows as newer only by what it signed itself: a message version, or a super-host statement this build cannot read', () => {
    const hex = B.deviceId.toString('hex');
    const hello = (frames: number) => makeHelloEntry(B, [b.id], 3, frames);
    expect([...read([g, b, hello(FRAME_VERSION)]).newer()]).toEqual([]);
    expect([...read([g, b, hello(FRAME_VERSION + 1)]).newer()]).toEqual([hex]);
    const role = signEntry(B, { kind: 'super-host', body: { to: B.deviceId }, seen: [b.id], at: 3, must: ['later'] });
    expect([...read([g, b, role]).newer()]).toEqual([hex]);
    expect([...read([g, b, role, makeSuperHostEntry(B, B.deviceId, [role.id], 4)]).newer()]).toEqual([]);
    UNDERSTANDS.add('later');
    expect([...read([g, b, role]).newer()]).toEqual([]);
  });

  it('a rename with an unknown `must` changes nothing until the update', () => {
    const r = signEntry(B, { kind: 'rename', body: { name: 'Other' }, seen: [b.id], at: 3, must: ['later'] });
    expect(names(read([g, b, r]))).toEqual(['Desk', 'Laptop']);
    UNDERSTANDS.add('later');
    expect(names(read([g, b, r]))).toEqual(['Desk', 'Other']);
  });

  it('joining two groups keeps an unusable device unusable', () => {
    const mine = makeGenesisEntry(B, 'Laptop', 'linux', 1);
    const c = makeAddEntry(B, info(C, 'Tablet'), [mine.id], 2, ['later-limit']);
    const carried = carryOver({ me: B, old: [mine, c], into: [g, b], now: 3 });
    expect([...read(carried.roster).unusable()]).toEqual([C.deviceId.toString('hex')]);
  });

  it('too much that is unknown is refused', () => {
    const big = 'x'.repeat(MAX_UNKNOWN_BYTES + 1);
    expect(() => parseEntry(encodeEntry(signEntry(A, { kind: 'hello', body: {}, seen: [b.id], at: 3, extra: { big } })))).toThrow();
    expect(() => read([g, b, signEntry(B, { kind: 'rename', body: { name: 'N', big }, seen: [b.id], at: 3 })])).toThrow();
    expect(() => parseEntry(encodeEntry(signEntry(A, { kind: 'hello', body: {}, seen: [b.id], at: 3, must: Array.from({ length: 9 }, (_, i) => `n${i}`) })))).toThrow();
  });

  it('unknown data hidden inside a known field, or in a setting this build does not read, is counted too', () => {
    const big = 'x'.repeat(MAX_UNKNOWN_BYTES + 1);
    const entry = (kind: string, body: Record<string, unknown>) => toStoreEntry(signEntry(A, { kind, body: body as never, seen: [b.id], at: 3, chat: chatOf(1) })).body;
    const head = { segment: 0, lines: 1, hash: Buffer.alloc(32, 1) };
    expect(() => readStored(entry('claim', { host: A.deviceId, ranHere: null, head: { ...head, big } }))).toThrow('unknown fields');
    expect(() => readStored(entry('setting', { field: 'aLaterSetting', value: big }))).toThrow('unknown fields');
    expect(() => readStored(entry('setting', { field: 'effort', value: big }))).toThrow('unknown fields');
    expect(() => readStored(entry('claim', { host: A.deviceId, ranHere: null, head: { ...head, small: 1 } }))).not.toThrow();
  });

  it('a key statement with fields this build does not know is read, and its signature covers them', () => {
    const setId = setIdFor(A.signKey);
    const next = signStatement(A, { set: setId, removed: [], members: [A.deviceId], secret: Buffer.alloc(32, 7), extra: { region: 'x' } });
    const got = parseStatement(encodeStatement(next));
    expect(got).toMatchObject({ extra: { region: 'x' } });
    expect(verifyStatement(got, A.signKey, setId, A.signKey)).toBe(true);
    expect(verifyStatement({ ...got, extra: { region: 'y' } }, A.signKey, setId, A.signKey)).toBe(false);
  });
});
