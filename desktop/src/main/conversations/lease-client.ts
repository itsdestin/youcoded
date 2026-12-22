// Lease client: renew timers, acquire/release/query/takeover, and a lease-file fallback for
// answering "who holds this session?" while the SyncHub is disconnected.
// The hub is the source of truth; the file is consulted only when the hub returns null.
// Never block or throw on a fire-and-forget path: a null hub reply is an optimistic local hold.
// WHY default `fs` import: vi.spyOn cannot intercept a namespace import's properties.
import fs from 'fs';
import * as path from 'path';
import type { LeaseResult } from '../sync-hub-socket';

// Match the worker's lease expiry and heartbeat.
const LEASE_TTL_MS = 300_000;
const RENEW_MS = 30_000;

export interface LeaseClientOpts {
  deviceId: string;
  deviceName: string;
  // The directory holding lease files, or null to skip file ops. It MUST be outside any sync space:
  // a renew every 30s inside one bloats the git history until catch-up syncs time out.
  leaseDir: () => string | null;
  // Resolves null when the hub is disconnected or timed out; never rejects.
  hubRequest: (op: string, sessionId: string, deviceId: string, transferNonce?: string) => Promise<LeaseResult | null>;
  // Triggers holder-side teardown. `from` is absent when a renew failure names no holder.
  onTakeoverRequest: (sessionId: string, from?: { deviceId: string; device: string }, transferNonce?: string) => void;
}

export interface LeaseQueryResult {
  held: boolean;
  device?: string;
  // Holder's per-install id. Never infer self from `device`: two installs can share a hostname.
  deviceId?: string;
  // Holder is this install.
  self?: boolean;
  expiresAt?: number;
  source: 'hub' | 'file' | 'none';
}

export interface LeaseClient {
  acquire(sessionId: string): Promise<LeaseResult | null>;
  release(sessionId: string): Promise<void>;
  query(sessionId: string): Promise<LeaseQueryResult>;
  takeover(sessionId: string, transferNonce?: string): Promise<LeaseResult | null>;
  // Filtered here: only the client knows which sessions this device holds.
  handleTakeoverRequest(sessionId: string, from?: { deviceId: string; device: string }, transferNonce?: string, senderDeviceId?: string | null): void;
  isHeld(sessionId: string): boolean;
  destroy(): void;
}

interface LeaseFileContent { deviceId: string; device: string; expiresAt: number }

/** Parse a lease file, or null when it is missing/malformed/not a lease. */
function tryParseLease(file: string): LeaseFileContent | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (parsed && typeof parsed.expiresAt === 'number' && Number.isFinite(parsed.expiresAt)) {
      return { deviceId: String(parsed.deviceId ?? ''), device: String(parsed.device ?? ''), expiresAt: parsed.expiresAt };
    }
  } catch { /* missing / malformed */ }
  return null;
}

/** Delete expired or unparseable lease files; returns how many. Crashes leak them otherwise.
 *  Regular `*.json` files only (no symlinks), never recursive. */
export function sweepExpiredLeases(dir: string): number {
  let removed = 0;
  let entries: fs.Dirent[];
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
  catch { return 0; } // dir absent — nothing to sweep
  for (const e of entries) {
    if (!e.isFile() || !e.name.endsWith('.json')) continue;
    const file = path.join(dir, e.name);
    const lease = tryParseLease(file);
    if (lease && lease.expiresAt > Date.now()) continue; // still live
    try { fs.rmSync(file, { force: true }); removed++; } catch { /* best-effort */ }
  }
  return removed;
}

