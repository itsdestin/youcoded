import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, statSync, writeFileSync, mkdirSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RemoteDeviceStore } from '../src/main/remote-devices';

// Real files, never ~/.claude: the store this replaces had no path seam, so a test of it
// would have written the running app's paired devices.
let dir: string;
let storePath: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'remote-devices-')); storePath = join(dir, '.remote-devices.json'); });
// WHY: saves are written in the background now, so a "restart" must wait for every store opened here to finish writing,
// and teardown must too — a write still in flight would otherwise re-create the deleted folder.
const opened: RemoteDeviceStore[] = [];
afterEach(async () => {
  await Promise.all(opened.map(st => st.flush().catch(() => {}))); // benign: a store whose folder is already gone has nothing left to save
  opened.length = 0;
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
});
const mk = () => { const st = new RemoteDeviceStore(storePath); opened.push(st); return st; };
const reopen = async () => { await Promise.all(opened.map(st => st.flush())); return mk(); };

describe('paired device store', () => {
  it('unpairing keeps the device out after a host restart', async () => {
    // Contract R7. The old code closed the socket and left the credential valid, so the
    // device reconnected immediately; nothing survived a restart because nothing was stored.
    const store = mk();
    const phone = store.pair('My phone');
    expect(store.authenticate(phone.deviceId, phone.secret).ok).toBe(true);

    expect(store.revoke(phone.deviceId)).toBe(true);
    const afterRevoke = store.authenticate(phone.deviceId, phone.secret);
    expect(afterRevoke).toEqual({ ok: false, reason: 'revoked' });

    const restarted = (await reopen());
    expect(restarted.authenticate(phone.deviceId, phone.secret)).toEqual({ ok: false, reason: 'revoked' });
  });

  it('unpairing one device leaves the other working, across a restart', async () => {
    // The only invalidation that existed dropped EVERY device (password change). A test that
    // checked only the live sockets would pass even if that behaviour came back.
    const store = mk();
    const phone = store.pair('My phone');
    const tablet = store.pair('My tablet');
    store.revoke(phone.deviceId);

    const restarted = (await reopen());
    expect(restarted.authenticate(tablet.deviceId, tablet.secret).ok).toBe(true);
    expect(restarted.authenticate(phone.deviceId, phone.secret).ok).toBe(false);
  });

  it('never writes the secret, only a hash, and keeps the file owner-only', async () => {
    const store = mk();
    const phone = store.pair('My phone');
    await store.flush();
    const raw = readFileSync(storePath, 'utf8');
    expect(raw).not.toContain(phone.secret);
    expect(raw).toContain('secretHash');
    // WHY the guard: Windows has no POSIX mode bits (stat reports 0o666 for every file),
    // so `& 0o077` is never 0 there; owner-only would be an ACL the store does not set.
    if (process.platform !== 'win32') expect(statSync(storePath).mode & 0o077).toBe(0);
  });

  it('tells an unknown credential apart from a revoked one', async () => {
    // Both are terminal for the client, but they are different sentences to the user, and
    // "unknown" is what every device sees on upgrade day when the old token file is retired.
    const store = mk();
    const phone = store.pair('My phone');
    expect(store.authenticate('no-such-device', 'x')).toEqual({ ok: false, reason: 'unknown' });
    expect(store.authenticate(phone.deviceId, 'wrong-secret')).toEqual({ ok: false, reason: 'bad-secret' });
    store.revoke(phone.deviceId);
    expect(store.authenticate(phone.deviceId, phone.secret)).toEqual({ ok: false, reason: 'revoked' });
  });

  it('lists a paired device that is not connected, marked offline', async () => {
    // Contract R11. Without this Unpair is useless: the row vanishes when the phone closes.
    const store = mk();
    const phone = store.pair('My phone');
    const tablet = store.pair('My tablet');

    const listed = store.list(new Set([phone.deviceId]));
    expect(listed.find(d => d.name === 'My tablet')!.online).toBe(false);
    expect(listed.find(d => d.name === 'My phone')!.online).toBe(true);
    expect(listed).toHaveLength(2);

    store.revoke(tablet.deviceId);
    expect((await reopen()).list().map(d => d.name)).toEqual(['My phone']);
  });

  it('reuses the record when the same device authenticates again', async () => {
    // The old server minted a fresh token per password auth, so one device accumulated
    // several credentials and could never be shown as one row.
    const store = mk();
    const phone = store.pair('My phone', 1000);
    store.authenticate(phone.deviceId, phone.secret, 5000);
    const listed = store.list();
    expect(listed).toHaveLength(1);
    expect(listed[0].createdAt).toBe(1000);
    expect(listed[0].lastSeenAt).toBe(5000);
  });

  // Destin, 2026-09-11: "each sign in seems to create a new device entry in the remote access
  // menu? even though all the same device". A password sign-in always paired a NEW row, so one
  // phone that lost its key a few times was listed four times.
  it('a password sign-in from a device that still has a row reuses it, with a new key', async () => {
    const store = mk();
    const phone = store.pair('Chrome on Android');
    const again = store.pairAgain(phone.deviceId)!;
    expect(again.deviceId).toBe(phone.deviceId);
    expect(again.secret).not.toBe(phone.secret);
    // The old key stops working: whoever held it is not this sign-in.
    expect(store.authenticate(phone.deviceId, phone.secret)).toEqual({ ok: false, reason: 'bad-secret' });
    expect(store.authenticate(again.deviceId, again.secret).ok).toBe(true);
    expect((await reopen()).list()).toHaveLength(1);
  });

  it('an unpaired or unknown device gets no row back', async () => {
    const store = mk();
    const phone = store.pair('My phone');
    store.revoke(phone.deviceId);
    expect(store.pairAgain(phone.deviceId)).toBeNull();
    expect(store.pairAgain('not-a-device')).toBeNull();
    expect(store.pairAgain(undefined)).toBeNull();
  });

  it('a name the owner gave the row survives signing in again', async () => {
    const store = mk();
    const phone = store.pair('Chrome on Android');
    store.rename(phone.deviceId, "Destin's Pixel");
    store.pairAgain(phone.deviceId);
    expect(store.list().map((d) => d.name)).toEqual(["Destin's Pixel"]);
  });

  it('never exposes the hash to the panel', async () => {
    const store = mk();
    store.pair('My phone');
    expect(JSON.stringify(store.list())).not.toContain('secretHash');
  });

  it('falls back to a usable name rather than an empty row', async () => {
    const store = mk();
    const a = store.pair('   ');
    const b = store.pair(undefined);
    expect(store.list().map(d => d.name)).toEqual(['New device', 'New device']);
    expect(store.rename(a.deviceId, 'Kitchen tablet')).toBe(true);
    expect((await reopen()).list().find(d => d.id === a.deviceId)!.name).toBe('Kitchen tablet');
    expect(store.rename(b.deviceId, 'x'.repeat(200))).toBe(true);
    expect((await reopen()).list().find(d => d.id === b.deviceId)!.name).toHaveLength(60);
  });

  it('revokeAll is what a password change means, and it survives a restart', async () => {
    const store = mk();
    const phone = store.pair('My phone');
    const tablet = store.pair('My tablet');
    store.revokeAll();
    const restarted = (await reopen());
    expect(restarted.authenticate(phone.deviceId, phone.secret).ok).toBe(false);
    expect(restarted.authenticate(tablet.deviceId, tablet.secret).ok).toBe(false);
    expect(restarted.list()).toEqual([]);
  });

  describe('90-day sign-out for devices that are not used', () => {
    const DAY = 24 * 60 * 60 * 1000;

    it('keeps a device that is used, and signs out one that is not', async () => {
      const store = mk();
      const t0 = Date.now();
      const used = store.pair('Used phone', t0);
      const idle = store.pair('Idle tablet', t0);
      // The phone connects on day 60 and again on day 100; the tablet is never touched.
      expect(store.authenticate(used.deviceId, used.secret, t0 + 60 * DAY).ok).toBe(true);
      expect(store.authenticate(used.deviceId, used.secret, t0 + 100 * DAY).ok).toBe(true);
      expect(store.authenticate(idle.deviceId, idle.secret, t0 + 100 * DAY)).toEqual({ ok: false, reason: 'expired' });
    });

    it('is told "expired" (not "unpaired"), and still after a restart, until it signs in again', async () => {
      const store = mk();
      const t0 = Date.now();
      const phone = store.pair('My phone', t0);
      expect(store.authenticate(phone.deviceId, phone.secret, t0 + 91 * DAY)).toEqual({ ok: false, reason: 'expired' });
      expect((await reopen()).authenticate(phone.deviceId, phone.secret, t0 + 92 * DAY)).toEqual({ ok: false, reason: 'expired' });
      // A hand unpair stays a different answer.
      const other = store.pair('Other', t0);
      store.revoke(other.deviceId);
      expect(store.authenticate(other.deviceId, other.secret)).toEqual({ ok: false, reason: 'revoked' });
    });

    it('does not tell a wrong key that a device expired', async () => {
      const store = mk();
      const t0 = Date.now();
      const phone = store.pair('My phone', t0);
      expect(store.authenticate(phone.deviceId, 'wrong', t0 + 91 * DAY)).toEqual({ ok: false, reason: 'bad-secret' });
    });

    it('the sweep signs out stale devices; the list keeps them as expired rows, below the live ones, across a restart', async () => {
      const store = mk();
      const t0 = Date.now();
      const idle = store.pair('Idle', t0 - 100 * DAY);
      const fresh = store.pair('Fresh', t0 - 10 * DAY);
      expect(store.expireStale(t0)).toEqual([idle.deviceId]);
      expect((await reopen()).list().map(d => [d.name, d.expired])).toEqual([['Fresh', false], ['Idle', true]]);
      expect(store.isRevoked(idle.deviceId)).toBe(true);
      expect(store.isRevoked(fresh.deviceId)).toBe(false);
    });

    it('a device that is connected right now is never signed out by a sweep, and a refresh keeps it fresh', async () => {
      const store = mk();
      const t0 = Date.now();
      const online = store.pair('Always on', t0 - 100 * DAY);
      const idle = store.pair('Idle', t0 - 100 * DAY);
      expect(store.expireStale(t0, new Set([online.deviceId]))).toEqual([idle.deviceId]);
      expect(store.isRevoked(online.deviceId)).toBe(false);
      store.touchAll([online.deviceId], t0);
      expect(store.expireStale(t0 + 80 * DAY)).toEqual([]);
    });

    it('a connection that stays open counts as use when it ends', async () => {
      const store = mk();
      const t0 = Date.now();
      const phone = store.pair('My phone', t0);
      store.touch(phone.deviceId, t0 + 80 * DAY); // connected for 80 days, then dropped
      expect(store.authenticate(phone.deviceId, phone.secret, t0 + 150 * DAY).ok).toBe(true);
    });

    it('pairings from before this rule start their 90 days at the upgrade, not at their old date', async () => {
      const store = mk();
      const phone = store.pair('Old phone');
      await store.flush();
      // Rewrite the file as an older version would have: an ancient lastSeenAt and no lastUsedAt.
      const rows = JSON.parse(readFileSync(storePath, 'utf8'));
      for (const r of rows) { delete r.lastUsedAt; delete r.revokedReason; r.lastSeenAt = Date.now() - 400 * DAY; }
      writeFileSync(storePath, JSON.stringify(rows));
      const upgraded = await reopen();
      expect(upgraded.authenticate(phone.deviceId, phone.secret).ok).toBe(true);
      expect(upgraded.expireStale()).toEqual([]);
    });

    it('a phone signed out on connect (no sweep ran) shows as an expired row too', async () => {
      const store = mk();
      const t0 = Date.now();
      const phone = store.pair('My phone', t0);
      expect(store.authenticate(phone.deviceId, phone.secret, t0 + 91 * DAY).ok).toBe(false);
      expect(store.list().map(d => [d.name, d.expired])).toEqual([['My phone', true]]);
    });

    it('a hand-unpaired device stays hidden from the list, expired or not', async () => {
      const store = mk();
      const phone = store.pair('Unpaired');
      store.revoke(phone.deviceId);
      expect(store.list()).toEqual([]);
      expect(store.dismissExpired(phone.deviceId)).toBe(false);
    });

    it('clearing an expired row hides it for good but the phone is still told it expired', async () => {
      const store = mk();
      const t0 = Date.now();
      const phone = store.pair('My phone', t0);
      store.expireStale(t0 + 91 * DAY);
      expect(store.dismissExpired(phone.deviceId)).toBe(true);
      expect(store.list()).toEqual([]);
      const again = (await reopen());
      expect(again.list()).toEqual([]);
      expect(again.authenticate(phone.deviceId, phone.secret, t0 + 92 * DAY)).toEqual({ ok: false, reason: 'expired' });
    });

    it('signing in with the password gives a fresh start to a stale row', async () => {
      const store = mk();
      const t0 = Date.now();
      const phone = store.pair('My phone', t0);
      expect(store.authenticate(phone.deviceId, phone.secret, t0 + 91 * DAY).ok).toBe(false);
      // The expired row is gone for good: the password pairs a new one.
      expect(store.pairAgain(phone.deviceId, t0 + 91 * DAY)).toBeNull();
    });
  });

  describe('saving to disk', () => {
    it('a failed save keeps the unpair in memory and the next change writes it out', async () => {
      // Scenario: the write fails (disk full / permissions). The unpair must not be lost: it is retried, so a restart
      // cannot bring the phone's key back.
      const store = mk();
      const phone = store.pair('My phone');
      await store.flush();
      // A directory squatting on the store path makes the rename fail, like a write error would.
      rmSync(storePath);
      mkdirSync(storePath);
      const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
      expect(store.revoke(phone.deviceId)).toBe(true);
      await store.flush();
      expect(logged).toHaveBeenCalled();
      logged.mockRestore();
      rmSync(storePath, { recursive: true });
      await store.flush(); // still unsaved, so this retries
      expect(JSON.parse(readFileSync(storePath, 'utf8'))[0].revokedAt).not.toBeNull();
      expect(readdirSync(dir)).toEqual(['.remote-devices.json']); // no temp file left behind
    });

    it('a save is never a half-written file: the old file stays whole until the new one replaces it', async () => {
      const store = mk();
      const a = store.pair('A');
      await store.flush();
      store.pair('B');
      store.revoke(a.deviceId);
      store.rename(a.deviceId, 'x');
      await store.flush();
      expect(JSON.parse(readFileSync(storePath, 'utf8'))).toHaveLength(2);
      expect(readdirSync(dir)).toEqual(['.remote-devices.json']);
    });
  });
});
