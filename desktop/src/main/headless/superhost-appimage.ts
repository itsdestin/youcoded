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
import { parseReleaseManifest, verifyDownloadedUpdate, verifyManifestSignature } from '../update-manifest-verify';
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
  /** Written by that script when it put the previous AppImage back (its date, in seconds); `status` reads it. */
  rolledBack: string;
}
export function appImageLayout(home: string, userData: string): AppImageLayout {
  const appDir = path.join(userData, 'app');
  return {
    target: path.join(home, '.local', 'bin', APPIMAGE_FILE), appDir, exec: path.join(appDir, 'youcoded'),
    launcher: path.join(appDir, 'resources', 'app.asar', 'dist', 'main', 'headless', 'superhost-main.js'), preStart: path.join(userData, 'pre-start.sh'), rolledBack: `${appDir}.rolledback`,
  };
}

/** FIXED text: the paths arrive as arguments, never spliced in, so a space or a quote in one cannot change what runs. */
export const PRE_START_SCRIPT = `#!/bin/sh
# $1 = the AppImage file, $2 = the folder for the extracted copy, $3 = why it was called:
#   (nothing)  before every start of the super-host, and once by setup: unpack when there is no copy or the AppImage is newer
#   stopped    after every stop (systemd says how it ended): count the start only if it really FAILED
#   healthy    called by the super-host once it has stayed up two minutes
# Nothing here needs FUSE or root.
# WHY no "set -e" (review): the service restarts for ever, so a script that dies on a bad file would loop for ever. Instead:
#  * the new copy is unpacked BESIDE the old one and swapped in only when it worked; if it did not, the old copy keeps running;
#  * "$a.prev" is a second name (hard link) for the last AppImage that ran healthily; an update renames a new file over "$a" and leaves it behind;
#  * "$d.tries" counts failed starts in a row; before the start after the 3rd one, "$a.prev" is put back and a note left in "$d.rolledback" (status reads it).
# WHY failures and not starts (VM test): counting every start within two minutes put a good version back and barred it, just from stops, reboots and setup's own unpacking.
a="$1"; d="$2"; why="$3"
t="$d.tries"; note="$d.rolledback"; started="$d.started"; ready="$d.ready"; stopping="$d.stopping"; now=$(date +%s)
sum_of() { { sha256sum "$1" || shasum -a 256 "$1"; } 2>/dev/null | cut -c1-64; }
number() { n=""; if [ -f "$1" ]; then read n rest < "$1" || true; fi; case "$n" in ''|*[!0-9]*) n=0;; esac; echo "$n"; }
# WHY the failures name their file (not "is it newer than them"): a computer with no battery clock can jump in time, and a different file must still start from zero
this_file() { stat -c '%i.%s.%Y' "$a" 2>/dev/null || stat -f '%i.%z.%m' "$a" 2>/dev/null; }
failures() { n=""; of=""; if [ -f "$t" ]; then read n of < "$t" || true; fi; case "$n" in ''|*[!0-9]*) n=0;; esac; [ "$of" = "$1" ] || n=0; echo "$n"; }
# WHY the computer's running time and not the calendar: a clock that jumps (no battery, first network sync) must not make a build look proven or unproven
uptime_s() { u=""; if [ -r /proc/uptime ]; then read u x < /proc/uptime || true; fi; u=\${u%%.*}; case "$u" in ''|*[!0-9]*) u=$(date +%s);; esac; echo "$u"; }
# which file the extracted copy was made from
unpacked() { n=""; if [ -f "$d/.from-appimage" ]; then read n x < "$d/.from-appimage" || true; fi; echo "$n"; }
# WHY only this (review F1): a build is good once it SAID it was up and then ran two minutes from that moment; unpacking time and hangs count for nothing
proven() { s=$(number "$ready"); n=$(uptime_s); [ "$s" -gt 0 ] && [ $((n - s)) -ge 120 ]; }
keep_previous() { if [ -x "$d/youcoded" ] && [ "$(unpacked)" = "$(this_file)" ]; then ln -f "$a" "$a.prev" 2>/dev/null || cp -p "$a" "$a.prev" 2>/dev/null || true; fi; }
if [ "$why" = healthy ]; then rm -f "$t"; keep_previous; exit 0; fi
if [ "$why" = stopped ]; then
  if proven; then rm -f "$t"; keep_previous; exit 0; fi
  case "$EXIT_STATUS" in 3|4) exit 0;; esac                  # 3 refused on purpose, 4 the password keeper is locked: not this version's fault
  if [ "\${SERVICE_RESULT:-success}" = success ]; then
    # a stop, a reboot or a clean signal. The one failure that looks clean: it left by itself, saying all is well, before it was ever up
    if [ "$EXIT_CODE" != exited ] || [ "$EXIT_STATUS" != 0 ] || [ -f "$ready" ] || [ -f "$stopping" ]; then exit 0; fi
  elif [ "$EXIT_CODE" = killed ] && [ -f "$ready" ]; then
    case "$EXIT_STATUS" in TERM|KILL|INT|HUP) exit 0;; esac   # somebody ended a super-host that was up and working
  elif [ "$EXIT_CODE" = killed ] && [ -f "$stopping" ]; then exit 0   # asked to stop, then ended by force
  fi
  # the failure belongs to the file that was STARTED: an update may already have put a new one in place
  ran=""; if [ -f "$started" ]; then read x ran < "$started" || true; fi
  printf '%s %s\\n' $(($(failures "$ran") + 1)) "$ran" > "$t"
  exit 0
fi
rm -f "$ready" "$stopping"
printf '%s %s\\n' "$now" "$(this_file)" > "$started"
force=0
# a different file from the one that failed (an update, or setup run with a newer download) counts zero here, so it is never put back
if [ "$(failures "$(this_file)")" -ge 3 ] && [ -f "$a.prev" ] && [ ! "$a.prev" -ef "$a" ]; then
  echo "The newest version keeps failing at start-up: going back to the previous one." >&2
  # WHY the failed version is written down (review follow-up): the night update must not fetch the same bad version again; it skips any version at or below this one. Asked of the build that is failing (its own package.json); if it cannot answer, nothing is recorded.
  bad=$(ELECTRON_RUN_AS_NODE=1 "$d/youcoded" -e 'process.stdout.write(String(require(process.argv[1]).version))' "$d/resources/app.asar/package.json" 2>/dev/null) || bad=""
  case "$bad" in ''|*[!0-9A-Za-z.+-]*) bad="";; esac
  # WHY also its checksum: a build too broken to say its version must still be recognised, so the night update does not fetch it again. Taken now, while "$a" is still the failed file.
  sum=$(sum_of "$a")
  # WHY: the same bytes as the good copy are not a bad release (the computer's fault), so neither mark is written
  if [ -n "$sum" ] && [ "$sum" = "$(sum_of "$a.prev")" ]; then sum=""; bad=""; fi
  # WHY a second name, not a move: "$a.prev" stays, so there is never a moment with no known good copy
  if { ln -f "$a.prev" "$a.back" 2>/dev/null || cp -p "$a.prev" "$a.back"; } && mv -f "$a.back" "$a"; then [ -n "$bad" ] && printf '%s\\n' "$bad" > "$d.skip"; [ -n "$sum" ] && printf '%s\\n' "$sum" > "$d.skipsum"; force=1; printf '%s\\n' "$now" > "$note"; rm -f "$t"; fi
fi
# WHY the file's identity and not "is it newer": putting an older file back, or a clock that jumped, must still unpack
if [ "$force" = 0 ] && [ -x "$d/youcoded" ] && [ "$(unpacked)" = "$(this_file)" ]; then exit 0; fi
extract() {
  w="$d.new"; rm -rf "$w"; mkdir -p "$w" || return 1
  if ! ( cd "$w" && "$a" --appimage-extract >/dev/null 2>&1 ) || [ ! -x "$w/squashfs-root/youcoded" ]; then rm -rf "$w"; return 1; fi
  rm -rf "$d"; mv "$w/squashfs-root" "$d" || return 1
  this_file > "$d/.from-appimage"; rmdir "$w"
}
if extract; then exit 0; fi
echo "The new copy of YouCoded could not be unpacked." >&2
if [ -x "$d/youcoded" ]; then echo "Starting the copy that is already unpacked." >&2; exit 0; fi
if [ -f "$a.prev" ] && [ ! "$a.prev" -ef "$a" ]; then
  mv -f "$a.prev" "$a" && touch "$a" && printf '%s\\n' "$now" > "$note"
  if extract; then exit 0; fi
fi
exit 1
`;

