import { DEVICE_EXPIRY_DAYS } from '../shared/remote-close-codes';
import { atomicWrite } from './atomic-write';
import crypto from 'crypto';
import { remoteDeviceStorePath } from './remote-paths';
import { readStoreFile } from './store-file';

/** A paired device. Only a hash of its secret is stored; unpairing is per device and permanent. */
export interface RemoteDevice {
  id: string;
  secretHash: string;
  name: string;
  createdAt: number;
  lastSeenAt: number;
  revokedAt: number | null;
  /** Drives the expiry sign-out. Separate from lastSeenAt: see load(). */
  lastUsedAt: number;
  /** 'expired' = signed out for non-use (the phone is told); null = unpaired by hand. */
  revokedReason: 'expired' | null;
  /** Expired row cleared from the list. A flag, not a delete: a returning phone must still be
   *  told it expired. */
  dismissed: boolean;
}

const DEVICE_EXPIRY_MS = DEVICE_EXPIRY_DAYS * 24 * 60 * 60 * 1000;

/** What the panel is allowed to see. Never the hash. */
export type RemoteDeviceView = Pick<RemoteDevice, 'id' | 'name' | 'createdAt' | 'lastSeenAt'> & { online: boolean; expired: boolean };

export type PairedCredential = { deviceId: string; secret: string };

/** SHA-256, not bcrypt: the secret is 32 random bytes (nothing to slow guessing of), and bcrypt
 *  would stall the main process on every authentication. */
function hash(secret: string): string {
  return crypto.createHash('sha256').update(secret, 'utf8').digest('hex');
}

const MAX_NAME = 60;

function cleanName(raw: unknown): string {
  const s = typeof raw === 'string' ? raw.trim().slice(0, MAX_NAME) : '';
  return s || 'New device';
}

export class RemoteDeviceStore {
  private devices = new Map<string, RemoteDevice>();
  private unread = false;

  /** The path is injectable so tests never touch the real ~/.claude. */
  constructor(private storePath: string = remoteDeviceStorePath()) {
    this.load();
  }

  private load(now = Date.now()): void {
    let migrated = false;
    try {
      for (const d of readStoreFile<any[]>(this.storePath, Array.isArray) ?? []) {
        if (this.devices.has(d?.id)) continue; // a change made since a failed read wins
        if (!d || typeof d.id !== 'string' || typeof d.secretHash !== 'string') continue;
        this.devices.set(d.id, {
          id: d.id,
          secretHash: d.secretHash,
          name: cleanName(d.name),
          createdAt: Number(d.createdAt) || 0,
          lastSeenAt: Number(d.lastSeenAt) || 0,
          revokedAt: d.revokedAt == null ? null : Number(d.revokedAt),
          // Missing date starts now, so nobody is signed out the day they update.
          lastUsedAt: d.lastUsedAt == null ? (migrated = true, now) : Number(d.lastUsedAt) || now,
          revokedReason: d.revokedReason === 'expired' ? 'expired' : null,
          dismissed: d.dismissed === true,
        });
      }
      this.unread = false;
    } catch (err) {
      this.unread = true; // nothing is written until a read succeeds
      console.error('[remote-devices] could not read the paired-device list:', err);
    }
    // Persist, or that start date resets every launch.
    if (migrated) this.save();
  }

  // The map is the source of truth; writes are queued, whole-file and atomic (a half file reads as "no devices").
  // A failed write is logged and retried with the next change, or an unpair would come back after restart.
  private dirty = false;
  private writing: Promise<void> = Promise.resolve();

  private save(): void {
    this.dirty = true;
    this.writing = this.writing.then(() => this.writeOut());
  }

  private async writeOut(): Promise<void> {
    if (!this.dirty) return; // an earlier queued write already saved the latest map
    this.dirty = false;
    try {
      if (this.unread) this.load(); // merge what is on disk before replacing it
      if (this.unread) throw new Error('the list on disk could not be read, so it was left as it is');
      await atomicWrite(this.storePath, JSON.stringify([...this.devices.values()], null, 0), { mode: 0o600 });
    } catch (err) {
      this.dirty = true; // still unsaved: the next change (or flush) tries again with the full map
      console.error('[remote-devices] could not save the paired-device list:', err);
    }
  }

  /** Resolves once every change made so far has been written (or has failed and been logged). */
  flush(): Promise<void> {
    if (this.dirty) this.writing = this.writing.then(() => this.writeOut());
    return this.writing;
  }

  /** Issue a credential after the password was verified. Returned once and never again. */
  pair(name?: unknown, now = Date.now()): PairedCredential {
    const secret = crypto.randomBytes(32).toString('base64url');
    const device: RemoteDevice = {
      id: crypto.randomUUID(),
      secretHash: hash(secret),
      name: cleanName(name),
      createdAt: now,
      lastSeenAt: now,
      revokedAt: null,
      lastUsedAt: now,
      revokedReason: null,
      dismissed: false,
    };
    this.devices.set(device.id, device);
    this.save();
    return { deviceId: device.id, secret };
  }

  /**
   * A password sign-in naming the row it already has: same row and name, new key (no duplicate
   * entries). The host never matches by name. Unpaired or unknown rows are not reused (null).
   */
  pairAgain(deviceId: unknown, now = Date.now()): PairedCredential | null {
    if (typeof deviceId !== 'string') return null;
    const device = this.devices.get(deviceId);
    if (!device || device.revokedAt !== null) return null;
    const secret = crypto.randomBytes(32).toString('base64url');
    device.secretHash = hash(secret);
    device.lastSeenAt = now;
    device.lastUsedAt = now;
    this.save();
    return { deviceId: device.id, secret };
  }

