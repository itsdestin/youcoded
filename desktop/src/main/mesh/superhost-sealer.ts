// How a SUPER-HOST protects its Mesh keys (Destin's decision, 2026-12-19, replacing "refuse without an OS keeper").
//
// ORDER: (1) the OS password keeper when it is there and unlocked; (2) otherwise a key file that only this user's account can open
// (0600, in the app's own data folder). WHY a file is acceptable: an unattended machine has nobody to unlock a keeper at boot, and the
// standard for such machines is exactly this (an SSH private key is a 0600 file the same way). Anyone who can read this user's files
// already owns that user's whole account; the file is NOT a weaker door than the account itself.
//
// WHERE: `<userData>/mesh/super-host.key`, next to group.bin. That folder is the Mesh's own private folder: it is not a chat folder, is
// not a synced space, is not in the cloud backup lane, and nothing here ever logs the key or its bytes (tests pin each of these).
//
// SWITCHING (the file is only a fallback, never a downgrade of something already better):
//   * no keys yet            -> keeper if usable, else the file (created now).
//   * sealed by the file     -> if the keeper is usable now, move the keys under the keeper and delete the file (the desktop session unlocked); else stay.
//   * sealed by the keeper   -> keeper must be usable; when it is locked or gone the keys cannot open, so this REFUSES as 'unavailable' (retryable)
//                               and never makes a new identity. WHY not copying the keys to the file while unlocked: that would leave a second
//                               copy of the secret lying around for a keeper that is meant to hold it.
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { MeshKeyStore, MeshKeyStoreRefused, storedKeyKind, type SecretSealer } from './keystore';
import { readFileIfExists } from './fs-durable';

export const SUPER_HOST_KEY_FILE = 'super-host.key';
const KEY_BYTES = 32;

const making = new Map<string, Promise<unknown>>();

/** Read the key file (tightening loose permissions), or create it when `create` and it does not exist. Never overwrites a real key file.
 *  WHY (review): the key is written to a temp file (0600, flushed) and put in place with a no-replace link, so a crash can never leave an empty or half-written key file under the real name.
 *  A 0-byte file (left by an older build that crashed mid-write) holds no key, so when keys are not sealed under it (`create`) it counts as absent. */
async function readOrMakeKey(file: string, create: boolean): Promise<Buffer | null> {
  // two starts in one process (one temp name per process) take turns
  const run = (making.get(file) ?? Promise.resolve()).catch(() => undefined /* benign: the other start's own error is its own */).then(() => readOrMakeNow(file, create));
  making.set(file, run);
  try { return await run; } finally { if (making.get(file) === run) making.delete(file); }
}

async function readOrMakeNow(file: string, create: boolean): Promise<Buffer | null> {
  const have = await readFileIfExists(file);
  if (have && !(have.length === 0 && create)) {
    if (have.length !== KEY_BYTES) throw new MeshKeyStoreRefused('corrupt');
    // WHY chmod, not refuse: a copy or restore that widened the permissions must not leave the key readable by other accounts; fixing it keeps an unattended box starting.
    await fs.promises.chmod(file, 0o600);
    return have;
  }
  if (!create) return null;
  return makeKeyFile(file, have !== undefined);
}

async function makeKeyFile(file: string, replaceEmpty: boolean): Promise<Buffer> {
  await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const key = crypto.randomBytes(KEY_BYTES);
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.promises.rm(tmp, { force: true });
  let h: fs.promises.FileHandle | undefined;
  try {
    h = await fs.promises.open(tmp, 'wx', 0o600); // mode 0600 from the file's first moment
    await h.writeFile(key);
    await h.sync();
    await h.close(); h = undefined;
    if (replaceEmpty) await fs.promises.unlink(file).catch(() => undefined /* benign: already gone */);
    try { await fs.promises.link(tmp, file); } // fails if another start put a key there a moment ago: two starts can never replace each other's key
    catch (e) { if ((e as NodeJS.ErrnoException).code === 'EEXIST') return (await readOrMakeNow(file, false)) as Buffer; throw e; }
    const dir = await fs.promises.open(path.dirname(file), 'r');
    try { await dir.sync(); } finally { await dir.close(); }
    return key;
  } finally {
    await h?.close();
    await fs.promises.rm(tmp, { force: true });
  }
}

