// Tool-layer guards. NOT permission rules: no mode, preset or remembered decision
// reaches them. Secret paths hard-deny; paths outside the session cwd report
// 'external', whose cost the CALLER decides (harness-session.ts,
// READ_ONLY_PATH_TOOLS): Write/Edit force an approval card, Read/Grep/Glob just run.
// The secret denies are absolute either way.
//
// KNOWN LIMITATIONS (honest friction on the file tools, not a sandbox):
//   1. These guards gate only the native file tools. Bash has a separate ask for
//      secret paths (bash-secret-paths.ts).
//   2. Symlinks are resolved (judged both as typed and at their real location),
//      but a link can still be swapped between this check and the read.
import * as path from 'path';
import * as os from 'os';
import * as fs from 'fs';
import { isSensitivePath, isUnderRoot } from '../../artifacts/read-binary-access';
import { isCredentialPath } from './credential-paths';
import { spillRoot } from './spill-paths';
import { spend } from '../../../shared/work-limit';

/** Canonicalize for isSensitivePath / isUnderRoot: forward slashes, lowercased
 *  drive letter, no trailing slash, `..` resolved. Always resolve(), even on
 *  absolute input, so `C:/proj/../../secret` cannot sneak past the cwd jail. On
 *  win32 the WHOLE path is case-folded, or `.SSH`/`.Env` evade the deny. */
export function canonicalize(p: string, cwd: string): string {
  const c = path.resolve(cwd, p).replace(/\\/g, '/');
  return process.platform === 'win32' ? c.toLowerCase() : c;
}

export function resolveP(p: string, cwd: string): string {
  // resolve() also normalizes `..` in absolute input.
  return path.resolve(cwd, p);
}

/** Normalize a path for OUTPUT: backslashes to forward slashes only. Not
 *  canonicalize(), which lowercases on win32. Every tool must emit one path
 *  vocabulary on every platform (harness-tool-bounds.test.ts). */
export function toPosix(p: string): string {
  return p.replace(/\\/g, '/');
}

// Read/Glob/Grep resolve relative paths from the workspace root; Bash from its own
// persisted cwd. These helpers hint at the other one, and only after confirming
// the file exists there: a wrong "did you mean" is worse than none.
/** The resolved path of `rawPath` under `altCwd` if `exists` accepts it, else null.
 *  Null for an absolute `rawPath` (no cwd asymmetry). */
export function resolveUnderAlternateCwd(
  rawPath: string,
  altCwd: string,
  exists: (absPath: string) => boolean,
): string | null {
  if (path.isAbsolute(rawPath)) return null;
  const candidate = path.resolve(altCwd, rawPath);
  return exists(candidate) ? candidate : null;
}

/** Read/Glob/Grep missed under `ctx.cwd`: a suffix (or '') naming the file under
 *  the persisted Bash cwd, to append to the caller's own message. */
export function shellCwdMissHint(
  rawPath: string,
  ctx: { cwd: string; shellCwd?: string },
  exists: (absPath: string) => boolean,
): string {
  if (!ctx.shellCwd) return '';
  if (canonicalize(ctx.shellCwd, ctx.cwd) === canonicalize(ctx.cwd, ctx.cwd)) return '';
  const hint = resolveUnderAlternateCwd(rawPath, ctx.shellCwd, exists);
  return hint ? ` It exists relative to the shell's current directory (${ctx.shellCwd}) instead — pass "${hint}".` : '';
}

/** Mirror of shellCwdMissHint for a failed Bash command. Necessary, not sufficient:
 *  bash.ts also requires the failure text to name `rawPath`. */
export function workspaceRootMissHint(
  rawPath: string,
  failedCwd: string,
  ctx: { cwd: string },
  exists: (absPath: string) => boolean,
): string {
  if (canonicalize(failedCwd, ctx.cwd) === canonicalize(ctx.cwd, ctx.cwd)) return '';
  const hint = resolveUnderAlternateCwd(rawPath, ctx.cwd, exists);
  return hint ? ` It exists relative to the workspace root (${ctx.cwd}) instead — pass "${hint}".` : '';
}

