// Key storage for the mesh (design 5.1 "Keys"): one sealed file per device holding the identity, every set
// secret generation, and the receiver's save counter.
//
// TWO LAYERS, so the OS part is a seam:
//  * SecretSealer: turns bytes into bytes only this user's OS login can open. Implementations:
//      - safeStorageSealer(): Electron's safeStorage (desktop) or the headless shim (Android). REFUSES when the
//        OS offers no real secret store. NEVER falls back to plaintext: that choice belongs to the product
//        owner (design 5.1, round-15 P-3) and the default answer is "refuse".
//      - insecureTestSealer(): plaintext, usable ONLY in mesh test mode, named so nobody mistakes it.
//  * MeshKeyStore: the file `<userData>/mesh/keys.bin` (written 0600 from its first byte, atomically, fsynced).
//
// ANDROID HOST CONTRACT (nothing is implemented in Kotlin here). The phone runs this same code through the headless
// boot, whose `safeStorage` stand-in (headless/electron-headless.ts) is keyed by a secret the Kotlin app keeps in
// the Android Keystore. For the mesh to start on a phone that stand-in must answer, truthfully:
//    isEncryptionAvailable() -> true only when the Keystore key really exists
//    getSelectedStorageBackend() -> 'android_keystore' ONLY when the Keystore was really used ('ios_keychain' is the
//                                   iPhone host's equal: the key is in the iOS Keychain), anything else
//                                   (for example the plain-preferences fallback in PairedDeviceStore.kt:50-52) must
//                                   be reported as 'basic_text' so the mesh refuses to start.
// If the host cannot say, it must say 'unknown'; this module treats 'unknown' as refusal.
// If the Keystore key that wrapped the secret was lost or invalidated the host says 'key_lost' (and may still hand over a fresh key for
// the older features); the mesh refuses with 'key-lost' so the device can say it needs to pair again. Kotlin side: app/.../SecretVault.kt.
//
// NOTHING IN THIS FILE LOGS. Identity, secrets and counters are returned to the caller and never printed
// (an ast-grep/lint rule and tests/no-secret-logging pin the whole mesh folder).
import fs from 'fs';
import path from 'path';
import { asArray, asBytes, asMap, asText, asUint, decode, encode, onlyKeys } from './crypto/cbor';
import { LABEL } from './crypto/bytes';
import { generateIdentity, parseIdentity, serializeIdentity, type DeviceIdentity } from './crypto/identity';
import { readFileIfExists, syncDir, writeFileDurable } from './fs-durable';
import { OFFICIAL_BUILD } from '../official-build';

// 'key-file' (super-host only, superhost-sealer.ts): the key sits in a file only this user's account can open, for an unattended box with no OS password keeper.
export type KeyStoreKind = 'os-secret-store' | 'insecure-test-file' | 'key-file';
export interface SecretSealer {
  readonly kind: KeyStoreKind;
  seal(plain: Buffer): Buffer;
  open(sealed: Buffer): Buffer;
}

export type KeyStoreRefusal =
  | 'no-secret-store' // Linux basic_text / unknown: the OS keeps no real secret
  | 'key-lost' // the phone's Keystore key is gone or invalidated: the sealed keys can never open again; the device must pair again (never mint a new identity silently)
  | 'unavailable' // safeStorage says it cannot encrypt right now
  | 'wrong-kind' // a file sealed by the other kind of sealer
  | 'corrupt' // not a mesh key file, or it failed to open
  | 'not-test-mode'; // the insecure sealer was asked for outside test mode
export class MeshKeyStoreRefused extends Error {
  constructor(readonly code: KeyStoreRefusal) {
    super(`mesh key store refused: ${code}`);
    this.name = 'MeshKeyStoreRefused';
  }
}

/** The part of Electron's safeStorage the mesh needs (the headless stand-in provides the same). */
export interface SafeStorageLike {
  isEncryptionAvailable(): boolean;
  encryptString(plain: string): Buffer;
  decryptString(sealed: Buffer): string;
  getSelectedStorageBackend?: () => string;
}

/** Backends that keep the secret in plain text or unknown places. Linux names; macOS/Windows do not report one. */
const REFUSED_BACKENDS = new Set(['basic_text', 'unknown']);

