// The super-host's own copy of YouCoded (owner, 2026-12-19): EVERY windowless super-host runs from an AppImage that lives at ~/.local/bin/YouCoded.AppImage
// and is extracted beside the super-host's data, so it can replace itself without root and without the package manager.
//   * setup run FROM an AppImage: that file is copied to ~/.local/bin;
//   * setup run from a package (deb, rpm, pacman): the matching official AppImage is downloaded from our releases and checked with the SAME signature and hash
//     check the app's updater uses (update-manifest-verify.ts, the embedded public key). The package copy stays the person's normal app and is not touched.
// The unit starts the EXTRACTED copy (not the AppImage) because the AppImage's own launcher script puts `--no-sandbox` in front of our arguments on boxes without
// user namespaces, which makes the app's binary refuse to start as plain Node. Before every start a small script re-extracts when the AppImage file is newer than the
// extracted copy, which is how an update (a new file renamed over the old one) takes effect after the restart.
//
// Plain Node only: runs from the command line (no Electron app, no window).
import fs from 'fs';
import https from 'https';
import path from 'path';
import { createUpdateInstaller, UpdateInstallError } from '../update-installer';
import { verifyDownloadedUpdate } from '../update-manifest-verify';
import { readAssets, readReleaseStatus, selectRelease } from '../update-release-status';
import { UPDATE_SIGNING_PUBLIC_KEY_PEM } from '../update-signing-key';

export const APPIMAGE_FILE = 'YouCoded.AppImage';

export interface AppImageLayout {
  /** The AppImage the unit's updates replace (a stable path). */
  target: string;
  /** The extracted copy the unit runs. */
  appDir: string;
  /** The program that runs the launcher as plain Node (the extracted binary). */
  exec: string;
  /** The launcher inside the extracted app.asar. */
  launcher: string;
  /** The re-extract script run before every start. */
  preStart: string;
}
export function appImageLayout(home: string, userData: string): AppImageLayout {
  const appDir = path.join(userData, 'app');
  return {
    target: path.join(home, '.local', 'bin', APPIMAGE_FILE), appDir, exec: path.join(appDir, 'youcoded'),
    launcher: path.join(appDir, 'resources', 'app.asar', 'dist', 'main', 'headless', 'superhost-main.js'), preStart: path.join(userData, 'pre-start.sh'),
  };
}

/** FIXED text: the paths arrive as arguments, never spliced in, so a space or a quote in one cannot change what runs. */
export const PRE_START_SCRIPT = `#!/bin/sh
# Runs before every start of the super-host (and once at setup). $1 = the AppImage file, $2 = the folder for the extracted copy.
# Extracts when there is no copy yet, or when the AppImage is newer than the copy (an update replaced it). Nothing here needs FUSE or root.
set -e
a="$1"; d="$2"
if [ -x "$d/youcoded" ] && [ ! "$a" -nt "$d/.from-appimage" ]; then exit 0; fi
w="$d.new"
rm -rf "$w"; mkdir -p "$w"
cd "$w"
"$a" --appimage-extract >/dev/null
rm -rf "$d"
mv "$w/squashfs-root" "$d"
touch "$d/.from-appimage"
rmdir "$w"
`;