/** `rawPath` resolved OUTSIDE the workspace: is it a path the model invented
 *  (e.g. `/<project-name>/file`) for a file that lives inside? Returns the
 *  workspace-relative path, else null, avoiding an approval ask about a location
 *  that does not exist.
 *
 *  Deliberately narrow: only when the outside path does not exist (a real outside
 *  file still gets its ask), and only stats inside the jail, so it discloses
 *  nothing about the rest of the disk. */
export function workspaceMatchFor(
  rawPath: string,
  cwd: string,
  exists: (absPath: string) => boolean,
): string | null {
  const canonical = canonicalize(rawPath, cwd);
  if (exists(canonical)) return null; // a real outside file — genuinely external
  const root = canonicalize(cwd, cwd);
  // Longest suffix first, so a same-named top-level file does not win.
  // Segments come from the original-case path, never `canonical` (lowercased on
  // win32): this value is shown to the model and passed to git.
  const segments = toPosix(resolveP(rawPath, cwd)).split('/').filter(Boolean);
  for (let i = 0; i < segments.length; i++) {
    const suffix = segments.slice(i).join('/');
    const candidate = path.resolve(cwd, suffix);
    // Re-check: this helper must only ever name something inside the jail.
    if (!isUnderRoot(canonicalize(candidate, cwd), root)) continue;
    if (exists(candidate)) return suffix;
  }
  return null;
}

/** The real location of `abs`, symlinks followed. A not-yet-existing path resolves
 *  through its nearest existing ancestor; null when nothing resolves. */
export function realpathNearestSync(abs: string, folders?: Map<string, string | null>): string | null {
  let probe = path.resolve(abs);
  const suffix: string[] = [];
  // `folders` caches where each folder really is (missing ones too), for callers
  // with thousands of names in few folders.
  const passed: Array<[folder: string, below: number]> = [];
  const found = (real: string): string => {
    for (const [folder, below] of passed) folders?.set(folder, path.join(real, ...suffix.slice(0, suffix.length - below)));
    return path.join(real, ...suffix);
  };
  for (let i = 0; i < 64; i++) {
    const known = suffix.length > 0 ? folders?.get(probe) : undefined;
    if (known === null) return null;
    if (known !== undefined) return found(known);
    if (folders) spend(DISK_STEPS + probe.length);
    if (suffix.length > 0) passed.push([probe, suffix.length]);
    try {
      return found(fs.realpathSync.native(probe));
    } catch (err: any) {
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') return null;
      // A dangling link is still a doorway (Write would create the target through
      // it), so follow it by hand.
      try {
        if (fs.lstatSync(probe).isSymbolicLink()) {
          probe = path.resolve(path.dirname(probe), fs.readlinkSync(probe));
          continue;
        }
      } catch { /* not a link: walk up to the nearest existing folder */ }
      const parent = path.dirname(probe);
      if (parent === probe) return null;
      suffix.unshift(path.basename(probe));
      probe = parent;
    }
  }
  folders?.set(path.dirname(path.resolve(abs)), null); // the same for every other name in it
  return null;
}

/** What one trip to the disk counts for (work-limit.ts): about as long as reading this many characters. */
const DISK_STEPS = 400;

export type GuardVerdict =
  | { kind: 'ok' }
  | { kind: 'deny'; reason: string }
  | { kind: 'external'; canonicalPath: string };

/** The home folder as set, and with links resolved. */
function homeFolders(cwd: string): Set<string> {
  const homes = new Set([canonicalize(os.homedir(), cwd)]);
  const realHome = realpathNearestSync(os.homedir());
  if (realHome) homes.add(canonicalize(realHome, cwd));
  return homes;
}