export function createLeaseClient(opts: LeaseClientOpts): LeaseClient {
  // sessionId -> renew timer. Membership means "this device holds the lease".
  const held = new Map<string, NodeJS.Timeout>();
  // A takeover can arrive after the hub granted but before acquire's reply.
  const acquiring = new Map<string, number>();
  // Loop generation per session: a tick from an older loop bails, so re-acquire never double-renews.
  const gen = new Map<string, number>();
  // WHY: release() during acquire()'s hub await must win, or the late reply re-holds the session and
  // heartbeats it forever. Read before and after the await.
  const releaseSeq = new Map<string, number>();
  // WHY: a queued fire-and-forget write must not re-create a lease file after destroy(). Deletes
  // still run.
  let destroyed = false;

  // ---- lease-file helpers (best-effort) ----
  // WHY async: a disk stall in a sync write froze the whole app.
  // WHY a per-session chain: a delete finishing before an earlier write would resurrect the file.
  const fileChain = new Map<string, Promise<void>>();
  // Writer tracing, off unless YOUCODED_LEASE_DEBUG is set.
  const debugTag = process.env.YOUCODED_LEASE_DEBUG ? `client-${Math.random().toString(36).slice(2, 6)}` : null;
  function enqueueFileOp(sessionId: string, op: () => Promise<void>): Promise<void> {
    const prev = fileChain.get(sessionId) ?? Promise.resolve();
    const caller = debugTag ? new Error().stack?.split('\n').slice(2, 4).map((l) => l.trim()).join(' | ') : '';
    const traced = debugTag
      ? async () => {
        console.log(`[lease-debug] ${debugTag} start ${sessionId} dir=${opts.leaseDir()} <- ${caller}`);
        try { await op(); } finally {
          // Async check: this module must never call sync fs (PROTECTED in tests/main-blocking-calls.test.ts).
          const exists = await fs.promises.access(leaseFile(sessionId) ?? '').then(() => true, () => false);
          console.log(`[lease-debug] ${debugTag} end   ${sessionId} exists=${exists}`);
        }
      }
      : op;
    const next = prev.then(traced, traced).catch(() => { /* best-effort */ });
    fileChain.set(sessionId, next);
    // Drop the entry after the last op so the map cannot grow forever.
    void next.finally(() => { if (fileChain.get(sessionId) === next) fileChain.delete(sessionId); });
    return next;
  }

  function leaseFile(sessionId: string): string | null {
    const dir = opts.leaseDir();
    if (!dir) return null;
    return path.join(dir, `${sessionId}.json`);
  }

  // The raw write; callers place it in the chain.
  async function writeLeaseFileBody(sessionId: string, expiresAt: number): Promise<void> {
    if (destroyed) return;
    const file = leaseFile(sessionId);
    if (!file) return;
    const body: LeaseFileContent = { deviceId: opts.deviceId, device: opts.deviceName, expiresAt };
    await fs.promises.mkdir(path.dirname(file), { recursive: true });
    await fs.promises.writeFile(file, JSON.stringify(body));
    if (debugTag) console.log(`[lease-debug] ${debugTag} wrote ${file}`);
  }

  function writeLeaseFile(sessionId: string, expiresAt: number): Promise<void> {
    if (!leaseFile(sessionId)) return Promise.resolve();
    return enqueueFileOp(sessionId, () => writeLeaseFileBody(sessionId, expiresAt));
  }

  // A session's queue position must be claimed at call time, before any await. acquire() writes only
  // after the hub replies, so without a reserved slot a release() fired meanwhile would delete first
  // and the write would then resurrect the file.
  function reserveFileSlot(sessionId: string): { settle: (op: (() => Promise<void>) | null) => void; done: Promise<void> } {
    let settle!: (op: (() => Promise<void>) | null) => void;
    const opPromise = new Promise<(() => Promise<void>) | null>((resolve) => { settle = resolve; });
    const done = enqueueFileOp(sessionId, async () => {
      const op = await opPromise;
      if (op) await op();
    });
    return { settle, done };
  }

  function deleteLeaseFile(sessionId: string): Promise<void> {
    const file = leaseFile(sessionId);
    if (!file) return Promise.resolve();
    return enqueueFileOp(sessionId, async () => {
      await fs.promises.rm(file, { force: true });
      if (debugTag) console.log(`[lease-debug] ${debugTag} removed ${file}`);
    });
  }

  async function readLeaseFile(sessionId: string): Promise<LeaseFileContent | null> {
    const file = leaseFile(sessionId);
    if (!file) return null;
    try {
      const parsed = JSON.parse(await fs.promises.readFile(file, 'utf8'));
      if (parsed && typeof parsed.expiresAt === 'number' && Number.isFinite(parsed.expiresAt)) {
        return { deviceId: String(parsed.deviceId ?? ''), device: String(parsed.device ?? ''), expiresAt: parsed.expiresAt };
      }
      return null;
    } catch { return null; } // missing / malformed -> treat as no lease
  }

  // ---- renew timer ----

  // Clears the timer only; callers also delete `held` to release the session.
  function stopTimer(sessionId: string): void {
    const t = held.get(sessionId);
    if (t) clearTimeout(t);
  }

  function startRenewTimer(sessionId: string): void {
    // A tick from a prior loop becomes a no-op.
    const myGen = (gen.get(sessionId) ?? 0) + 1;
    gen.set(sessionId, myGen);

    // setTimeout, not setInterval, so a slow renew cannot overlap the next.
    const schedule = () => {
      const timer = setTimeout(() => { void renewTick(sessionId); }, RENEW_MS);
      timer.unref?.(); // never keep the main process alive just for a renew
      held.set(sessionId, timer);
    };

    async function renewTick(sessionId: string): Promise<void> {
      // Wrapped so a timer callback never becomes a fatal unhandled rejection.
      try {
        // Orphaned loop: bail so there is never a second heartbeat.
        if (gen.get(sessionId) !== myGen) return;
        if (!held.has(sessionId)) return; // released/destroyed between scheduling and firing
        const r = await opts.hubRequest('renew', sessionId, opts.deviceId);
        if (gen.get(sessionId) !== myGen) return; // superseded while the renew was in flight
        if (!held.has(sessionId)) return; // released while the renew was in flight

        if (r && !r.ok) {
          // Holder is another device: a real takeover. No holder: the lease merely expired while we
          // were suspended (sleep, throttling), so re-acquire instead of reporting a takeover.
          const holder = r.holder;
          if (holder && holder.deviceId && holder.deviceId !== opts.deviceId) {
            stopTimer(sessionId);
            held.delete(sessionId);
            void deleteLeaseFile(sessionId);
            opts.onTakeoverRequest(sessionId, { deviceId: holder.deviceId, device: holder.device });
            return;
          }

          const re = await opts.hubRequest('acquire', sessionId, opts.deviceId);
          if (gen.get(sessionId) !== myGen) return; // superseded while re-acquiring
          if (!held.has(sessionId)) return; // released while re-acquiring
          if (re && !re.ok) {
            // Another device claimed the lapsed lease first: a genuine loss.
            stopTimer(sessionId);
            held.delete(sessionId);
            void deleteLeaseFile(sessionId);
            const h = re.holder;
            opts.onTakeoverRequest(
              sessionId,
              h && h.deviceId && h.deviceId !== opts.deviceId
                ? { deviceId: h.deviceId, device: h.device }
                : undefined,
            );
            return;
          }
          // Re-acquired, or hub went down mid-recovery (hold optimistically).
          void writeLeaseFile(sessionId, re?.holder?.expiresAt ?? Date.now() + LEASE_TTL_MS);
          schedule();
          return;
        }

        if (r && r.ok) {
          void writeLeaseFile(sessionId, r.holder?.expiresAt ?? Date.now() + LEASE_TTL_MS);
        } else {
          // Hub blip: keep the lease and refresh the file with a local deadline.
          void writeLeaseFile(sessionId, Date.now() + LEASE_TTL_MS);
        }
        schedule();
      } catch {
        // Never crash main, and keep the heartbeat if this loop is still live.
        if (gen.get(sessionId) === myGen && held.has(sessionId)) schedule();
      }
    }

    schedule();
  }

  // ---- public ops ----

  return {
    async acquire(sessionId) {
      // Claim the file-op slot before ANY await, so a back-to-back release() cannot delete first.
      const slot = reserveFileSlot(sessionId);
      acquiring.set(sessionId, (acquiring.get(sessionId) ?? 0) + 1);

      // WHY try/finally: an unsettled slot would hang every later file op for this session, including
      // release(). A second settle is a no-op.
      try {
        const releasesBefore = releaseSeq.get(sessionId) ?? 0;
        let res: LeaseResult | null = null;
        try { res = await opts.hubRequest('acquire', sessionId, opts.deviceId); }
        catch { res = null; }

        if ((releaseSeq.get(sessionId) ?? 0) !== releasesBefore) {
          // Released while the hub was thinking. The hub may have granted after processing that
          // release, so release again, and report a denial so no caller launches a writer.
          void opts.hubRequest('release', sessionId, opts.deviceId).catch(() => { /* best-effort */ });
          return { ok: false, op: 'acquire', sessionId, holder: null };
        }

        if (res && !res.ok) {
          // Held elsewhere: the caller inspects res.holder.
          return res;
        }

        // Granted, or hub down (hold optimistically; the next renew reconciles).
        const expiresAt = res?.holder?.expiresAt ?? Date.now() + LEASE_TTL_MS;
        // Re-acquire is idempotent: the generation bump retires any in-flight tick.
        stopTimer(sessionId);
        held.delete(sessionId);
        slot.settle(() => writeLeaseFileBody(sessionId, expiresAt));
        // WHY timer before awaiting the write: a stalled disk must not let the hub lease lapse.
        startRenewTimer(sessionId);
        // Callers and tests expect the file to exist once acquire() resolves.
        await slot.done;
        // null stays distinguishable from a confirmed grant for admission.
        return res;
      } finally {
        slot.settle(null);
        const remaining = acquiring.get(sessionId)! - 1;
        if (remaining) acquiring.set(sessionId, remaining);
        else acquiring.delete(sessionId);
      }
    },

    async release(sessionId) {
      // Local state first so a late renew cannot re-arm; never throws.
      stopTimer(sessionId);
      held.delete(sessionId);
      releaseSeq.set(sessionId, (releaseSeq.get(sessionId) ?? 0) + 1);
      await deleteLeaseFile(sessionId);
      try { await opts.hubRequest('release', sessionId, opts.deviceId); } catch { /* best-effort */ }
    },

    async query(sessionId) {
      let r: LeaseResult | null = null;
      try { r = await opts.hubRequest('get', sessionId, opts.deviceId); }
      catch { r = null; }

      if (r !== null) {
        // Authoritative. `self` keys on deviceId, never the hostname label.
        if (r.holder) return {
          held: true,
          device: r.holder.device,
          deviceId: r.holder.deviceId,
          expiresAt: r.holder.expiresAt,
          self: r.holder.deviceId === opts.deviceId,
          source: 'hub',
        };
        return { held: false, self: false, source: 'hub' };
      }

      // Hub down: file fallback, judged by the local clock.
      const file = await readLeaseFile(sessionId);
      if (file && file.expiresAt > Date.now()) {
        console.log(`[lease] query ${sessionId.slice(0, 8)}: hub down — FILE fallback says held by ${file.deviceId.slice(0, 8)} (a takeover request cannot be delivered in this state)`);
        return {
          held: true,
          device: file.device,
          deviceId: file.deviceId,
          expiresAt: file.expiresAt,
          self: file.deviceId === opts.deviceId,
          source: 'file',
        };
      }
      // Missing or expired means free.
      return { held: false, self: false, source: 'none' };
    },

    async takeover(sessionId, transferNonce) {
      // The hub relays this to the holder, who releases; the requester polls query.
      try { return await opts.hubRequest('takeover', sessionId, opts.deviceId, transferNonce); }
      catch { return null; }
    },

    handleTakeoverRequest(sessionId, from, transferNonce, senderDeviceId) {
      // WHY: a nonce event counts only when the Worker's current holder is this install; events
      // without a nonce take the plain teardown path.
      if (transferNonce && (senderDeviceId !== opts.deviceId || from?.deviceId === undefined)) return;
      // Include opening attempts: the hub may already consider us the holder.
      if (!held.has(sessionId) && !acquiring.has(sessionId)) {
        console.log(`[lease] takeover-request for ${sessionId.slice(0, 8)} ignored — not held here (held: ${held.size})`);
        return;
      }
      console.log(`[lease] takeover-request for ${sessionId.slice(0, 8)} accepted — starting holder teardown (from ${from?.deviceId?.slice(0, 8) ?? 'unknown'})`);
      // A throwing handler would reach Electron main; swallow it.
      try {
        if (transferNonce === undefined) opts.onTakeoverRequest(sessionId, from);
        else opts.onTakeoverRequest(sessionId, from, transferNonce);
      } catch { /* never crash main */ }
    },

    isHeld(sessionId) { return held.has(sessionId); },

    destroy() {
      destroyed = true;
      for (const timer of held.values()) clearTimeout(timer);
      held.clear();
    },
  };
}
