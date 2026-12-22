// Downloads the pinned Office add-on (AGPL, kept apart from the MIT app) into office-addon/ (dev),
// or with --release every pinned arch for this OS into office-build/<platform>-<arch>/.
// It ships inside the installer, so this runs at build time, not first use.
import { createHash } from 'node:crypto';
import { mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const DESKTOP = path.resolve(here, '..');
const DEST = path.join(DESKTOP, 'office-addon');
// One build machine can make installers for two arches (Mac), each needing its own converter.
const RELEASE_DIR = path.join(DESKTOP, 'office-build');

// WHY Node's own platform and arch names (darwin, win32, x64, arm64): they are exactly what
// electron-builder's ${platform} and ${arch} expand to, so the pin's keys, the add-on's
// tarball names and the installer's resource folder all spell a platform the same way.
export function platformKey(platform = process.platform, arch = process.arch) {
  return ['linux', 'darwin', 'win32'].includes(platform) ? `${platform}-${arch}` : null;
}

/** On Windows use System32 tar: Git's GNU tar on PATH reads `C:\...` as a remote host. */
export function tarCommand(platform = process.platform, env = process.env) {
  if (platform !== 'win32') return 'tar';
  return path.win32.join(env.SystemRoot || env.windir || 'C:\\Windows', 'System32', 'tar.exe');
}

/** Where a release build puts `key`'s add-on (what electron-builder.yml's extraResources reads). */
export function releaseDest(key, root = RELEASE_DIR) {
  return path.join(root, key);
}

/** The pinned platforms a release build on `platform` installs: every arch pinned for this OS.
 *  WHY not just this machine's arch: see RELEASE_DIR. */
export function releaseKeys(pin, platform = process.platform) {
  return Object.keys(pin.platforms).filter((k) => k.startsWith(`${platform}-`)).sort();
}

export function planFetch(pin, manifest, key) {
  const entry = key && pin.platforms[key];
  if (!entry) return { action: 'unsupported' };
  if (manifest && manifest.version === pin.version) return { action: 'skip' };
  return { action: 'download', url: entry.url, sha256: entry.sha256 };
}

// 'ok' and 'unsupported' exit 0 (a platform with no bundle ships without Office). 'network-failed'
// fails only with --required. Checksum and extraction errors always throw.
export function exitCodeFor(status, required) {
  if (status === 'ok' || status === 'unsupported') return 0;
  return required ? 1 : 0;
}

const STALE_STAGING_MS = 60 * 60 * 1000; // 1 hour

// Sweeps staging folders left by killed runs, only when their pid is dead or they are old: two
// fetches can run at once.
export async function sweepStaleStaging(dest) {
  const dir = path.dirname(dest);
  const prefix = `${path.basename(dest)}.staging-`;
  let entries;
  try {
    entries = await readdir(dir);
  } catch {
    return; // dest's parent doesn't exist yet (fresh checkout) — nothing to sweep
  }
  for (const name of entries) {
    if (!name.startsWith(prefix)) continue;
    const full = path.join(dir, name);
    const pid = Number(name.slice(prefix.length));
    let stale = !Number.isInteger(pid);
    if (!stale) {
      try {
        process.kill(pid, 0);
      } catch (e) {
        if (e.code === 'ESRCH') stale = true; // no process has this pid — the run that made it is gone
      }
    }
    if (!stale) {
      const st = await stat(full).catch(() => null);
      if (!st || Date.now() - st.mtimeMs > STALE_STAGING_MS) stale = true;
    }
    if (stale) await rm(full, { recursive: true, force: true });
  }
}

// Extract to a staging folder, verify, then swap, so a failure leaves DEST whole or absent.
export async function stageAndReplace({ dest, pin, extract }) {
  await sweepStaleStaging(dest);
  const staging = `${dest}.staging-${process.pid}`;
  await rm(staging, { recursive: true, force: true });
  await mkdir(staging, { recursive: true });
  try {
    await extract(staging);
    const manifest = await readFile(path.join(staging, 'manifest.json'), 'utf8').then(JSON.parse, () => null);
    if (!manifest || manifest.version !== pin.version) {
      throw new Error(`office add-on staged bundle missing manifest.json or wrong version (expected ${pin.version})`);
    }
    await rm(dest, { recursive: true, force: true });
    await rename(staging, dest);
  } catch (e) {
    await rm(staging, { recursive: true, force: true });
    throw e;
  }
}

// Installs `key`'s pinned bundle into `dest` (skipping it when the right version is there).
async function install(pin, key, dest) {
  const manifest = await readFile(path.join(dest, 'manifest.json'), 'utf8').then(JSON.parse, () => null);
  const plan = planFetch(pin, manifest, key);
  const where = path.relative(DESKTOP, dest);

  if (plan.action === 'skip') {
    console.log(`office add-on ${pin.version} (${key}) present in ${where}/`);
    return 'ok';
  }
  if (plan.action === 'unsupported') {
    console.log(`office add-on: no bundle for ${key} — Office will say it is not available`);
    return 'unsupported';
  }

  // Only the offline case is returned as a status, for the --required gate.
  let buf;
  try {
    const res = await fetch(plan.url);
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    buf = Buffer.from(await res.arrayBuffer());
  } catch (e) {
    console.log(`office add-on: download of ${key} failed (${e.message}) — Office will say it is not available`);
    return 'network-failed';
  }

  const got = createHash('sha256').update(buf).digest('hex');
  if (got !== plan.sha256) throw new Error(`office add-on ${key} checksum mismatch: expected ${plan.sha256}, got ${got}`);

  // WHY the key in the temp name: a release build fetches two bundles one after the other.
  const tgz = path.join(os.tmpdir(), `youcoded-office-${pin.version}-${key}-${process.pid}.tar.gz`);
  await writeFile(tgz, buf);
  try {
    await mkdir(path.dirname(dest), { recursive: true });
    await stageAndReplace({
      dest,
      pin,
      extract: (stagingDir) => promisify(execFile)(tarCommand(), ['-xzf', tgz, '-C', stagingDir]),
    });
  } finally {
    await rm(tgz, { force: true });
  }
  console.log(`office add-on ${pin.version} (${key}) installed in ${where}/`);
  return 'ok';
}

async function main({ required, release }) {
  const pin = JSON.parse(await readFile(path.join(DESKTOP, 'office-pin.json'), 'utf8'));
  if (!release) return install(pin, platformKey(), DEST);
  const keys = releaseKeys(pin);
  if (keys.length === 0) {
    console.log(`office add-on: no bundle pinned for ${process.platform} — this build ships without Office`);
    return 'unsupported';
  }
  // WHY one at a time, worst status wins: a release must not ship one arch with Office and
  // quietly drop it from the other.
  let status = 'ok';
  for (const key of keys) {
    const s = await install(pin, key, releaseDest(key));
    if (s !== 'ok') status = s;
  }
  return status;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  // --required on `build` only, so starting the app offline still works.
  const required = process.argv.includes('--required');
  const release = process.argv.includes('--release');
  main({ required, release })
    .then((status) => process.exit(exitCodeFor(status, required)))
    .catch((e) => { console.error(e.message); process.exit(1); });
}
