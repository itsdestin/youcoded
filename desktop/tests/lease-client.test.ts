// lease-client unit tests: hubRequest is scripted, renew timers are faked, the lease-file fallback uses a real temp dir.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
// Default import, not `import * as fs`: vi.spyOn cannot redefine a namespace's properties.
import fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createLeaseClient, type LeaseClient } from '../src/main/conversations/lease-client';
import type { LeaseResult } from '../src/main/sync-hub-socket';

const DEVICE_ID = 'dev-A';
const DEVICE_NAME = 'laptop-A';
const RENEW_MS = 30_000;

function okResult(op: string, sessionId: string, expiresAt: number): LeaseResult {
  return { ok: true, op, sessionId, holder: { deviceId: DEVICE_ID, device: DEVICE_NAME, expiresAt } };
}
function lostResult(op: string, sessionId: string): LeaseResult {
  // Force-acquired by another device: ok=false, holder is now someone else.
  return { ok: false, op, sessionId, holder: { deviceId: 'dev-B', device: 'phone-B', expiresAt: Date.now() + 300_000 } };
}

function leaseFilePath(root: string, sessionId: string): string {
  return path.join(root, 'Leases', `${sessionId}.json`);
}

describe('lease-client', () => {
  let tmpRoot: string;
  let hubRequest: ReturnType<typeof vi.fn>;
  let takeoverSpy: ReturnType<typeof vi.fn>;
  let client: LeaseClient;

  beforeEach(() => {
    vi.useFakeTimers();
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lease-test-'));
        // Per-client copy: queued file ops read leaseDir() late, so a leftover would otherwise hit the next test's folder.
    const clientRoot = tmpRoot;
    hubRequest = vi.fn();
    takeoverSpy = vi.fn();
    client = createLeaseClient({
      deviceId: DEVICE_ID,
      deviceName: DEVICE_NAME,
            // Lease files live outside the synced space: a 30 s heartbeat there makes every renew a git commit.
      leaseDir: () => path.join(clientRoot, 'Leases'),
      hubRequest: hubRequest as any,
      onTakeoverRequest: takeoverSpy as any,
    });
  });

  afterEach(() => {
    client.destroy();
    vi.useRealTimers();
    try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch { /* best-effort */ }
  });

  it('acquire starts a renew timer and writes the lease file', async () => {
    const expiresAt = Date.now() + 300_000;
    hubRequest.mockResolvedValue(okResult('acquire', 's1', expiresAt));

    await client.acquire('s1');

    expect(client.isHeld('s1')).toBe(true);
    // Lease file written on acquire.
    const file = leaseFilePath(tmpRoot, 's1');
    expect(fs.existsSync(file)).toBe(true);
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(parsed.deviceId).toBe(DEVICE_ID);
    expect(parsed.device).toBe(DEVICE_NAME);
    expect(parsed.expiresAt).toBe(expiresAt);

    // Renew timer fires at 30s.
    hubRequest.mockClear();
    hubRequest.mockResolvedValue(okResult('renew', 's1', Date.now() + 300_000));
    await vi.advanceTimersByTimeAsync(RENEW_MS);
    expect(hubRequest).toHaveBeenCalledWith('renew', 's1', DEVICE_ID);
  });

    // A release during an in-flight acquire wins: the session must not come back held with a live heartbeat.
  it('a release that lands while acquire is still waiting on the hub wins — nothing is held afterwards', async () => {
    let answerAcquire!: (r: LeaseResult) => void;
    hubRequest.mockImplementation((op: string, sid: string) => {
      if (op === 'acquire') return new Promise<LeaseResult>((resolve) => { answerAcquire = resolve; });
      return Promise.resolve(okResult(op, sid, 0));
    });
    const acquiring = client.acquire('s1');
    await Promise.resolve();                 // let acquire reach its hub await
    // The tab closes. release() clears the local hold SYNCHRONOUSLY and then
    // waits for its file delete, which queues behind acquire's reserved slot —
    // so it can only finish once the hub has answered, exactly as in the app.
    const releasing = client.release('s1');
    answerAcquire(okResult('acquire', 's1', Date.now() + 300_000));
    expect((await acquiring)?.ok).toBe(false);
    await releasing;

    expect(client.isHeld('s1')).toBe(false);
    expect(fs.existsSync(leaseFilePath(tmpRoot, 's1'))).toBe(false);
    // The hub may have granted the lease after it processed the release, so it
    // is told again — best-effort — that this device does not want it.
    expect(hubRequest.mock.calls.filter(([op]) => op === 'release')).toHaveLength(2);
    // And no heartbeat re-armed itself for a session that is gone.
    hubRequest.mockClear();
    await vi.advanceTimersByTimeAsync(RENEW_MS * 2);
    expect(hubRequest).not.toHaveBeenCalledWith('renew', 's1', DEVICE_ID);
  });

  it('forwards takeover during acquisition so admission can cancel a late grant', async () => {
    let answer!: (r: LeaseResult) => void;
    hubRequest.mockImplementation((op: string, sid: string) => op === 'acquire'
      ? new Promise<LeaseResult>((resolve) => { answer = resolve; })
      : Promise.resolve(okResult(op, sid, 0)));
    let released: Promise<void> | undefined;
    takeoverSpy.mockImplementation(() => { released = client.release('s1'); });
    const acquiring = client.acquire('s1');
    client.handleTakeoverRequest('s1', { deviceId: 'peer', device: 'laptop' });
    expect(takeoverSpy).toHaveBeenCalledWith('s1', { deviceId: 'peer', device: 'laptop' });
    answer(okResult('acquire', 's1', Date.now() + 300_000));
    expect((await acquiring)?.ok).toBe(false);
    await released;
    expect(client.isHeld('s1')).toBe(false);
    expect(fs.existsSync(leaseFilePath(tmpRoot, 's1'))).toBe(false);
  });

  it('release stops the timer, deletes the file, and calls the hub', async () => {
    hubRequest.mockResolvedValue(okResult('acquire', 's1', Date.now() + 300_000));
    await client.acquire('s1');
    expect(fs.existsSync(leaseFilePath(tmpRoot, 's1'))).toBe(true);

    hubRequest.mockClear();
    hubRequest.mockResolvedValue(okResult('release', 's1', 0));
    await client.release('s1');

    expect(client.isHeld('s1')).toBe(false);
    expect(fs.existsSync(leaseFilePath(tmpRoot, 's1'))).toBe(false);
    expect(hubRequest).toHaveBeenCalledWith('release', 's1', DEVICE_ID);

    // No further renew after release.
    hubRequest.mockClear();
    await vi.advanceTimersByTimeAsync(RENEW_MS * 2);
    expect(hubRequest).not.toHaveBeenCalledWith('renew', 's1', DEVICE_ID);
  });

  it('query prefers the hub result (holder is another device -> self:false)', async () => {
    hubRequest.mockResolvedValue({ ok: true, op: 'get', sessionId: 's1', holder: { deviceId: 'dev-B', device: 'phone-B', expiresAt: Date.now() + 100 } });
    const r = await client.query('s1');
    // deviceId carried through; self false because holder deviceId !== our DEVICE_ID.
    expect(r).toEqual({ held: true, device: 'phone-B', deviceId: 'dev-B', self: false, expiresAt: expect.any(Number), source: 'hub' });
  });

  it('query hub result with OUR deviceId reports self:true (label is irrelevant)', async () => {
    // Same-label collision guard: even if the holder label differs, self keys on
    // the per-install deviceId. Here deviceId === DEVICE_ID -> self:true.
    hubRequest.mockResolvedValue({ ok: true, op: 'get', sessionId: 's1', holder: { deviceId: DEVICE_ID, device: 'some-other-label', expiresAt: Date.now() + 100 } });
    const r = await client.query('s1');
    expect(r).toEqual({ held: true, device: 'some-other-label', deviceId: DEVICE_ID, self: true, expiresAt: expect.any(Number), source: 'hub' });
  });

  it('query hub free reports self:false', async () => {
    hubRequest.mockResolvedValue({ ok: true, op: 'get', sessionId: 's1', holder: null });
    const r = await client.query('s1');
    expect(r).toEqual({ held: false, self: false, source: 'hub' });
  });

  it('query falls back to an unexpired lease file when the hub returns null (self:false for another device)', async () => {
    hubRequest.mockResolvedValue(null);
    const dir = path.join(tmpRoot, 'Leases');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(leaseFilePath(tmpRoot, 's1'), JSON.stringify({ deviceId: 'dev-B', device: 'phone-B', expiresAt: Date.now() + 100_000 }));

    const r = await client.query('s1');
    expect(r).toEqual({ held: true, device: 'phone-B', deviceId: 'dev-B', self: false, expiresAt: expect.any(Number), source: 'file' });
  });

  it('query file fallback with OUR deviceId reports self:true', async () => {
    hubRequest.mockResolvedValue(null);
    const dir = path.join(tmpRoot, 'Leases');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(leaseFilePath(tmpRoot, 's1'), JSON.stringify({ deviceId: DEVICE_ID, device: DEVICE_NAME, expiresAt: Date.now() + 100_000 }));

    const r = await client.query('s1');
    expect(r).toEqual({ held: true, device: DEVICE_NAME, deviceId: DEVICE_ID, self: true, expiresAt: expect.any(Number), source: 'file' });
  });

  it('query treats an expired lease file as free', async () => {
    hubRequest.mockResolvedValue(null);
    const dir = path.join(tmpRoot, 'Leases');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(leaseFilePath(tmpRoot, 's1'), JSON.stringify({ deviceId: 'dev-B', device: 'phone-B', expiresAt: Date.now() - 1000 }));

    const r = await client.query('s1');
    expect(r).toEqual({ held: false, self: false, source: 'none' });
  });

  it('query with hub null and no file reports free', async () => {
    hubRequest.mockResolvedValue(null);
    const r = await client.query('s1');
    expect(r).toEqual({ held: false, self: false, source: 'none' });
  });

  it('preserves a caller nonce and ignores a nonce for a different holder', async () => {
    const nonce = '3db07e20-1244-4a1b-85bf-bde2db925e41';
    hubRequest.mockResolvedValue(okResult('acquire', 's1', Date.now() + 300_000));
    await client.acquire('s1');
    await client.takeover('s2', nonce);
    expect(hubRequest).toHaveBeenCalledWith('takeover', 's2', DEVICE_ID, nonce);
    const from = { deviceId: 'dev-B', device: 'same-machine' };
    client.handleTakeoverRequest('s1', from, nonce, 'not-this-install');
    expect(takeoverSpy).not.toHaveBeenCalled();
    client.handleTakeoverRequest('s1', from, nonce, DEVICE_ID);
    expect(takeoverSpy).toHaveBeenCalledWith('s1', from, nonce);
  });

  it('handleTakeoverRequest invokes the callback only for a HELD session', async () => {
    hubRequest.mockResolvedValue(okResult('acquire', 's1', Date.now() + 300_000));
    await client.acquire('s1');

    const from = { deviceId: 'dev-B', device: 'phone-B' };
    client.handleTakeoverRequest('s1', from);
    expect(takeoverSpy).toHaveBeenCalledWith('s1', from);

    // Unheld session — ignored.
    takeoverSpy.mockClear();
    client.handleTakeoverRequest('s-unheld', from);
    expect(takeoverSpy).not.toHaveBeenCalled();
  });

  it('handleTakeoverRequest is the victim-only guard for BOTH takeover-request AND taken', async () => {
        // 'takeover-request' and 'taken' both land here, and 'taken' carries no deviceId: only held.has() separates the
        // victim from the forcing device.
    hubRequest.mockResolvedValue(okResult('acquire', 's-held', Date.now() + 300_000));
    await client.acquire('s-held'); // WE hold it -> we are the victim

    // A 'taken' event arrives with NO `from` (the DO's taken frame has no deviceId).
    client.handleTakeoverRequest('s-held', undefined);
    expect(takeoverSpy).toHaveBeenCalledWith('s-held', undefined);

    // The attacker's perspective: it does NOT hold the session, so the same event
    // no-ops (it must NOT tear down the session it just stole).
    takeoverSpy.mockClear();
    client.handleTakeoverRequest('s-not-ours', undefined);
    expect(takeoverSpy).not.toHaveBeenCalled();
  });

  it('renew failure (force-acquired) stops the timer, deletes the file, and attributes the takeover', async () => {
    hubRequest.mockResolvedValue(okResult('acquire', 's1', Date.now() + 300_000));
    await client.acquire('s1');
    expect(fs.existsSync(leaseFilePath(tmpRoot, 's1'))).toBe(true);

        // Await the delete's own promise (it is fire-and-forget); polling existsSync on a clock flakes under load.
    const rmSpy = vi.spyOn(fs.promises, 'rm');

    // Next renew fails — another device force-acquired (holder is now dev-B).
    hubRequest.mockClear();
    hubRequest.mockResolvedValue(lostResult('renew', 's1'));
    await vi.advanceTimersByTimeAsync(RENEW_MS);

    expect(client.isHeld('s1')).toBe(false);
    expect(rmSpy).toHaveBeenCalledWith(leaseFilePath(tmpRoot, 's1'), { force: true });
    await rmSpy.mock.results[0].value;
    expect(fs.existsSync(leaseFilePath(tmpRoot, 's1'))).toBe(false);
    rmSpy.mockRestore();
    // The renew reply carries the new holder — the takeover is attributed so
    // the MovedGate can name the device instead of "another device".
    expect(takeoverSpy).toHaveBeenCalledWith('s1', { deviceId: 'dev-B', device: 'phone-B' });

    // Timer is stopped — no further renew.
    hubRequest.mockClear();
    await vi.advanceTimersByTimeAsync(RENEW_MS * 2);
    expect(hubRequest).not.toHaveBeenCalledWith('renew', 's1', DEVICE_ID);
  });

    // A renew that fails because the lease EXPIRED (sleep, throttling) has holder:null: a lapse, not a takeover, so
    // re-acquire in place.
  it('renew ok:false with NO holder (lapsed lease) re-acquires instead of tearing down', async () => {
    hubRequest.mockResolvedValue(okResult('acquire', 's1', Date.now() + 300_000));
    await client.acquire('s1');

    hubRequest.mockClear();
    hubRequest.mockImplementation(async (op: string) =>
      op === 'renew'
        ? { ok: false, op: 'renew', sessionId: 's1', holder: null }
        : okResult('acquire', 's1', Date.now() + 300_000),
    );
    await vi.advanceTimersByTimeAsync(RENEW_MS);

    expect(hubRequest).toHaveBeenCalledWith('acquire', 's1', DEVICE_ID);
    expect(client.isHeld('s1')).toBe(true);
    expect(takeoverSpy).not.toHaveBeenCalled();
    expect(fs.existsSync(leaseFilePath(tmpRoot, 's1'))).toBe(true);

    // The heartbeat loop survived — the next tick renews again.
    hubRequest.mockClear();
    hubRequest.mockResolvedValue(okResult('renew', 's1', Date.now() + 300_000));
    await vi.advanceTimersByTimeAsync(RENEW_MS);
    expect(hubRequest).toHaveBeenCalledWith('renew', 's1', DEVICE_ID);
    expect(client.isHeld('s1')).toBe(true);
  });

  it('lapsed renew whose re-acquire is rejected tears down with the new holder attributed', async () => {
    hubRequest.mockResolvedValue(okResult('acquire', 's1', Date.now() + 300_000));
    await client.acquire('s1');

        // As above: await the delete's own promise.
    const rmSpy = vi.spyOn(fs.promises, 'rm');

    // Renew reports the lease lapsed (no holder); the re-acquire then loses a
    // race — dev-B claimed it between the expiry and our re-acquire.
    hubRequest.mockClear();
    hubRequest.mockImplementation(async (op: string) =>
      op === 'renew'
        ? { ok: false, op: 'renew', sessionId: 's1', holder: null }
        : lostResult('acquire', 's1'),
    );
    await vi.advanceTimersByTimeAsync(RENEW_MS);

        // waitFor, not a straight read: the teardown is a chain of mocks that one clock advance may not finish.
    await vi.waitFor(() => {
      expect(client.isHeld('s1')).toBe(false);
      expect(rmSpy).toHaveBeenCalledWith(leaseFilePath(tmpRoot, 's1'), { force: true });
    });
        // The file must be gone: see the per-client root and the "never lands" test.
    await Promise.all(rmSpy.mock.results.map((r) => r.value));
    expect(fs.existsSync(leaseFilePath(tmpRoot, 's1'))).toBe(false);
    rmSpy.mockRestore();
    expect(takeoverSpy).toHaveBeenCalledWith('s1', { deviceId: 'dev-B', device: 'phone-B' });
  });

  it('lapsed renew with the hub down during re-acquire keeps the lease optimistically', async () => {
    hubRequest.mockResolvedValue(okResult('acquire', 's1', Date.now() + 300_000));
    await client.acquire('s1');

    hubRequest.mockClear();
    hubRequest.mockImplementation(async (op: string) =>
      op === 'renew' ? { ok: false, op: 'renew', sessionId: 's1', holder: null } : null,
    );
    await vi.advanceTimersByTimeAsync(RENEW_MS);

    // Never-block: hub loss mid-recovery must not drop the lease.
    expect(client.isHeld('s1')).toBe(true);
    expect(takeoverSpy).not.toHaveBeenCalled();
    expect(fs.existsSync(leaseFilePath(tmpRoot, 's1'))).toBe(true);
  });

  it('transient-null renew keeps the lease and keeps renewing', async () => {
    hubRequest.mockResolvedValue(okResult('acquire', 's1', Date.now() + 300_000));
    await client.acquire('s1');

    // Next renew: hub transiently disconnected (null). Lease must NOT drop.
    hubRequest.mockClear();
    hubRequest.mockResolvedValue(null);
    await vi.advanceTimersByTimeAsync(RENEW_MS);

    expect(hubRequest).toHaveBeenCalledWith('renew', 's1', DEVICE_ID);
    expect(client.isHeld('s1')).toBe(true);
    // File fallback still present and fresh (local-clock deadline in the future).
    const file = leaseFilePath(tmpRoot, 's1');
    expect(fs.existsSync(file)).toBe(true);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).expiresAt).toBeGreaterThan(Date.now());

    // A SECOND renew is attempted on the next tick — the timer kept running.
    hubRequest.mockClear();
    hubRequest.mockResolvedValue(okResult('renew', 's1', Date.now() + 300_000));
    await vi.advanceTimersByTimeAsync(RENEW_MS);
    expect(hubRequest).toHaveBeenCalledWith('renew', 's1', DEVICE_ID);
    expect(client.isHeld('s1')).toBe(true);
  });

  it('query treats a malformed lease file as free', async () => {
    hubRequest.mockResolvedValue(null);
    const dir = path.join(tmpRoot, 'Leases');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(leaseFilePath(tmpRoot, 's1'), '{ not json');

    const r = await client.query('s1');
    expect(r).toEqual({ held: false, self: false, source: 'none' });
  });

  it('destroy clears all renew timers', async () => {
    hubRequest.mockResolvedValue(okResult('acquire', 's1', Date.now() + 300_000));
    await client.acquire('s1');
    hubRequest.mockResolvedValue(okResult('acquire', 's2', Date.now() + 300_000));
    await client.acquire('s2');

    client.destroy();
    expect(client.isHeld('s1')).toBe(false);
    expect(client.isHeld('s2')).toBe(false);

    hubRequest.mockClear();
    await vi.advanceTimersByTimeAsync(RENEW_MS * 2);
    expect(hubRequest).not.toHaveBeenCalledWith('renew', 's1', DEVICE_ID);
    expect(hubRequest).not.toHaveBeenCalledWith('renew', 's2', DEVICE_ID);
  });

  it('a write still queued when the client is destroyed never lands', async () => {
        // A queued renew write must not outlive destroy(): write 1 is gated mid-flight, write 2 queued behind it.
    let open!: () => void;
    const gate = new Promise<void>((r) => { open = r; });
    const realWrite = fs.promises.writeFile;
    const writeSpy = vi.spyOn(fs.promises, 'writeFile')
      .mockImplementation(async (...args: any[]) => { await gate; return (realWrite as any).apply(fs.promises, args); });
    hubRequest.mockResolvedValue(okResult('acquire', 's1', Date.now() + 300_000));

    const first = client.acquire('s1');
    const second = client.acquire('s1');
    await vi.waitFor(() => { expect(writeSpy).toHaveBeenCalledTimes(1); });
    client.destroy();
    open();
    await first;
    await second;   // resolves only after its own slot ran — skipped or written

    expect(writeSpy).toHaveBeenCalledTimes(1);
    writeSpy.mockRestore();
  });

  it('acquire on a hub reject (someone else holds it) does not start a timer or write a file', async () => {
    hubRequest.mockResolvedValue(lostResult('acquire', 's1'));
    const res = await client.acquire('s1');

    expect(res && res.ok).toBe(false);
    expect(client.isHeld('s1')).toBe(false);
    expect(fs.existsSync(leaseFilePath(tmpRoot, 's1'))).toBe(false);

    hubRequest.mockClear();
    await vi.advanceTimersByTimeAsync(RENEW_MS);
    expect(hubRequest).not.toHaveBeenCalledWith('renew', 's1', DEVICE_ID);
  });

  it('acquire on hub-disconnected holds locally without claiming the hub confirmed ownership', async () => {
    hubRequest.mockResolvedValue(null);
    const res = await client.acquire('s1');

    expect(res).toBeNull();
    expect(client.isHeld('s1')).toBe(true);
    // File written with a locally-synthesized expiry.
    const file = leaseFilePath(tmpRoot, 's1');
    expect(fs.existsSync(file)).toBe(true);
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(parsed.deviceId).toBe(DEVICE_ID);
    expect(typeof parsed.expiresAt).toBe('number');
  });

  it('acquire then release in the same tick leaves no lease file (write/delete stay ordered)', async () => {
    hubRequest.mockResolvedValue({ ok: true, op: 'acquire', sessionId: 's1', holder: { deviceId: DEVICE_ID, device: DEVICE_NAME, expiresAt: Date.now() + 100_000 } });
    const p1 = client.acquire('s1');
    const p2 = client.release('s1');
    await Promise.all([p1, p2]);
    expect(fs.existsSync(leaseFilePath(tmpRoot, 's1'))).toBe(false);
  });

  it('a hung lease-file write does not hang the event loop', async () => {
        // A stalled lease write must be off the event loop. Also assert no SYNC writer ran and fs.promises.writeFile did,
        // so a fast writeFileSync cannot pass.
    vi.useRealTimers(); // afterEach re-enables fake timers for the next case
    hubRequest.mockResolvedValue({ ok: true, op: 'acquire', sessionId: 's1', holder: { deviceId: DEVICE_ID, device: DEVICE_NAME, expiresAt: Date.now() + 100_000 } });
    const never = new Promise<void>(() => {});
    const writeFileSpy = vi.spyOn(fs.promises, 'writeFile').mockReturnValue(never as any);
    const syncWriteSpy = vi.spyOn(fs, 'writeFileSync');
    const syncMkdirSpy = vi.spyOn(fs, 'mkdirSync');
    try {
      void client.acquire('s1');
      const ticked = await new Promise<boolean>((r) => setTimeout(() => r(true), 20));
      expect(ticked).toBe(true);
      expect(syncWriteSpy).not.toHaveBeenCalled();
      expect(syncMkdirSpy).not.toHaveBeenCalled();
      await vi.waitFor(() => expect(writeFileSpy).toHaveBeenCalled());
    } finally { writeFileSpy.mockRestore(); syncWriteSpy.mockRestore(); syncMkdirSpy.mockRestore(); }
  });
});
