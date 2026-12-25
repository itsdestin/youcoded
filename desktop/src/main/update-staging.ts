// Turns a verified download into something a quit or restart can install in one instant step: all the
// slow work happens here, after download. Commands are injected so the Mac path is testable anywhere.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFile } from 'child_process';
import { UpdateInstallError } from './update-installer';

interface RunResult { code: number | null; stdout: string; stderr: string }
export type RunCommand = (cmd: string, args: string[]) => Promise<RunResult>;

/** Every command has a limit: a wedged one would hold the single download slot forever. */
export function commandTimeoutMs(cmd: string, args: string[]): number {
  if (cmd.endsWith('codesign')) return 2 * 60_000;
  if (cmd === 'hdiutil' && args[0] === 'detach') return 30_000;
  return 5 * 60_000; // hdiutil attach, ditto
}

/** Run one command with a time limit; never rejects. A timeout is a failure (code 1) with a stderr that says so. */
export function runWithTimeout(cmd: string, args: string[], timeoutMs: number): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(cmd, args, { maxBuffer: 8 * 1024 * 1024, timeout: timeoutMs }, (err, stdout, stderr) => {
      const timedOut = !!err && (err as { killed?: boolean }).killed === true;
      const code = err ? (typeof (err as { code?: unknown }).code === 'number' ? (err as unknown as { code: number }).code : 1) : 0;
      resolve({ code, stdout: String(stdout ?? ''), stderr: timedOut ? `timed out after ${timeoutMs} ms\n${stderr ?? ''}` : String(stderr ?? '') });
    });
  });
}

export const runCommand: RunCommand = (cmd, args) => runWithTimeout(cmd, args, commandTimeoutMs(cmd, args));

const SAFE_VERSION = /^[0-9A-Za-z.+-]+$/;
function assertSafeVersion(version: string): void {
  if (!SAFE_VERSION.test(version)) throw new UpdateInstallError('verify-failed', `unsafe version for a staging name: ${version}`);
}

/** Staged names are DERIVED here and re-validated here; a name read from disk is never trusted as a path. */
const APPIMAGE_NAME = /^\.YouCoded-update-[0-9A-Za-z.+-]+\.AppImage$/;
const MAC_USER_NAME = /^\.YouCoded-update-[0-9A-Za-z.+-]+\.app$/;
const MAC_TMP_NAME = /^youcoded-update-[0-9A-Za-z.+-]+$/;
export function isValidStagedName(name: unknown): name is string {
  return typeof name === 'string' && (APPIMAGE_NAME.test(name) || MAC_USER_NAME.test(name) || MAC_TMP_NAME.test(name));
}

export interface StagedPathContext {
  platform: NodeJS.Platform;
  runningAppImage?: string;
  /** The running `.app` bundle (macOS). */
  runningBundle?: string;
  tmpDir?: string;
}

/** Where a staged name lives, or null when this platform cannot have one. The only path builder. */
export function stagedPathFor(stagedName: string, ctx: StagedPathContext): string | null {
  if (!isValidStagedName(stagedName)) return null;
  if (ctx.platform === 'linux' && APPIMAGE_NAME.test(stagedName) && ctx.runningAppImage) {
    return path.join(path.dirname(ctx.runningAppImage), stagedName);
  }
  if (ctx.platform === 'darwin') {
    if (MAC_USER_NAME.test(stagedName) && ctx.runningBundle) return path.join(path.dirname(ctx.runningBundle), stagedName);
    if (MAC_TMP_NAME.test(stagedName)) return path.join(ctx.tmpDir ?? os.tmpdir(), stagedName, 'YouCoded.app');
  }
  return null;
}

export interface AppImageStageInput {
  filePath: string;
  runningAppImage: string;
  version: string;
  /** The signed file's hash for this asset: the copy must match it byte for byte. */
  expectedSha256: string;
  hashFile: (p: string) => Promise<string>;
}

/** Copies beside the running AppImage (same file system, so the quit-time rename is atomic) and
 *  returns the staged NAME. */