export async function writePreStart(file: string): Promise<void> {
  await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.tmp`;
  await fs.promises.writeFile(tmp, PRE_START_SCRIPT, { mode: 0o755 });
  await fs.promises.rename(tmp, file);
}

/** Copy an AppImage to the stable path (a temp file in the same folder, then one rename, so a start never sees half a file). Copying a file onto itself does nothing. */
export async function installAppImageFile(src: string, target: string): Promise<void> {
  const same = await Promise.all([fs.promises.realpath(src), fs.promises.realpath(target).catch(() => '')]).then(([a, b]) => a === b);
  if (same) return;
  await fs.promises.mkdir(path.dirname(target), { recursive: true });
  const tmp = `${target}.${process.pid}.tmp`;
  await fs.promises.copyFile(src, tmp);
  await fs.promises.chmod(tmp, 0o755);
  await fs.promises.rename(tmp, target);
}

// ---- the official AppImage, from our releases ----

export interface AppImageSourceDeps {
  arch: string;
  /** The running app's version: only used to decide whether the beta channel is wanted (a beta runs beta). */
  currentVersion: string;
  getJson(url: string): Promise<unknown>;
  fetchBuffer(url: string, maxBytes: number): Promise<Buffer>;
  /** Download one release file to a folder; resolves to its path. */
  download(url: string, destDir: string): Promise<string>;
  publicKeyPem?: string;
  say(line: string): void;
}

export type DownloadFailure = 'unsupported-arch' | 'no-release' | 'network' | 'bad-signature' | 'bad-file';
export class AppImageDownloadError extends Error { constructor(readonly why: DownloadFailure) { super(`appimage download: ${why}`); } }

/** The newest official x64 AppImage, downloaded and verified. Throws AppImageDownloadError (a named reason, never a raw message). */
export async function downloadOfficialAppImage(d: AppImageSourceDeps, destDir: string): Promise<{ file: string; version: string }> {
  // WHY refused here and not later: there is no ARM AppImage in our releases yet, and the x64 one would download fine and then not run
  if (d.arch !== 'x64') throw new AppImageDownloadError('unsupported-arch');
  let list: unknown;
  try { list = await d.getJson('https://api.github.com/repos/itsdestin/youcoded/releases?per_page=20'); } catch { throw new AppImageDownloadError('network'); }
  const release = selectRelease(list, { includePrereleases: /-/.test(d.currentVersion), platform: 'linux', arch: d.arch, linuxKind: 'appimage' });
  if (!release) throw new AppImageDownloadError('no-release');
  const st = readReleaseStatus(release, '0.0.0', 'linux', d.arch, 'appimage');
  const asset = readAssets(release).find((a) => a.name.endsWith('.AppImage'));
  if (!st || !asset || !st.manifest_url || !st.signature_url || !st.tag) throw new AppImageDownloadError('no-release');
  let file: string;
  try { file = await d.download(asset.browser_download_url, destDir); } catch { throw new AppImageDownloadError('network'); }
  let manifestBytes: Buffer; let signatureBytes: Buffer;
  try { [manifestBytes, signatureBytes] = await Promise.all([d.fetchBuffer(st.manifest_url, 1024 * 1024), d.fetchBuffer(st.signature_url, 8 * 1024)]); }
  catch { await fs.promises.rm(file, { force: true }); throw new AppImageDownloadError('network'); }
  try {
    // currentVersion 0.0.0: nothing is running from this copy yet, so the "newer than running" rule is trivially met; the signature, tag, size and hash checks are the real gate
    await verifyDownloadedUpdate({ filePath: file, fileName: path.basename(file), manifestBytes, signatureBytes, tag: st.tag, currentVersion: '0.0.0', publicKeyPem: d.publicKeyPem ?? UPDATE_SIGNING_PUBLIC_KEY_PEM });
  } catch (e) {
    await fs.promises.rm(file, { force: true });
    throw new AppImageDownloadError(e instanceof UpdateInstallError && e.code === 'signature-invalid' ? 'bad-signature' : 'bad-file');
  }
  return { file, version: st.latest };
}

/** The real network pieces. Small and plain; the update code's own downloader does the large file. */
export function realSourceDeps(over: { say: (l: string) => void }): Pick<AppImageSourceDeps, 'arch' | 'currentVersion' | 'getJson' | 'fetchBuffer' | 'download' | 'say'> {
  const buf = (url: string, max: number, hops = 0): Promise<Buffer> => new Promise((resolve, reject) => {
    const req = https.get(url, { headers: { 'User-Agent': 'YouCoded', Accept: 'application/vnd.github.v3+json' }, timeout: 15_000 }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode ?? 0) && res.headers.location && hops < 5) { res.resume(); buf(new URL(res.headers.location, url).toString(), max, hops + 1).then(resolve, reject); return; }
      if ((res.statusCode ?? 0) !== 200) { res.resume(); reject(new Error(`http ${res.statusCode}`)); return; }
      const chunks: Buffer[] = []; let n = 0;
      res.on('data', (c: Buffer) => { n += c.length; if (n > max) { req.destroy(); reject(new Error('too large')); } else chunks.push(c); });
      res.on('end', () => resolve(Buffer.concat(chunks))); res.on('error', reject);
    });
    req.on('error', reject); req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
  });
  return {
    arch: process.arch, currentVersion: '0.0.0', say: over.say,
    getJson: async (url) => JSON.parse((await buf(url, 4 * 1024 * 1024)).toString('utf8')),
    fetchBuffer: buf,
    download: async (url, destDir) => {
      await fs.promises.mkdir(destDir, { recursive: true, mode: 0o700 });
      const inst = createUpdateInstaller({ cacheDir: destDir, platform: 'linux', onProgress: () => undefined });
      return (await inst.startDownload(url)).filePath;
    },
  };
}

export const defaultDownloadDir = (userData: string): string => path.join(userData, 'download');