export function safeStorageSealer(ss: SafeStorageLike, platform: NodeJS.Platform = process.platform): SecretSealer {
  if (!ss.isEncryptionAvailable()) throw new MeshKeyStoreRefused('unavailable');
  const backend = ss.getSelectedStorageBackend?.();
  // WHY before the other checks and a separate code: a lost Keystore key is not "this phone has no secret store", it is "this phone HAD an identity and
  // lost the key to it". Refusing loudly (and creating nothing) keeps the old keys.bin for the pair-again flow instead of replacing the identity quietly.
  if (backend === 'key_lost') throw new MeshKeyStoreRefused('key-lost');
  // WHY: on Linux a missing answer is treated like 'unknown'. Electron falls back to a hard-coded password
  // (basic_text) there, which is plaintext in all but name.
  // WHY 'android' too (review finding 10): Node on the phone reports that platform, and a missing answer there must refuse like on Linux.
  if ((backend !== undefined && REFUSED_BACKENDS.has(backend)) || (backend === undefined && (platform === 'linux' || (platform as string) === 'android'))) {
    throw new MeshKeyStoreRefused('no-secret-store');
  }
  return {
    kind: 'os-secret-store',
    // safeStorage seals strings, so bytes travel as base64.
    seal: (plain) => ss.encryptString(plain.toString('base64')),
    open: (sealed) => Buffer.from(ss.decryptString(sealed), 'base64'),
  };
}

/** INSECURE: keeps keys in plain text. Only for a test rig whose homes are throwaway. Refuses outside test mode. */
export function insecureTestSealer(o: { testMode: boolean }): SecretSealer {
  // WHY the build stamp as well (review finding 9/10): `testMode` comes from environment variables, which a headless (phone-path) boot
  // cannot rule out; OFFICIAL_BUILD is rewritten to true by both release workflows, so no release can ever hold keys in plain text.
  if (!o.testMode || OFFICIAL_BUILD) throw new MeshKeyStoreRefused('not-test-mode');
  return { kind: 'insecure-test-file', seal: (p) => Buffer.from(p), open: (s) => Buffer.from(s) };
}

export interface MeshKeys {
  identity: DeviceIdentity;
  /** generation -> 32-byte set secret. Empty until the device is in a set. */
  secrets: Map<number, Buffer>;
  /** The set this device belongs to (room name), or null before it is in one. */
  setId: Buffer | null;
  /** Highest receiver-state save number this device has written (rollback tripwire; see link.ts). */
  receiverSaves: number;
  /** label -> the signed generation statement that says what the secret is for (crypto/generation.ts). Absent for a secret received without one. */
  stmts?: Map<number, Buffer>;
}

const MAGIC = Buffer.from('YCMK');
const KIND_BYTE: Record<KeyStoreKind, number> = { 'os-secret-store': 1, 'insecure-test-file': 0, 'key-file': 2 };

/** Which kind of sealer wrote the key file in this folder, or null when there is no key file yet. Reads one byte; opens nothing. WHY: the super-host picks (and may switch) its sealer by what already protects its keys. */
export async function storedKeyKind(meshDir: string): Promise<KeyStoreKind | null> {
  const raw = await readFileIfExists(path.join(meshDir, 'keys.bin'));
  if (!raw) return null;
  if (raw.length < MAGIC.length + 1 || !raw.subarray(0, MAGIC.length).equals(MAGIC)) throw new MeshKeyStoreRefused('corrupt');
  const kind = (Object.keys(KIND_BYTE) as KeyStoreKind[]).find((k) => KIND_BYTE[k] === raw[MAGIC.length]);
  if (!kind) throw new MeshKeyStoreRefused('corrupt');
  return kind;
}
const BLOB_LABEL = LABEL + 'keys-file';

function encodeKeys(k: MeshKeys): Buffer {
  return encode({
    v: 1,
    // WHY the label inside: a sealed blob carries its own purpose so it cannot be swapped for another sealed blob
    // the same OS key made (design 5.1, T5 finding 17).
    label: BLOB_LABEL,
    identity: serializeIdentity(k.identity),
    setId: k.setId,
    secrets: [...k.secrets.entries()].sort((a, b) => a[0] - b[0]).map(([g, s]) => ({ g, s, m: k.stmts?.get(g) ?? null })),
    saves: k.receiverSaves,
  });
}
function decodeKeys(plain: Buffer): MeshKeys {
  const m = asMap(decode(plain), 'keys');
  onlyKeys(m, ['v', 'label', 'identity', 'setId', 'secrets', 'saves'], 'keys');
  if (asUint(m.v, 'v') !== 1 || asText(m.label, 'label') !== BLOB_LABEL) throw new MeshKeyStoreRefused('corrupt');
  const secrets = new Map<number, Buffer>();
  const stmts = new Map<number, Buffer>();
  // 256: a set that has lived through many removals (and a few takeovers) keeps every secret, so older frames stay readable.
  for (const e of asArray(m.secrets, 'secrets', 256)) {
    const em = asMap(e, 'secret');
    const g = asUint(em.g, 'g', 0xffffffff);
    secrets.set(g, asBytes(em.s, 's', 32));
    if (em.m !== null && em.m !== undefined) stmts.set(g, asBytes(em.m, 'm'));
  }
  return { identity: parseIdentity(asBytes(m.identity, 'identity')), setId: m.setId === null ? null : asBytes(m.setId, 'setId', 32), secrets, stmts, receiverSaves: asUint(m.saves, 'saves') };
}