/** AES-256-GCM with the key held in memory. Layout: 12-byte nonce, 16-byte tag, ciphertext. */
function keyFileSealer(key: Buffer): SecretSealer {
  return {
    kind: 'key-file',
    seal: (plain) => {
      const iv = crypto.randomBytes(12);
      const c = crypto.createCipheriv('aes-256-gcm', key, iv);
      const body = Buffer.concat([c.update(plain), c.final()]);
      return Buffer.concat([iv, c.getAuthTag(), body]);
    },
    open: (sealed) => {
      const d = crypto.createDecipheriv('aes-256-gcm', key, sealed.subarray(0, 12));
      d.setAuthTag(sealed.subarray(12, 28));
      return Buffer.concat([d.update(sealed.subarray(28)), d.final()]);
    },
  };
}

export interface ChosenSealer { sealer: SecretSealer; store: 'keeper' | 'file'; moved: 'to-keeper' | 'to-file' | null }

/** The key file's sealer, making the file when there is none. */
export async function superHostFileSealer(userData: string): Promise<SecretSealer> {
  return keyFileSealer((await readOrMakeKey(path.join(userData, 'mesh', SUPER_HOST_KEY_FILE), true)) as Buffer);
}

/** Pick the super-host's sealer (see the header for the order). `openKeeper` throws MeshKeyStoreRefused when the keeper is missing or locked. */
export async function chooseSuperHostSealer(i: { userData: string; openKeeper: () => SecretSealer; /** must start after a restart with nobody signed in (mesh/boot-service.ts), when no keeper is open: the file, not the keeper */ preferFile?: boolean }): Promise<ChosenSealer> {
  const meshDir = path.join(i.userData, 'mesh');
  const keyFile = path.join(meshDir, SUPER_HOST_KEY_FILE);
  let keeper: SecretSealer | null = null;
  try { keeper = i.openKeeper(); }
  catch (e) {
    // a lost key is its own case (the device must pair again); everything else just means "no usable keeper right now"
    if (!(e instanceof MeshKeyStoreRefused) || e.code === 'key-lost') throw e;
  }
  const stored = await storedKeyKind(meshDir);
  if (stored === 'os-secret-store') {
    if (!keeper) throw new MeshKeyStoreRefused('unavailable');
    if (i.preferFile) {
      const keys = await new MeshKeyStore(meshDir, keeper).load();
      const file = await superHostFileSealer(i.userData);
      if (keys) await new MeshKeyStore(meshDir, file).adopt(keys);
      return { sealer: file, store: 'file', moved: 'to-file' };
    }
    return { sealer: keeper, store: 'keeper', moved: null };
  }
  if (stored === 'insecure-test-file') throw new MeshKeyStoreRefused('wrong-kind');
  if (stored === null) {
    if (keeper && !i.preferFile) return { sealer: keeper, store: 'keeper', moved: null };
    return { sealer: keyFileSealer((await readOrMakeKey(keyFile, true)) as Buffer), store: 'file', moved: null };
  }
  // sealed by the key file
  const key = await readOrMakeKey(keyFile, false);
  if (!key) throw new MeshKeyStoreRefused('corrupt'); // keys sealed by a file that is gone: they can never open; never a silent new identity
  const file = keyFileSealer(key);
  if (!keeper || i.preferFile) return { sealer: file, store: 'file', moved: null };
  const keys = await new MeshKeyStore(meshDir, file).load();
  if (keys) await new MeshKeyStore(meshDir, keeper).adopt(keys);
  // only after the keeper holds the keys is the file removed
  await fs.promises.unlink(keyFile);
  return { sealer: keeper, store: 'keeper', moved: 'to-keeper' };
}
