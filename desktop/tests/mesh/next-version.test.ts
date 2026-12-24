// People's devices run different versions for weeks. A pretend NEXT version writes things this build does not know, this build (the old one) takes them,
// and then it is "updated" (told to read them, restarted): nothing may be lost, and both devices must end up equal.
// WHY the next version is pretended with `READS` / `TAKEOVER_REASONS` (the lists of what a build reads): both devices run in one process.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ControlLog } from '../../src/main/mesh/control/control-log';
import { TAKEOVER_REASONS } from '../../src/main/mesh/control/entries';
import { READS, RosterVerifier, encodeEntry, makeAddEntry, makeGenesisEntry, parseEntry, signEntry, type SignedEntry } from '../../src/main/mesh/crypto/roster';
import { generateIdentity, type DeviceIdentity } from '../../src/main/mesh/crypto/identity';
import { encodeStatement, parseStatement, signStatement, verifyStatement } from '../../src/main/mesh/crypto/generation';
import { setIdFor } from '../../src/main/mesh/crypto/identity';
import { MeshDevicesUi } from '../../src/main/mesh/devices-ui';
import type { MeshService } from '../../src/main/mesh/service';
import { cc } from './support/store/fixtures';
import { serviceWorld, type SDev } from './service-world';
vi.setConfig({ testTimeout: 240_000 });