/** The super-host says it is up (the start script treats a later outside kill as harmless), and after two minutes that this version is good. */
export async function reportUp(appDir: string): Promise<void> {
  // the computer's running time, the same number the start script compares it with
  const up = await fs.promises.readFile('/proc/uptime', 'utf8').then((t) => Math.floor(Number(t.split(' ')[0])), () => Math.floor(Date.now() / 1000) /* benign: not Linux; the script falls back the same way */);
  await fs.promises.writeFile(`${appDir}.ready`, `${up}\n`, { mode: 0o600 });
}
export const HEALTHY_AFTER_MS = 120_000;

/** The little of `process` this needs (a test gives its own). */
export interface StopSource { pid: number; once(sig: NodeJS.Signals, fn: () => void): unknown; listenerCount(sig: NodeJS.Signals): number; kill(pid: number, sig: NodeJS.Signals): unknown }

/** WHY: asked to stop while still starting, the super-host exits cleanly with 0, which to systemd looks like a broken build quitting by itself. A note of its own
 *  (never the "up" one: that would let an unproven build count as proven) tells the start script not to count it. Written at once because the process is on its way out. */
export function noteWhenAskedToStop(appDir: string, proc: StopSource = process): void {
  for (const sig of ['SIGTERM', 'SIGINT'] as const) {
    proc.once(sig, () => {
      try { fs.writeFileSync(`${appDir}.stopping`, 'asked to stop\n', { mode: 0o600 }); } catch { /* benign: the worst case is one stop counted as a failed start */ }
      if (proc.listenerCount(sig) === 0) proc.kill(proc.pid, sig); // nothing else is listening yet: end as we would have
    });
  }
}