export class MeshKeyStore {
  readonly file: string;
  #queue: Promise<unknown> = Promise.resolve();
  #cache: MeshKeys | null = null;
  constructor(meshDir: string, private readonly sealer: SecretSealer) {
    this.file = path.join(meshDir, 'keys.bin');
  }
  get kind(): KeyStoreKind {
    return this.sealer.kind;
  }

  /** The stored keys, or null when none exist yet (first enable). Never creates anything. */
  async load(): Promise<MeshKeys | null> {
    if (this.#cache) return this.#cache;
    const raw = await readFileIfExists(this.file);
    if (!raw) return null;
    if (raw.length < MAGIC.length + 1 || !raw.subarray(0, MAGIC.length).equals(MAGIC)) throw new MeshKeyStoreRefused('corrupt');
    if (raw[MAGIC.length] !== KIND_BYTE[this.sealer.kind]) throw new MeshKeyStoreRefused('wrong-kind');
    try {
      this.#cache = decodeKeys(this.sealer.open(raw.subarray(MAGIC.length + 1)));
    } catch (e) {
      if (e instanceof MeshKeyStoreRefused) throw e;
      throw new MeshKeyStoreRefused('corrupt'); // never include the underlying error: it could echo bytes
    }
    return this.#cache;
  }

  /** Forget the cached copy so the next load() reads the file again. WHY: a set switch replaces keys.bin by an atomic rename outside this class (join-sets.ts), which this cache cannot see. */
  forget(): void {
    this.#cache = null;
  }

  /** Replace the key file by another file (an atomic rename) INSIDE this store's own write queue, then forget the cache. WHY (a set switch, join-sets.ts): a write that was already
   *  queued against the old keys finishes first and is then replaced, and every later update reads the NEW file, so an old set's secrets can never be written over the new set's. */
  adoptFile(source: string, beforeRename?: (liveFile: string) => Promise<void>): Promise<void> {
    const run = async (): Promise<void> => {
      // WHY inside the queue (review S6): a copy of the live key file taken outside it could miss an update that was queued meanwhile; here every earlier update has finished and none can start until the rename is done
      if (beforeRename) await beforeRename(this.file);
      await fs.promises.rename(source, this.file);
      await syncDir(path.dirname(this.file));
      this.#cache = null;
    };
    const p = this.#queue.then(run, run);
    this.#queue = p.catch(() => undefined); /* benign: p itself is returned, so its caller gets the failure; this copy only keeps one failed rename from blocking the queue */
    return p;
  }

  /** Seal keys that were opened by ANOTHER sealer with this store's sealer (the super-host moving between the OS keeper and its key file). Queued like every write. */
  adopt(k: MeshKeys): Promise<void> {
    const run = (): Promise<void> => this.write(k);
    const p = this.#queue.then(run, run);
    this.#queue = p.catch(() => undefined); /* benign: p itself is returned, so its caller gets the failure */
    return p;
  }

  /** Identity is created on FIRST ENABLE and kept; later calls return what is stored. */
  async loadOrCreate(): Promise<MeshKeys> {
    const have = await this.load();
    if (have) return have;
    const fresh: MeshKeys = { identity: generateIdentity(), secrets: new Map(), setId: null, receiverSaves: 0 };
    await this.write(fresh);
    return fresh;
  }

  /** Change the stored keys. Writes are queued so two callers cannot interleave; the file is replaced durably. */
  update(mutate: (k: MeshKeys) => void): Promise<MeshKeys> {
    const run = async (): Promise<MeshKeys> => {
      const cur = await this.loadOrCreate();
      const next: MeshKeys = { ...cur, secrets: new Map(cur.secrets), stmts: new Map(cur.stmts ?? []) };
      mutate(next);
      await this.write(next);
      return next;
    };
    const p = this.#queue.then(run, run);
    this.#queue = p.catch(() => undefined); /* benign: p itself is returned, so its caller gets the failure; this copy only keeps one failed write from blocking the queue */
    return p;
  }

  private async write(k: MeshKeys): Promise<void> {
    const body = Buffer.concat([MAGIC, Buffer.from([KIND_BYTE[this.sealer.kind]]), this.sealer.seal(encodeKeys(k))]);
    await writeFileDurable(this.file, body, 0o600);
    this.#cache = k;
  }
}
