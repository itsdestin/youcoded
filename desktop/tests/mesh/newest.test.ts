// Values where only the newest counts (mesh/newest.ts): through lost, repeated and reordered messages every device ends with the newest value of every writer, and
// nothing older comes back from a device that was away or from a restored copy of a device's folder.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { NewestValues } from '../../src/main/mesh/newest';
import { generateIdentity, type DeviceIdentity } from '../../src/main/mesh/crypto/identity';
import { encodeEntry, signEntry } from '../../src/main/mesh/crypto/roster';
import type { LinkFrame } from '../../src/main/mesh/link';
import type { ControlLog } from '../../src/main/mesh/control/control-log';
import { serviceWorld } from './service-world';

const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'mesh-newest-'));
function rng(seed: number) { let s = seed * 2654435761 % 2147483647 || 1; return (n: number): number => { s = s * 48271 % 2147483647; return s % n; }; }

interface Dev { id: DeviceIdentity; dir: string; v: NewestValues; skew: number; off: boolean }
function world(n: number, r: (n: number) => number) {
  const devs: Dev[] = []; let queue: Array<{ to: number; from: number; kind: string; body: unknown }> = [];
  let now = 1_000_000; let loss = 0;
  const removed = new Set<string>();
  const removedTimes = new Map<string, number>();
  const signKeyFor = (d: Buffer): Buffer | null => devs.find((x) => x.id.deviceId.equals(d))?.id.signKey ?? null;
  const post = (from: number, kind: string, body: unknown, to?: Buffer): void => { devs.forEach((d, i) => { if (i !== from && (!to || d.id.deviceId.equals(to))) queue.push({ to: i, from, kind, body }); }); };
  async function make(i: number): Promise<void> {
    const d = devs[i];
    d.v = new NewestValues({ dir: d.dir, identity: d.id, group: 'g', signKeyFor, now: () => now + d.skew, removedAt: (w) => removedTimes.get(w.toString('hex')), onChange: () => undefined, setTimeout: () => ({ cancel: () => undefined }),
      link: { sendLive: (a) => { post(i, a.kind, a.body, a.to); return true; }, sendDurable: async (a) => post(i, a.kind, a.body, a.to) } });
    await d.v.start();
  }
  const deliver = async (): Promise<void> => {
    while (queue.length) {
      const m = queue.splice(r(queue.length), 1)[0]; const d = devs[m.to];
      if (d.off || removed.has(devs[m.from].id.deviceId.toString('hex')) || r(100) < loss) continue;
      if (r(10) === 0) queue.push(m);   // delivered twice
      const before = ['automation:a', 'automation:b'].flatMap((k) => d.v.all(k).map((x) => ({ k, x })));
      await d.v.onFrame({ group: 'g', header: { kind: m.kind, from: devs[m.from].id.deviceId }, body: m.body } as unknown as LinkFrame);
      // a message never takes anything back (seen in its time, except one from a clock that was wrong)
      for (const { k, x } of before) if (x.at <= now + 86_400_000) expect(d.v.all(k).find((y) => y.name === x.name && y.writer === x.writer)?.at ?? Infinity).toBeGreaterThanOrEqual(x.at);
    }
  };
  /** No loss any more: rounds of "this is what I hold" until nothing is sent but the lists. */
  const settle = async (): Promise<void> => { loss = 0; for (let k = 0; k < 3; k++) { for (const d of devs) if (!d.off) d.v.announce(); await deliver(); } };
  return {
    devs, removed, removedTimes, deliver, now: () => now, inject: (to: number, raw: Buffer) => devs[to].v.onFrame({ group: 'g', header: { kind: 'new.put', from: devs[0].id.deviceId }, body: { entries: [raw] } } as unknown as LinkFrame), settle, tick: (ms = 10) => { now += ms; }, lose: (p: number) => { loss = p; }, restart: make,
    async add(): Promise<void> { devs.push({ id: generateIdentity(), dir: tmp(), v: undefined as never, skew: 0, off: false }); await make(devs.length - 1); },
  };
}
const KEYS = ['automation:a', 'automation:b']; const NAMES = ['runs', 'used', 'result:0'];
const view = (d: Dev): string => JSON.stringify(KEYS.flatMap((k) => d.v.all(k).map((x) => `${k} ${x.name} ${x.writer.slice(0, 6)} ${x.value}`)).sort());