const reasons = TAKEOVER_REASONS as unknown as string[];
const addKeys = [...READS.addKeys];
let W: ReturnType<typeof serviceWorld>;
afterEach(async () => {
  await W?.stopAll(); vi.restoreAllMocks();
  READS.entryVersion = 1; READS.addKeys.splice(0, Infinity, ...addKeys);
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
  const fromA = async (n: number, f: { kind: string; body: Record<string, unknown>; v?: number; extra?: Record<string, never> | Record<string, string> }): Promise<SignedEntry> => {
    const a = booted.A.log; const seen = (await a.entries(chatOf(n))).map((e) => e.entry.id);
    const e = signEntry((booted.A.dev.svc as unknown as { id: DeviceIdentity }).id, { ...f, body: f.body as never, seen, at: Date.now(), chat: chatOf(n) });
    await a.accept(encodeEntry(e)); await booted.B.log.accept(encodeEntry(e));
    await (booted.B.dev.svc as unknown as { onControlChanged(c: string): Promise<void> }).onControlChanged(chatOf(n));
    return e;
  };
  /** A moves chat `n` to itself. */
  const takeover = async (n: number, more: { reason: string; v?: number; extra?: Record<string, string> }) => {
    const id = (booted.A.dev.svc as unknown as { id: DeviceIdentity }).id;
    const claim = (await booted.A.log.entries(chatOf(n))).find((e) => e.body?.kind === 'claim')!;
    const head = (claim.body as { head: { lines: number; hash: string } }).head;
    return fromA(n, { kind: 'takeover', body: { parent: [claim.entry.id], to: id.deviceId, segment: 0, atLines: head.lines, atHash: Buffer.from(head.hash, 'hex'), knowing: true, reason: more.reason, newerField: 'x' }, ...(more.v ? { v: more.v, extra: more.extra } : {}) });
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
    ['a new value in a known entry', { reason: 'from-the-future' }, () => { reasons.push('from-the-future'); }],
    ['a higher envelope version', { reason: 'chip', v: 2, extra: { alsoSigned: 'yes' } }, () => { READS.entryVersion = 2; }],
  ] as const) {
    it(`${name}: only that chat says to update and is not acted on; after the update it takes effect by itself`, async () => {
      const t = await twoDevices(); let B = t.booted.B.dev;
      const e = await t.takeover(1, more);
      expect((await t.row(B.svc, 1))?.updateNeeded).toBe(true);
      expect(B.svc.sendHeld(chatOf(1))).toBe('update-needed');
      expect(await t.hostOn(B.svc, 1)).toBe(B.svc.status().deviceId);   // not acted on
      expect(await B.svc.moveChatTo(t.booted.A.dev.svc.status().deviceId, chatOf(1))).toMatchObject({ ok: false, reason: 'update-needed' });
      expect((await t.row(B.svc, 2))?.updateNeeded).toBeUndefined();    // only that chat
      expect(B.svc.sendHeld(chatOf(2))).toBeNull();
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

describe('a newer build\'s device list on a running device', () => {
  it('a device added in a way this build cannot act on is still listed, saying to update; nothing else changes', async () => {
    const t = await twoDevices(); const B = t.booted.B.dev; const C = generateIdentity();
    const before = (await new MeshDevicesUi(B.svc).state()).devices!.map((d) => d.name);
    const roster = B.svc.roster; const id = (t.booted.A.dev.svc as unknown as { id: DeviceIdentity }).id;
    await roster.append(signEntry(id, { kind: 'add', body: { name: 'Tablet', platform: 'linux', signKey: C.signKey, agreeKey: C.agreeKey, onlyReads: true }, seen: roster.heads(), at: Date.now() }));
    const after = (await new MeshDevicesUi(B.svc).state()).devices!;
    expect(after.map((d) => d.name)).toEqual([...before, 'Tablet']);
    expect(after.at(-1)).toMatchObject({ updateNeeded: true, online: false });
    expect((await t.row(B.svc, 1))?.updateNeeded).toBeUndefined();
  });
});

describe('a newer build\'s device list and key statements', () => {
  const A = generateIdentity(); const B = generateIdentity(); const C = generateIdentity();
  const info = (id: DeviceIdentity, name: string) => ({ name, platform: 'linux', signKey: id.signKey, agreeKey: id.agreeKey });
  const read = (entries: SignedEntry[]): RosterVerifier => { const v = new RosterVerifier(); for (const e of entries) v.add(parseEntry(encodeEntry(e))); return v; };
  const names = (v: RosterVerifier): string[] => v.active().map((d) => d.name).sort();

  for (const [name, more, update] of [
    ['a new field on a member', { body: { ...info(C, 'Tablet'), signKey: C.signKey, onlyReads: true } }, () => { READS.addKeys.push('onlyReads'); }],
    ['a higher envelope version', { body: info(C, 'Tablet'), v: 2, extra: { region: 'x' } }, () => { READS.entryVersion = 2; }],
  ] as const) {
    it(`${name}: nobody is removed, the entry is kept and named, and applies after the update`, () => {
      const g = makeGenesisEntry(A, 'Desk', 'linux', 1);
      const b = makeAddEntry(A, info(B, 'Laptop'), [g.id], 2);
      const c = signEntry(A, { kind: 'add', seen: [b.id], at: 3, ...more });
      const later = signEntry(B, { kind: 'a-kind-from-the-future', body: {}, seen: [c.id], at: 4 });
      const old = read([g, b, c, later]);
      expect(names(old)).toEqual(['Desk', 'Laptop']);
      expect(old.newer()).toMatchObject({ any: true, adds: [{ name: 'Tablet' }] });
      expect(old.size).toBe(4);
      READS.entryVersion = 1;
      update();
      const next = read([g, b, c, later]);
      expect(names(next)).toEqual(['Desk', 'Laptop', 'Tablet']);
      expect(next.newer().any).toBe(false);
    });
  }

  it('a key statement of a higher version is still read, so chats that sync keep syncing; version 1 stays closed', () => {
    const setId = setIdFor(A.signKey);
    const base = signStatement(A, { set: setId, removed: [], members: [A.deviceId], secret: Buffer.alloc(32, 7) });
    expect(verifyStatement(parseStatement(encodeStatement(base)), A.signKey, setId, A.signKey)).toBe(true);
    expect(() => parseStatement(encodeStatement({ ...base, extra: { x: 1 } }))).toThrow();
    // a next version signs its extra field too
    const next = signStatement(A, { set: setId, removed: [], members: [A.deviceId], secret: Buffer.alloc(32, 7), v: 2, extra: { region: 'x' } });
    const got = parseStatement(encodeStatement(next));
    expect(got).toMatchObject({ v: 2, extra: { region: 'x' } });
    expect(verifyStatement(got, A.signKey, setId, A.signKey)).toBe(true);
  });
});