/** checkPathGuard's secret half alone, for commands with many words: fewer disk
 *  trips, or a huge command stalls the app. */
export function secretPathCheck(cwd: string): (rawPath: string) => boolean {
  const homes = homeFolders(cwd);
  const folders = new Map<string, string | null>();
  return (rawPath) => {
    spend(60 + rawPath.length);
    const canonical = canonicalize(rawPath, cwd);
    if (secretDenyReason(rawPath, canonical, cwd, homes)) return true;
    const realAbs = realpathNearestSync(resolveP(rawPath, cwd), folders);
    const real = realAbs ? canonicalize(realAbs, cwd) : null;
    return real !== null && real !== canonical && secretDenyReason(rawPath, real, cwd, homes) !== null;
  };
}

/** The secret deny, applied to ONE spelling of a path (the typed one, or its real location). */
function secretDenyReason(rawPath: string, canonical: string, cwd: string, homes = homeFolders(cwd)): string | null {
  // isSensitivePath already covers .ssh/.gnupg/.aws segments, credential
  // basenames, .config/gh, and (as of Phase 2) dotenv files.
  if (isSensitivePath(canonical)) {
    return `Access to ${rawPath} is blocked: it looks like a credential or secret file. This cannot be overridden.`;
  }
  // Also check home credential folders directly, in both spellings of home.
  for (const home of homes) {
    for (const secretDir of [`${home}/.ssh`, `${home}/.gnupg`, `${home}/.aws`]) {
      if (isUnderRoot(canonical, secretDir)) {
        return `Access to ${rawPath} is blocked: it is under a credential directory. This cannot be overridden.`;
      }
    }
    // Harness-only credential files (credential-paths.ts), so the file viewer is
    // unaffected.
    if (isCredentialPath(canonical, home)) {
      return `Access to ${rawPath} is blocked: it looks like a stored credential. This cannot be overridden. If you want help with it, paste the parts you need into the chat (without any passwords or tokens).`;
    }
  }
  return null;
}

export function checkPathGuard(rawPath: string, cwd: string, internalReadRoots?: string[]): GuardVerdict {
  const canonical = canonicalize(rawPath, cwd);
  // Judge the real location too: a symlink in a cloned repo could point at
  // ~/.ssh/id_rsa or ~/.bashrc. Secret deny on both, jail on the real one.
  const realAbs = realpathNearestSync(resolveP(rawPath, cwd));
  const real = realAbs ? canonicalize(realAbs, cwd) : null;
  const denied = secretDenyReason(rawPath, canonical, cwd) ?? (real && real !== canonical ? secretDenyReason(rawPath, real, cwd) : null);
  if (denied) return { kind: 'deny', reason: denied };
  // Bash's spill files are readable without an ask: truncated output tells the
  // model to Read that file. Stays AFTER the credential denies so it cannot
  // bypass them.
  if (isUnderRoot(canonical, canonicalize(spillRoot(), cwd))) return { kind: 'ok' };
  // The session's own internal read roots (e.g. spilled specialist reports), same
  // reason. Per session (opts.internalReadRoots), and also after the denies.
  if (internalReadRoots?.some((root) => isUnderRoot(canonical, canonicalize(root, cwd)))) return { kind: 'ok' };
  if (!isUnderRoot(canonical, canonicalize(cwd, cwd))) {
    return { kind: 'external', canonicalPath: canonical }; // → external_directory ask
  }
  // Typed path is inside, but a symlink may lead out: compare real to real (the
  // workspace folder itself may be reached through a link).
  if (real) {
    const realCwdAbs = realpathNearestSync(resolveP(cwd, cwd));
    const realCwd = realCwdAbs ? canonicalize(realCwdAbs, cwd) : canonicalize(cwd, cwd);
    if (!isUnderRoot(real, realCwd) && !isUnderRoot(real, canonicalize(cwd, cwd))) {
      return { kind: 'external', canonicalPath: real };
    }
  }
  return { kind: 'ok' };
}