export async function stageAppImage(input: AppImageStageInput): Promise<string> {
  assertSafeVersion(input.version);
  const name = `.YouCoded-update-${input.version}.AppImage`;
  const finalPath = path.join(path.dirname(input.runningAppImage), name);
  const tmpPath = finalPath + '.partial';
  try {
    await fs.promises.copyFile(input.filePath, tmpPath);
    await fs.promises.chmod(tmpPath, 0o755);
    // Re-hash the copy: the last look before it replaces the running app.
    const actual = await input.hashFile(tmpPath);
    if (actual.toLowerCase() !== input.expectedSha256.toLowerCase()) {
      throw new UpdateInstallError('verify-failed', 'staged copy hash mismatch');
    }
    await fs.promises.rename(tmpPath, finalPath);
  } catch (e) {
    await fs.promises.rm(tmpPath, { force: true }).catch(() => {});
    if (e instanceof UpdateInstallError) throw e;
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOSPC') throw new UpdateInstallError('disk-full', String(e));
    if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') throw new UpdateInstallError('appimage-not-writable', String(e));
    throw new UpdateInstallError('spawn-failed', String(e));
  }
  return name;
}

export interface MacStageInput {
  dmgPath: string;
  version: string;
  runningBundle: string;
  /** True when the bundle or its folder is not writable: stage in a private temp folder instead. */
  needsPassword: boolean;
  tmpDir?: string;
  run: RunCommand;
}