/** The version the start script gave up on (written next to the extracted copy); the night update skips it and anything older. */
const skippedVersionFile = (userData: string): string => path.join(userData, 'app.skip');
export async function readSkippedVersion(userData: string): Promise<string | null> {
  const v = (await fs.promises.readFile(skippedVersionFile(userData), 'utf8').catch(() => '' /* benign: no file means nothing is skipped */)).trim();
  return v || null;
}

/** The checksum of the build the start script gave up on: the only mark when that build could not even say its version. */
export async function readSkippedChecksum(userData: string): Promise<string | null> {
  const v = (await fs.promises.readFile(path.join(userData, 'app.skipsum'), 'utf8').catch(() => '' /* benign: no file means nothing is skipped */)).trim();
  return v || null;
}

/** Has the kept AppImage run well? The start script then keeps it, under a second name, as the one to go back to. */
export async function keptIsProven(target: string): Promise<boolean> {
  const [a, b] = await Promise.all([target, `${target}.prev`].map((f) => fs.promises.stat(f).catch(() => null /* benign: no such file */)));
  return !!a && !!b && (a.ino === b.ino || (a.size === b.size && Math.floor(a.mtimeMs / 1000) === Math.floor(b.mtimeMs / 1000)));
}
/** Is there a DIFFERENT copy the start script could still put back? */
export async function canGoBack(target: string): Promise<boolean> {
  const there = await fs.promises.access(`${target}.prev`).then(() => true, () => false /* benign: none kept */);
  return there && !(await keptIsProven(target));
}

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
  /** The running app's version: decides whether the beta channel is wanted (a beta runs beta), and is the FLOOR for the download (a signed release older than this is refused). '0.0.0' = unknown, no floor. */
  currentVersion: string;
  /** Wait between retries (replaceable so tests do not wait). */
  sleep?(ms: number): Promise<void>;
  getJson(url: string): Promise<unknown>;
  fetchBuffer(url: string, maxBytes: number): Promise<Buffer>;
  /** Download one release file to a folder; resolves to its path. */
  download(url: string, destDir: string): Promise<string>;
  publicKeyPem?: string;
  say(line: string): void;
}

export type DownloadFailure = 'unsupported-arch' | 'no-release' | 'network' | 'bad-signature' | 'bad-file';
export class AppImageDownloadError extends Error { constructor(readonly why: DownloadFailure) { super(`appimage download: ${why}`); } }

const RELEASES = 'https://github.com/itsdestin/youcoded/releases';
const RETRY_WAITS_MS = [2_000, 6_000, 15_000];
/** WHY (rate limit): a few tries with growing waits. A missing file (http 404) is a real answer, so it is not retried. */
async function withRetry<T>(d: AppImageSourceDeps, fn: () => Promise<T>): Promise<T> {
  for (let i = 0; ; i++) {
    try { return await fn(); } catch (e) {
      if (i >= RETRY_WAITS_MS.length || (e instanceof Error && e.message === 'http 404')) throw e;
      await (d.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms))))(RETRY_WAITS_MS[i]);
    }
  }
}

async function verifyFile(d: AppImageSourceDeps, file: string, manifestBytes: Buffer, signatureBytes: Buffer, tag: string): Promise<void> {
  try {
    // WHY currentVersion 0.0.0 plus highestInstalledVersion (review): nothing runs from this copy yet, so "newer than running" is trivially met, but a signed OLDER release than the app the person is running
    // must not be installed (a first download with no floor could be fed an old vulnerable build). Equal to the running version is fine (the usual case: the installed app is the newest release).
    await verifyDownloadedUpdate({ filePath: file, fileName: path.basename(file), manifestBytes, signatureBytes, tag, currentVersion: '0.0.0', highestInstalledVersion: d.currentVersion === '0.0.0' ? null : d.currentVersion, publicKeyPem: d.publicKeyPem ?? UPDATE_SIGNING_PUBLIC_KEY_PEM });
  } catch (e) {
    await fs.promises.rm(file, { force: true });
    throw new AppImageDownloadError(e instanceof UpdateInstallError && e.code === 'signature-invalid' ? 'bad-signature' : 'bad-file');
  }
}

