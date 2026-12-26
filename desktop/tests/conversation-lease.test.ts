// A device's claim on a conversation ("lease"): taking it, keeping it alive, giving it up, losing it to
// another device, and answering "who has it?" when the hub is unreachable. Real lease client with a
// scripted hub, fake timers and a REAL temp folder for the lease-file fallback.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
// WHY default import: a namespace import is frozen, so vi.spyOn cannot redefine fs.promises methods the way the hung-write checks need.
import fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createLeaseClient, type LeaseClient } from '../src/main/conversations/lease-client';
import type { LeaseResult } from '../src/main/sync-hub-socket';

const ME = 'dev-A';
const RENEW_MS = 30_000;
const NONCE = '3db07e20-1244-4a1b-85bf-bde2db925e41';
const holderB = () => ({ deviceId: 'dev-B', device: 'phone-B', expiresAt: Date.now() + 300_000 });
const ok = (op: string, sessionId = 's1', expiresAt = Date.now() + 300_000): LeaseResult => ({ ok: true, op, sessionId, holder: { deviceId: ME, device: 'laptop-A', expiresAt } });
const lost = (op: string): LeaseResult => ({ ok: false, op, sessionId: 's1', holder: holderB() });
const lapsed = (): LeaseResult => ({ ok: false, op: 'renew', sessionId: 's1', holder: null });