describe('newest-only values', () => {
  it('random order, loss, repeats, devices off, restarts, a device added later and restored folders: everyone ends with each writer\'s latest', async () => {
    for (let seed = 1; seed <= 60; seed++) {
      const r = rng(seed); const w = world(3, r);
      for (let i = 0; i < 3; i++) await w.add();
      const latest = new Map<string, string>(); const backups: Array<{ i: number; dir: string }> = [];
      w.lose(r(60));
      for (let step = 0; step < 80; step++) {
        const i = r(w.devs.length); const d = w.devs[i]; const k = r(20); w.tick();
        if (k < 9) { const key = KEYS[r(2)]; const name = NAMES[r(3)]; const value = r(8) === 0 ? '' : `v${step}`; await d.v.put(key, name, value); latest.set(`${key} ${name} ${d.id.deviceId.toString('hex').slice(0, 6)}`, value); }
        else if (k < 12) await w.deliver();
        else if (k === 12) d.off = !d.off;
        else if (k === 13) await w.restart(i);
        else if (k === 14) { if (!d.off) d.v.announce(); }
        else if (k === 15) { const dir = tmp(); fs.cpSync(d.dir, dir, { recursive: true }); backups.push({ i, dir }); }
        // a restored copy of an earlier folder, with every write since already heard by someone (what only the lost folder held is lost with it)
        else if (k === 16 && backups.length) { for (const x of w.devs) x.off = false; await w.settle(); const b = backups[r(backups.length)]; const x = w.devs[b.i]; fs.rmSync(x.dir, { recursive: true, force: true }); fs.cpSync(b.dir, x.dir, { recursive: true }); await w.restart(b.i); w.lose(r(60)); }
        else if (k === 17 && w.devs.length < 5) await w.add();
        else await w.deliver();
      }
      for (const d of w.devs) d.off = false;
      await w.settle();
      const want = JSON.stringify([...latest].filter(([, v]) => v !== '').map(([s, v]) => `${s} ${v}`).sort());
      expect({ seed, held: w.devs.map(view) }).toEqual({ seed, held: w.devs.map(() => want) });
      for (const d of w.devs) expect(fs.readdirSync(d.dir).length).toBeLessThanOrEqual(latest.size);
    }
  }, 360_000);   // a fixed amount of disk work with no waiting in it: 24 s on Linux, 69 s on Mac, 88 s and once over 120 s on the Windows test machines

  it('a writer whose clock was far ahead and is put right, or whose folder is put back and who writes at once, still has its latest value everywhere', async () => {
    const w = world(2, rng(7)); await w.add(); await w.add();
    const [A, B] = w.devs; const key = KEYS[0];
    A.skew = 86_400_000_000; await A.v.put(key, 'runs', 'ahead'); await w.settle();
    A.skew = 0; w.tick(); await A.v.put(key, 'runs', 'after'); await w.settle();
    expect(B.v.all(key)[0].value).toBe('after');
    // the folder is emptied; a value is written before anything is heard, then the higher time comes back
    A.skew = 0; fs.rmSync(A.dir, { recursive: true, force: true }); await w.restart(0); w.tick(); await A.v.put(key, 'runs', 'fresh'); await w.settle();
    expect([A.v.all(key)[0].value, B.v.all(key)[0].value]).toEqual(['fresh', 'fresh']);
  });

  it('a clock a year ahead and then put right leaves no trace: the writer\'s times are sensible again everywhere, also on a device that was off meanwhile', async () => {
    const w = world(3, rng(11)); for (let i = 0; i < 3; i++) await w.add();
    const [A, B, C] = w.devs; const key = KEYS[0]; const year = 365 * 86_400_000;
    A.skew = year; await A.v.put(key, 'runs', 'ahead'); await w.settle();
    expect([B, C].map((d) => d.v.all(key)[0].value)).toEqual(['ahead', 'ahead']);
    C.off = true; A.skew = 0; w.tick(); await A.v.put(key, 'runs', 'new'); await w.settle();
    C.off = false; await w.settle();
    for (const d of [A, B, C]) { const x = d.v.all(key)[0]; expect(x.value).toBe('new'); expect(x.at).toBeLessThan(year); }
    // while a clock IS wrong, what it writes still travels
    A.skew = year; w.tick(); await A.v.put(key, 'runs', 'ahead again'); await w.settle();
    expect([B, C].map((d) => d.v.all(key)[0].value)).toEqual(['ahead again', 'ahead again']);
  });

  it('a removed device can change nothing afterwards, what it wrote before stays, and a damaged file is fetched again', async () => {
    const w = world(3, rng(3)); for (let i = 0; i < 3; i++) await w.add();
    const [A, B, C] = w.devs; const key = KEYS[0];
    await C.v.put(key, 'used', 'before'); await w.settle();
    w.removed.add(C.id.deviceId.toString('hex')); w.tick(); await C.v.put(key, 'used', 'after'); await w.settle();
    expect([A, B].map((d) => d.v.all(key)[0].value)).toEqual(['before', 'before']);
    for (const f of fs.readdirSync(B.dir)) fs.writeFileSync(path.join(B.dir, f), 'torn');
    await w.restart(1); expect(B.v.all(key)).toEqual([]);
    await w.settle(); expect(B.v.all(key)[0].value).toBe('before');
  });
});