/** The usual way: the newest full release's signed manifest and AppImage by their plain download links, which GitHub does not count against its hourly limit on its listing service.
 *  Returns null when that route is not available (nothing found, a network failure), so the caller can use the listing instead. A bad signature is never "not available". */
async function downloadByDirectLinks(d: AppImageSourceDeps, destDir: string): Promise<{ file: string; version: string } | null> {
  let manifestBytes: Buffer; let signatureBytes: Buffer;
  try { [manifestBytes, signatureBytes] = await Promise.all([withRetry(d, () => d.fetchBuffer(`${RELEASES}/latest/download/youcoded-release.json`, 1024 * 1024)), withRetry(d, () => d.fetchBuffer(`${RELEASES}/latest/download/youcoded-release.json.sig`, 8 * 1024))]); }
  catch { return null; }
  if (!verifyManifestSignature(manifestBytes, signatureBytes, d.publicKeyPem ?? UPDATE_SIGNING_PUBLIC_KEY_PEM)) throw new AppImageDownloadError('bad-signature');
  let version: string; let name: string | undefined;
  try { const m = parseReleaseManifest(manifestBytes); version = m.version.replace(/^v/, ''); name = m.assets.find((a) => a.name.endsWith('.AppImage') && !/arm64|aarch64/i.test(a.name))?.name; } catch { throw new AppImageDownloadError('bad-file'); }
  if (!name) return null;
  const tag = `v${version}`;
  let file: string;
  try { file = await withRetry(d, () => d.download(`${RELEASES}/download/${tag}/${encodeURIComponent(name!)}`, destDir)); } catch { throw new AppImageDownloadError('network'); }
  await verifyFile(d, file, manifestBytes, signatureBytes, tag);
  return { file, version };
}

/** The newest official x64 AppImage, downloaded and verified. Throws AppImageDownloadError (a named reason, never a raw message). */
export async function downloadOfficialAppImage(d: AppImageSourceDeps, destDir: string): Promise<{ file: string; version: string }> {
  // WHY refused here and not later: there is no ARM AppImage in our releases yet, and the x64 one would download fine and then not run
  if (d.arch !== 'x64') throw new AppImageDownloadError('unsupported-arch');
  // a beta runs beta, and only the listing shows pre-releases; everyone else tries the plain links first
  if (!/-/.test(d.currentVersion)) { const direct = await downloadByDirectLinks(d, destDir); if (direct) return direct; }
  let list: unknown;
  try { list = await withRetry(d, () => d.getJson('https://api.github.com/repos/itsdestin/youcoded/releases?per_page=20')); } catch { throw new AppImageDownloadError('network'); }
  const release = selectRelease(list, { includePrereleases: /-/.test(d.currentVersion), platform: 'linux', arch: d.arch, linuxKind: 'appimage' });
  if (!release) throw new AppImageDownloadError('no-release');
  const st = readReleaseStatus(release, '0.0.0', 'linux', d.arch, 'appimage');
  const asset = readAssets(release).find((a) => a.name.endsWith('.AppImage'));
  if (!st || !asset || !st.manifest_url || !st.signature_url || !st.tag) throw new AppImageDownloadError('no-release');
  let file: string;
  try { file = await withRetry(d, () => d.download(asset.browser_download_url, destDir)); } catch { throw new AppImageDownloadError('network'); }
  let manifestBytes: Buffer; let signatureBytes: Buffer;
  try { [manifestBytes, signatureBytes] = await Promise.all([withRetry(d, () => d.fetchBuffer(st.manifest_url!, 1024 * 1024)), withRetry(d, () => d.fetchBuffer(st.signature_url!, 8 * 1024))]); }
  catch { await fs.promises.rm(file, { force: true }); throw new AppImageDownloadError('network'); }
  await verifyFile(d, file, manifestBytes, signatureBytes, st.tag);
  return { file, version: st.latest };
}

/** The real network pieces. Small and plain; the update code's own downloader does the large file. */
export function realSourceDeps(over: { say: (l: string) => void }): Pick<AppImageSourceDeps, 'arch' | 'currentVersion' | 'sleep' | 'getJson' | 'fetchBuffer' | 'download' | 'say'> {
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