describe('conversation lease', () => {
  let tmp: string;
  let hub: ReturnType<typeof vi.fn>;
  let takeover: ReturnType<typeof vi.fn>;
  let client: LeaseClient;
  const file = (sid = 's1') => path.join(tmp, 'Leases', `${sid}.json`);

  beforeEach(() => {
    vi.useFakeTimers();
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'lease-test-'));
    const root = tmp; // WHY a copy: a leftover queued write must not land in the NEXT test's folder
    hub = vi.fn();
    takeover = vi.fn();
    client = createLeaseClient({ deviceId: ME, deviceName: 'laptop-A', leaseDir: () => path.join(root, 'Leases'), hubRequest: hub as any, onTakeoverRequest: takeover as any });
  });
  afterEach(() => {
    client.destroy();
    vi.useRealTimers();
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch { /* best effort */ }
  });

  const hold = async () => { hub.mockResolvedValue(ok('acquire')); await client.acquire('s1'); };
  const plant = (contents: object | string) => {
    fs.mkdirSync(path.join(tmp, 'Leases'), { recursive: true });
    fs.writeFileSync(file(), typeof contents === 'string' ? contents : JSON.stringify(contents));
  };
  const noMoreRenews = async () => {
    hub.mockClear();
    await vi.advanceTimersByTimeAsync(RENEW_MS * 2);
    expect(hub).not.toHaveBeenCalledWith('renew', 's1', ME);
  };
  /** One renew period later a renew was sent, and the lease is still held (the heartbeat survived). */
  const renewsAndHolds = async () => {
    hub.mockClear();
    hub.mockResolvedValue(ok('renew'));
    await vi.advanceTimersByTimeAsync(RENEW_MS);
    expect(hub).toHaveBeenCalledWith('renew', 's1', ME);
    expect(client.isHeld('s1')).toBe(true);
  };
  /** Wait for the fire-and-forget file delete after a lost lease (awaiting its own promise, not polling). */
  const afterTeardown = async (rm: ReturnType<typeof vi.spyOn>) => {
    await vi.waitFor(() => { expect(client.isHeld('s1')).toBe(false); expect(rm).toHaveBeenCalledWith(file(), { force: true }); });
    await Promise.all(rm.mock.results.map((r: any) => r.value));
    expect(fs.existsSync(file())).toBe(false);
    rm.mockRestore();
  };

  it('taking a lease holds it, writes the lease file and renews every 30 s; letting go stops all of that and tells the hub', async () => {
    const expiresAt = Date.now() + 300_000;
    hub.mockResolvedValue(ok('acquire', 's1', expiresAt));
    await client.acquire('s1');
    expect(client.isHeld('s1')).toBe(true);
    expect(JSON.parse(fs.readFileSync(file(), 'utf8'))).toEqual({ deviceId: ME, device: 'laptop-A', expiresAt });
    await renewsAndHolds();

    hub.mockClear();
    hub.mockResolvedValue(ok('release'));
    await client.release('s1');
    expect(client.isHeld('s1')).toBe(false);
    expect(fs.existsSync(file())).toBe(false);
    expect(hub).toHaveBeenCalledWith('release', 's1', ME);
    await noMoreRenews();
  });

  it('another device holding it means we hold nothing; a hub that is down means we hold it locally without claiming the hub agreed', async () => {
    hub.mockResolvedValue(lost('acquire'));
    expect((await client.acquire('s1'))?.ok).toBe(false);
    expect(client.isHeld('s1')).toBe(false);
    expect(fs.existsSync(file())).toBe(false);
    await noMoreRenews();

    hub.mockResolvedValue(null);
    expect(await client.acquire('s2')).toBeNull(); // null stays distinguishable from a confirmed grant
    expect(client.isHeld('s2')).toBe(true);
    expect(JSON.parse(fs.readFileSync(file('s2'), 'utf8'))).toMatchObject({ deviceId: ME, expiresAt: expect.any(Number) });
  });

  it('closing a conversation while its claim is still being negotiated wins: nothing is held, no file, no heartbeat', async () => {
    // WHY: open and close within a second; the release lands while acquire awaits the hub and must not be undone by the reply.
    let answer!: (r: LeaseResult) => void;
    hub.mockImplementation((op: string, sid: string) => op === 'acquire' ? new Promise<LeaseResult>((r) => { answer = r; }) : Promise.resolve(ok(op, sid, 0)));
    const acquiring = client.acquire('s1');
    await Promise.resolve();
    const releasing = client.release('s1');
    answer(ok('acquire'));
    expect((await acquiring)?.ok).toBe(false);
    await releasing;
    expect(client.isHeld('s1')).toBe(false);
    expect(fs.existsSync(file())).toBe(false);
    expect(hub.mock.calls.filter(([op]) => op === 'release')).toHaveLength(2); // the hub may have granted after the first
    await noMoreRenews();

    // Same-tick acquire + release leaves no file either (write and delete stay in order).
    hub.mockResolvedValue(ok('acquire'));
    await Promise.all([client.acquire('s3'), client.release('s3')]);
    expect(fs.existsSync(file('s3'))).toBe(false);
  });

  it('a takeover request is passed on only for a conversation we hold or are still opening, and only when its transfer id was meant for us', async () => {
    let answer!: (r: LeaseResult) => void;
    hub.mockImplementation((op: string, sid: string) => op === 'acquire' && sid === 'opening' ? new Promise<LeaseResult>((r) => { answer = r; }) : Promise.resolve(ok(op, sid)));
    let released: Promise<void> | undefined;
    takeover.mockImplementation((sid: string) => { if (sid === 'opening') released = client.release('opening'); });
    const acquiring = client.acquire('opening');
    const from = { deviceId: 'peer', device: 'laptop' };
    client.handleTakeoverRequest('opening', from); // the hub may already count us the holder
    expect(takeover).toHaveBeenCalledWith('opening', from);
    answer(ok('acquire', 'opening'));
    expect((await acquiring)?.ok).toBe(false); // admission cancelled the late grant
    await released;
    expect(client.isHeld('opening')).toBe(false);

    takeover.mockClear();
    await hold();
    client.handleTakeoverRequest('s1', undefined); // a "taken" event has no sender: held-ness alone says we are the victim
    expect(takeover).toHaveBeenCalledWith('s1', undefined);
    client.handleTakeoverRequest('s-unheld', from);
    expect(takeover).toHaveBeenCalledTimes(1);

    takeover.mockClear();
    await client.takeover('s2', NONCE);
    expect(hub).toHaveBeenCalledWith('takeover', 's2', ME, NONCE);
    client.handleTakeoverRequest('s1', from, NONCE, 'not-this-install');
    expect(takeover).not.toHaveBeenCalled();
    client.handleTakeoverRequest('s1', from, NONCE, ME);
    expect(takeover).toHaveBeenCalledWith('s1', from, NONCE);
  });

  it('a renew that shows another device took it tears down with that device named; one that shows it merely lapsed re-claims in place', async () => {
    await hold();
    const rm = vi.spyOn(fs.promises, 'rm');
    hub.mockClear();
    hub.mockResolvedValue(lost('renew'));
    await vi.advanceTimersByTimeAsync(RENEW_MS);
    await afterTeardown(rm);
    expect(takeover).toHaveBeenCalledWith('s1', { deviceId: 'dev-B', device: 'phone-B' });
    await noMoreRenews();

    // Lapsed (slept past the TTL, nobody took it): no "taken over" notice, the heartbeat carries on.
    takeover.mockClear();
    await hold();
    hub.mockImplementation(async (op: string) => op === 'renew' ? lapsed() : ok('acquire'));
    await vi.advanceTimersByTimeAsync(RENEW_MS);
    expect(hub).toHaveBeenCalledWith('acquire', 's1', ME);
    expect(client.isHeld('s1')).toBe(true);
    expect(takeover).not.toHaveBeenCalled();
    expect(fs.existsSync(file())).toBe(true);
    await renewsAndHolds();

    // ...unless someone else won the race to re-claim it: genuine loss, attributed.
    const rm2 = vi.spyOn(fs.promises, 'rm');
    hub.mockImplementation(async (op: string) => op === 'renew' ? lapsed() : lost('acquire'));
    await vi.advanceTimersByTimeAsync(RENEW_MS);
    await afterTeardown(rm2);
    expect(takeover).toHaveBeenCalledWith('s1', { deviceId: 'dev-B', device: 'phone-B' });
  });

  it('a hub that drops out during renewal never costs the lease', async () => {
    await hold();
    hub.mockClear();
    hub.mockResolvedValue(null); // a blip
    await vi.advanceTimersByTimeAsync(RENEW_MS);
    expect(hub).toHaveBeenCalledWith('renew', 's1', ME);
    expect(client.isHeld('s1')).toBe(true);
    expect(JSON.parse(fs.readFileSync(file(), 'utf8')).expiresAt).toBeGreaterThan(Date.now()); // fallback file kept fresh
    await renewsAndHolds(); // and the timer kept running

    hub.mockImplementation(async (op: string) => op === 'renew' ? lapsed() : null); // lapsed, then down during the re-claim
    await vi.advanceTimersByTimeAsync(RENEW_MS);
    expect(client.isHeld('s1')).toBe(true);
    expect(takeover).not.toHaveBeenCalled();
    expect(fs.existsSync(file())).toBe(true);
  });

  it('who holds it: the hub decides (by install id, never the label); with the hub down the lease file answers, if still fresh', async () => {
    const hubSays = async (holder: object | null) => { hub.mockResolvedValue({ ok: true, op: 'get', sessionId: 's1', holder }); return client.query('s1'); };
    const soon = Date.now() + 100_000;
    expect(await hubSays({ deviceId: 'dev-B', device: 'phone-B', expiresAt: soon })).toEqual({ held: true, device: 'phone-B', deviceId: 'dev-B', self: false, expiresAt: soon, source: 'hub' });
    // Same label as someone else, but OUR install id: it is us.
    expect(await hubSays({ deviceId: ME, device: 'some-other-label', expiresAt: soon })).toMatchObject({ self: true, source: 'hub' });
    expect(await hubSays(null)).toEqual({ held: false, self: false, source: 'hub' });

    hub.mockResolvedValue(null);
    expect(await client.query('s1')).toEqual({ held: false, self: false, source: 'none' }); // no file
    const cases: Array<[object | string, object]> = [
      [{ deviceId: 'dev-B', device: 'phone-B', expiresAt: soon }, { held: true, deviceId: 'dev-B', self: false, source: 'file' }],
      [{ deviceId: ME, device: 'laptop-A', expiresAt: soon }, { held: true, self: true, source: 'file' }],
      [{ deviceId: 'dev-B', device: 'phone-B', expiresAt: Date.now() - 1000 }, { held: false, self: false, source: 'none' }],
      ['{ not json', { held: false, self: false, source: 'none' }],
    ];
    for (const [contents, expected] of cases) { plant(contents); expect(await client.query('s1')).toMatchObject(expected); }
  });

  it('destroying the client stops every heartbeat and drops any file write still queued', async () => {
    await hold();
    hub.mockResolvedValue(ok('acquire', 's2'));
    await client.acquire('s2');
    client.destroy();
    expect(client.isHeld('s1') || client.isHeld('s2')).toBe(false);
    hub.mockClear();
    await vi.advanceTimersByTimeAsync(RENEW_MS * 2);
    expect(hub).not.toHaveBeenCalled();

    // WHY: a renew write queued behind a slow one once outlived its test. Write 1 held mid-flight, write 2 queued, destroy() lands first.
    const other = createLeaseClient({ deviceId: ME, deviceName: 'laptop-A', leaseDir: () => path.join(tmp, 'Leases'), hubRequest: (async () => ok('acquire', 's9')) as any, onTakeoverRequest: () => {} });
    let open!: () => void;
    const gate = new Promise<void>((r) => { open = r; });
    const realWrite = fs.promises.writeFile;
    const writeSpy = vi.spyOn(fs.promises, 'writeFile').mockImplementation(async (...args: any[]) => { await gate; return (realWrite as any).apply(fs.promises, args); });
    const first = other.acquire('s9');
    const second = other.acquire('s9');
    await vi.waitFor(() => expect(writeSpy).toHaveBeenCalledTimes(1));
    other.destroy();
    open();
    await first; await second;
    expect(writeSpy).toHaveBeenCalledTimes(1);
    writeSpy.mockRestore();
  });

  it('a stalled disk write never freezes the app: timers still fire and only async file calls are used', async () => {
    vi.useRealTimers();
    hub.mockResolvedValue(ok('acquire'));
    const writeSpy = vi.spyOn(fs.promises, 'writeFile').mockReturnValue(new Promise<void>(() => {}) as any);
    const syncWrite = vi.spyOn(fs, 'writeFileSync');
    const syncMkdir = vi.spyOn(fs, 'mkdirSync');
    try {
      void client.acquire('s1');
      expect(await new Promise<boolean>((r) => setTimeout(() => r(true), 20))).toBe(true);
      expect(syncWrite).not.toHaveBeenCalled();
      expect(syncMkdir).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(writeSpy).toHaveBeenCalled());
    } finally { writeSpy.mockRestore(); syncWrite.mockRestore(); syncMkdir.mockRestore(); }
  });
});