describe('newest-only values between real services', () => {
  let W: ReturnType<typeof serviceWorld>;
  afterEach(async () => { await W?.stopAll(); });
  it('a device that was off and a device added later get the latest, never an earlier one; many rewrites leave one file per value', async () => {
    W = serviceWorld(['A', 'B', 'C']);
    const A = await W.boot('A'); await W.boot('B');
    await A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => A.svc.status().rosterCount >= 3 && W.devs.B.svc.status().rosterCount >= 3, 'both know both', 60_000);
    const key = 'rec:automation:x';
    const told: string[] = []; W.devs.B.svc.chatOwner.onRecordChange((k) => told.push(k));
    await W.during(A.svc.putNewest(key, 'runs', 'first'), 'the first value is stored');
    await W.until(() => W.devs.B.svc.allNewest(key)[0]?.value === 'first', 'B has it', 30_000);
    expect(told).toContain(key);
    await W.stop('B');
    for (let i = 0; i < 40; i++) await W.during(A.svc.putNewest(key, 'runs', `run ${i}`), `run ${i}`);
    await W.boot('B');
    await W.until(() => W.devs.B.svc.allNewest(key)[0]?.value === 'run 39', 'B catches up', 120_000, 500);
    const C = await W.boot('C'); await W.pair('A', 'C');
    await W.until(() => C.svc.allNewest(key)[0]?.value === 'run 39', 'the new device gets it', 120_000, 500);
    for (const d of Object.values(W.devs)) expect(fs.readdirSync(path.join(d.svc.dir, 'newest'))).toHaveLength(1);
  }, 180_000);

  it('what changes at every reply is not added to the log: summaries, unread and read-up-to read the same on every device, and a device added later gets them', async () => {
    W = serviceWorld(['A', 'B', 'C']);
    const A = await W.boot('A'); const B = await W.boot('B');
    await A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
    const chat = 'claude-code:1c9a3e52-6c1e-4f0a-9d57-3a1c2e4b7f11';
    const ctl = (A.svc.chatOwner as unknown as { ctl: ControlLog }).ctl;
    await ctl.claim(chat, { head: { segment: 0, lines: 0, hash: '0'.repeat(64) }, ranHere: true });
    for (let i = 1; i <= 30; i++) {
      await ctl.summary(chat, { title: `Garden ${i}`, lastLineAt: i, lines: i, replyEndLines: i });
      await W.during(A.svc.setSetting(chat, 'unread', JSON.stringify({ kind: 'reply', at: i })), 'unread');
    }
    await W.during(B.svc.setSetting(chat, 'readTo', '20'), 'B reads');
    await W.during(A.svc.setSetting(chat, 'readTo', '30'), 'A reads further');
    const C = await W.boot('C'); await W.pair('A', 'C');
    const see = async (d: typeof A) => { const l = (d.svc.chatOwner as unknown as { ctl: ControlLog | null }).ctl; const r = l && (await l.row(chat)); return r ? { title: r.title, lines: r.summary?.lines, readTo: r.settings.readTo, unread: r.settings.unread } : null; };
    const want = { title: 'Garden 30', lines: 30, readTo: '30', unread: JSON.stringify({ kind: 'reply', at: 30 }) };
    for (const d of [A, B, C]) {
      await W.until(async () => JSON.stringify(await see(d)) === JSON.stringify(want), `${d.name} reads the latest`, 120_000, 500);
      expect((await (d.svc.chatOwner as unknown as { ctl: ControlLog }).ctl.entries(chat)).map((e) => e.body?.kind)).toEqual(['claim']);
    }
    // a value from a clock that is wrong still shows where it is the only one, and loses to any sensible one
    const said = (title: string, at: number) => ({ name: 'summary', writer: 'w', value: JSON.stringify({ title, projectId: null, projectName: null, lastLineAt: 1, lines: 1, replyEndLines: 1, model: null }), at });
    const held = vi.spyOn(A.svc.chatOwner.newest!, 'all').mockReturnValue([said('Ahead', 9e15)]);
    expect((await ctl.row(chat)).title).toBe('Ahead');
    held.mockReturnValue([said('Ahead', 9e15), said('Sensible', 1)]);
    expect((await ctl.row(chat)).title).toBe('Sensible');
    held.mockRestore();
  }, 180_000);

  it('keeps only the exact shape it writes, and no more bytes from one writer than its share', async () => {
    const w = world(2, rng(3)); await w.add(); await w.add();
    const [A, B] = w.devs;
    const sign = (over: Record<string, unknown>, name = 'runs') => encodeEntry(signEntry(A.id, { kind: 'newest', chat: KEYS[0], body: { name, value: 'x', n: 5 }, at: w.now(), ...over }));
    for (const over of [{ body: { name: 'runs', value: 'x', n: 5, more: 'y' } }, { seen: [Buffer.alloc(32)] }, { must: ['later'] }, { extra: { pad: 'y' } }]) await w.inject(1, sign(over));
    expect(B.v.all(KEYS[0])).toEqual([]);
    await w.inject(1, sign({}));
    expect(B.v.all(KEYS[0]).map((x) => x.value)).toEqual(['x']);
    const big = 'v'.repeat(16_000);
    for (let i = 0; i < 1_100; i++) await w.inject(1, encodeEntry(signEntry(A.id, { kind: 'newest', chat: KEYS[1], body: { name: `n${i}`, value: big, n: 5 }, at: w.now() })));
    const bytes = fs.readdirSync(B.dir).reduce((n, f) => n + fs.statSync(path.join(B.dir, f)).size, 0);
    expect(bytes).toBeLessThanOrEqual(16 * 1024 * 1024);
    expect(bytes).toBeGreaterThan(15 * 1024 * 1024);
  }, 120_000);

  it('a removed device\'s values from before its removal stay; later ones are neither shown, taken nor kept', async () => {
    const w = world(2, rng(5)); await w.add(); await w.add(); await w.add();
    const [A, B, C] = w.devs; const gone = A.id.deviceId.toString('hex');
    await A.v.put(KEYS[0], 'runs', 'before'); await w.settle();
    C.off = true;
    const removedAt = w.now();
    w.tick(3_600_000); await A.v.put(KEYS[0], 'used', 'after'); await w.settle();
    w.removedTimes.set(gone, removedAt); w.removed.add(gone);
    expect(B.v.all(KEYS[0]).map((x) => x.value)).toEqual(['before']);
    C.off = false; await w.settle();
    expect(C.v.all(KEYS[0]).map((x) => x.value)).toEqual(['before']);
    await w.restart(1);
    expect(fs.readdirSync(B.dir)).toHaveLength(1);
  });
});