/** Pull the `designated => …` requirement out of `codesign -d -r-` output (it may arrive on either stream). */
export function parseDesignatedRequirement(output: string): string | null {
  // `codesign -d -r-` prints the requirement as `designated => …` on some macOS versions and `# designated => …` on others
  const m = /^(?:# )?designated => (.+)$/m.exec(output);
  return m ? m[1].trim() : null;
}

/** Returns the staged NAME. The copy is checked against the running app's own designated
 *  requirement, not just "validly signed": anyone can sign an app. */
export async function stageMacApp(input: MacStageInput): Promise<string> {
  assertSafeVersion(input.version);
  const tmpDir = input.tmpDir ?? os.tmpdir();
  // Beside the bundle when writable, so the helper's moves are same-volume renames. The password case
  // stages in $TMPDIR, where a move can be a copy; update-exit.ts's helper restores a lone `.bak`.
  const stagedName = input.needsPassword ? `youcoded-update-${input.version}` : `.YouCoded-update-${input.version}.app`;
  const stagedApp = stagedPathFor(stagedName, { platform: 'darwin', runningBundle: input.runningBundle, tmpDir })!;
  const mountPoint = await fs.promises.mkdtemp(path.join(tmpDir, 'youcoded-mount-'));
  let attached = false;
  try {
    const attach = await input.run('hdiutil', ['attach', '-nobrowse', '-noautoopen', '-readonly', '-mountpoint', mountPoint, input.dmgPath]);
    if (attach.code !== 0) throw new UpdateInstallError('dmg-corrupt', attach.stderr.slice(0, 300));
    attached = true;
    const apps = (await fs.promises.readdir(mountPoint)).filter((n) => n.endsWith('.app'));
    const source = apps.includes('YouCoded.app') ? 'YouCoded.app' : apps[0];
    if (!source) throw new UpdateInstallError('dmg-corrupt', 'no app inside the disk image');

    // Private folder (mode 700) for the password case: the staged copy must stay ours until the
    // administrator-run move.
    if (input.needsPassword) {
      const folder = path.dirname(stagedApp);
      await fs.promises.rm(folder, { recursive: true, force: true });
      await fs.promises.mkdir(folder, { mode: 0o700 });
      await fs.promises.chmod(folder, 0o700);
    } else {
      await fs.promises.rm(stagedApp, { recursive: true, force: true });
    }
    const copy = await input.run('ditto', [path.join(mountPoint, source), stagedApp]);
    if (copy.code !== 0) throw new UpdateInstallError('spawn-failed', `ditto failed: ${copy.stderr.slice(0, 300)}`);
  } catch (e) {
    await removeStaged(stagedApp, input.needsPassword);
    throw e;
  } finally {
    if (attached) {
      const det = await input.run('hdiutil', ['detach', mountPoint]);
      if (det.code !== 0) await input.run('hdiutil', ['detach', '-force', mountPoint]);
    }
    // rmdir, never rm -r: if the image failed to detach this must not reach into its contents.
    await fs.promises.rmdir(mountPoint).catch(() => {});
  }

  try {
    const req = await input.run('codesign', ['-d', '-r-', input.runningBundle]);
    const requirement = parseDesignatedRequirement(req.stdout + '\n' + req.stderr);
    if (!requirement) throw new UpdateInstallError('verify-failed', 'could not read the running app\'s signing requirement');
    const check = await input.run('codesign', ['--verify', '--deep', '--strict', `-R=${requirement}`, stagedApp]);
    if (check.code !== 0) throw new UpdateInstallError('verify-failed', `staged app failed the signature check: ${check.stderr.slice(0, 300)}`);
  } catch (e) {
    await removeStaged(stagedApp, input.needsPassword);
    throw e;
  }
  return stagedName;
}

async function removeStaged(stagedApp: string, inPrivateFolder: boolean): Promise<void> {
  await fs.promises.rm(inPrivateFolder ? path.dirname(stagedApp) : stagedApp, { recursive: true, force: true }).catch(() => {});
}

export async function removeStagedByName(stagedName: string, ctx: StagedPathContext): Promise<void> {
  const p = stagedPathFor(stagedName, ctx);
  if (!p) return;
  await removeStaged(p, MAC_TMP_NAME.test(stagedName));
}

/** Startup sweep of staging leftovers (a crash mid-copy), except the one `keep` names. */
export async function sweepStaging(ctx: StagedPathContext, keep: ReadonlySet<string>): Promise<void> {
  const dirs: string[] = [];
  if (ctx.platform === 'linux' && ctx.runningAppImage) dirs.push(path.dirname(ctx.runningAppImage));
  if (ctx.platform === 'darwin') {
    if (ctx.runningBundle) dirs.push(path.dirname(ctx.runningBundle));
    dirs.push(ctx.tmpDir ?? os.tmpdir());
  }
  for (const dir of dirs) {
    let entries: string[];
    try { entries = await fs.promises.readdir(dir); } catch { continue; }
    for (const entry of entries) {
      if (keep.has(entry)) continue;
      const isStaging = entry.startsWith('.YouCoded-update-') || entry.startsWith('youcoded-update-');
      if (isStaging) await fs.promises.rm(path.join(dir, entry), { recursive: true, force: true }).catch(() => {});
      else if (entry.startsWith('youcoded-mount-')) await fs.promises.rmdir(path.join(dir, entry)).catch(() => {});
    }
  }
}

/** Run at startup, before any helper can start: a go file left by a dead helper would make a new one
 *  swap the app on an ordinary quit. sweepStaging runs too late for that. Staged apps stay. */
export async function removeStaleGoFiles(ctx: StagedPathContext): Promise<void> {
  const dirs: string[] = [];
  if (ctx.platform === 'darwin') {
    if (ctx.runningBundle) dirs.push(path.dirname(ctx.runningBundle));
    dirs.push(ctx.tmpDir ?? os.tmpdir());
  }
  for (const dir of dirs) {
    let entries: string[];
    try { entries = await fs.promises.readdir(dir); } catch { continue; }
    for (const entry of entries) {
      if (entry.startsWith('.YouCoded-update-') && entry.endsWith('.app.go')) await fs.promises.rm(path.join(dir, entry), { force: true }).catch(() => {});
      else if (/^youcoded-update-[0-9A-Za-z.+-]+$/.test(entry)) await fs.promises.rm(path.join(dir, entry, 'go'), { force: true }).catch(() => {});
    }
  }
}