  /** Returns a reason: 'revoked' and 'unknown' are terminal (client stops retrying); a bad secret is not. */
  authenticate(deviceId: unknown, secret: unknown, now = Date.now()): { ok: true; device: RemoteDevice } | { ok: false; reason: 'unknown' | 'revoked' | 'expired' | 'bad-secret' } {
    if (typeof deviceId !== 'string' || typeof secret !== 'string') return { ok: false, reason: 'unknown' };
    const device = this.devices.get(deviceId);
    if (!device) return { ok: false, reason: 'unknown' };
    if (device.revokedAt !== null) return { ok: false, reason: device.revokedReason === 'expired' ? 'expired' : 'revoked' };
    const given = Buffer.from(hash(secret), 'hex');
    const known = Buffer.from(device.secretHash, 'hex');
    if (given.length !== known.length || !crypto.timingSafeEqual(given, known)) return { ok: false, reason: 'bad-secret' };
    // Security: after the secret check, so only the key holder learns it timed out.
    if (now - device.lastUsedAt > DEVICE_EXPIRY_MS) {
      this.expire(device, now);
      this.save();
      return { ok: false, reason: 'expired' };
    }
    device.lastSeenAt = now;
    device.lastUsedAt = now;
    this.save();
    return { ok: true, device };
  }

  /** What a device's theme-picture links carry. Made from its stored key, so it survives a restart and a new key ends it. */
  themeToken(deviceId: string): string | null {
    const device = this.devices.get(deviceId);
    if (!device || device.revokedAt !== null) return null;
    return crypto.createHmac('sha256', device.secretHash).update('theme-files').digest('base64url');
  }

  isThemeToken(token: string): boolean {
    for (const id of this.devices.keys()) if (this.themeToken(id) === token) return true;
    return false;
  }

  /** Unpair. The record is KEPT so revocation survives a restart and the device is told why. */
  revoke(deviceId: string, now = Date.now()): boolean {
    const device = this.devices.get(deviceId);
    if (!device || device.revokedAt !== null) return false;
    device.revokedAt = now;
    this.save();
    return true;
  }

  private expire(device: RemoteDevice, now: number): void {
    device.revokedAt = now;
    device.revokedReason = 'expired';
  }

  /** Sign out stale devices; returns their ids. Never a `connected` one: its date only moves
   *  on connect and disconnect. */
  expireStale(now = Date.now(), connected?: ReadonlySet<string>): string[] {
    const out: string[] = [];
    for (const d of this.devices.values()) {
      if (connected?.has(d.id)) continue;
      if (d.revokedAt === null && now - d.lastUsedAt > DEVICE_EXPIRY_MS) { this.expire(d, now); out.push(d.id); }
    }
    if (out.length) this.save();
    return out;
  }

  /** A connection ended: the time connected counts as use. */
  touch(deviceId: string, now = Date.now()): void {
    const device = this.devices.get(deviceId);
    if (!device || device.revokedAt !== null) return;
    device.lastUsedAt = now;
    device.lastSeenAt = now;
    this.save();
  }

  /** Mark several connected devices as used now with ONE disk write (the hourly refresh and the shutdown). */
  touchAll(deviceIds: Iterable<string>, now = Date.now()): void {
    let changed = false;
    for (const id of deviceIds) {
      const device = this.devices.get(id);
      if (!device || device.revokedAt !== null) continue;
      device.lastUsedAt = now;
      device.lastSeenAt = now;
      changed = true;
    }
    if (changed) this.save();
  }

  rename(deviceId: string, name: unknown): boolean {
    const device = this.devices.get(deviceId);
    if (!device || device.revokedAt !== null) return false;
    device.name = cleanName(name);
    this.save();
    return true;
  }

  /** Removed or never known. The download route checks per GET, so old links die on unpair. */
  isRevoked(deviceId: string): boolean {
    const device = this.devices.get(deviceId);
    return !device || device.revokedAt !== null;
  }

  /** Paired devices, plus expired ones (muted, so the owner learns why) until cleared. */
  list(onlineIds: ReadonlySet<string> = new Set()): RemoteDeviceView[] {
    return [...this.devices.values()]
      .filter(d => d.revokedAt === null || (d.revokedReason === 'expired' && !d.dismissed))
      .sort((a, b) => (Number(a.revokedAt !== null) - Number(b.revokedAt !== null)) || b.lastSeenAt - a.lastSeenAt)
      .map(d => ({ id: d.id, name: d.name, createdAt: d.createdAt, lastSeenAt: d.lastSeenAt, online: onlineIds.has(d.id), expired: d.revokedAt !== null }));
  }

  /** Clear an expired row from the list. The record stays (see `dismissed`). False when it is not a listed expired row. */
  dismissExpired(deviceId: string): boolean {
    const device = this.devices.get(deviceId);
    if (!device || device.revokedReason !== 'expired' || device.revokedAt === null || device.dismissed) return false;
    device.dismissed = true;
    this.save();
    return true;
  }

  /** Every device loses access — what a password change means. */
  revokeAll(now = Date.now()): void {
    for (const d of this.devices.values()) if (d.revokedAt === null) { d.revokedAt = now; d.revokedReason = null; }
    this.save();
  }
}
