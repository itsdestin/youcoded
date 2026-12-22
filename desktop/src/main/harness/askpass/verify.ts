// The askpass verification chain for a connection's KERNEL-verified peer pid;
// never trusts the helper's claims about itself.
//
// Threat model: the model runs arbitrary code as the user. It may plant a fake
// `sudo` on PATH, run our helper itself, point SUDO_ASKPASS at its own script,
// race a second connection, or supply its own prompt. ALL checks must hold.
//
// `reason` is a closed set, never interpolated with peer data, so it is safe to log.
'use strict';

import * as path from 'path';
import type { ProcReader, PidHandle } from './proc-info';
import { MAC_ENABLED } from './proc-info';
import type { RunningCalls } from './running-calls';

type VerifyReason =
  | 'peer-unresolvable'
  | 'macos-disabled'
  | 'proc-read-failed'
  | 'wrong-exe'
  | 'wrong-argv'
  | 'wrong-env-keys'
  | 'wrong-env-value'
  | 'traced'
  | 'no-parent'
  | 'parent-not-sudo-basename'
  /** The parent's effective uid is not 0. */
  | 'parent-euid-not-root'
  /** The euid-0 parent belongs to a different user. */
  | 'parent-real-uid-mismatch'
  /** No candidate sudo path passed the ownership/setuid/writability chain. */
  | 'no-verified-sudo-candidate'
  | 'parent-not-regular-file'
  | 'parent-not-root-owned'
  | 'parent-not-setuid'
  | 'parent-writable-by-group-or-other'
  | 'ancestor-dir-not-root-owned'
  | 'ancestor-dir-writable-by-group-or-other'
  | 'ancestor-dir-not-a-directory'
  | 'no-registered-ancestor'
  | 'call-root-starttime-mismatch'
  | 'starttime-changed-mid-check'
  /**
   * A script sits between the call root and sudo but its argv is unreadable. Refuse
   * rather than show an indirect call as direct.
   */
  | 'via-chain-unreadable'
  /** `deps.signal` was aborted. */
  | 'aborted';

interface VerifyOk {
  ok: true;
  /** The genuine sudo process that is P's parent. */
  sudoPid: number;
  /** sudo's own argv; card text comes only from this, never the helper or `-p`. */
  sudoArgv: string[];
  /** The RunningCalls root pid this chain resolved to. */
  callRoot: number;
  /** The validated setuid sudo path; `-K` runs against this, never PATH. */
  sudoExePath: string;
  /**
   * Basename of the script between the approved call and this sudo; undefined for
   * a direct `sudo`.
   */
  via?: string;
}

interface VerifyFail {
  ok: false;
  reason: VerifyReason;
}

export type VerifyResult = VerifyOk | VerifyFail;

export interface VerifyDeps {
  reader: ProcReader;
  /** P's real exe must equal this exactly. */
  execPath: string;
  /** P's argv[1] must equal this exactly. */
  helperScriptRealpath: string;
  runningCalls: RunningCalls;
  /** Test override. */
  platform?: NodeJS.Platform;
  /** Longest ancestor walk. Defaults to 64. */
  maxAncestorSteps?: number;
  /** Checked between awaits so an abandoned chain stops and releases its pins. */
  signal?: AbortSignal;
  /**
   * registerPid() reads the start time async, so a leading `sudo -A` can arrive
   * before registration. Retry the lookup this long (default 1000ms; 0 disables).
   */
  registrationRetryMs?: number;
  /** Retry poll interval (default 50ms). */
  registrationPollMs?: number;
  /** Our own real uid; the parent's must match. Defaults to process.getuid(). */
  ourUid?: number;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * The ONLY environment names allowed in P, and both must be present: exactly what
 * the `youcoded-askpass` wrapper sets through `env -i`.
 */
const ALLOWED_ENV_KEYS = new Set(['ELECTRON_RUN_AS_NODE', 'YOUCODED_ASKPASS_SOCKET']);

async function pin(reader: ProcReader, pid: number): Promise<PidHandle | null> {
  try {
    return await reader.pidfdOpen(pid);
  } catch {
    return null;
  }
}

function closeAll(handles: Array<PidHandle | null>): void {
  for (const h of handles) {
    try {
      h?.close();
    } catch {
      // best-effort pin release
    }
  }
}

/** Returns a flag rather than throwing, so every exit runs the same `finally` blocks. */
function aborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

/** Every directory up to `/` must be root-owned and not group/other-writable. */
async function walkDirectoryChain(reader: ProcReader, startExePath: string): Promise<VerifyReason | null> {
  let dir = path.dirname(startExePath);
  // dirname('/') === '/' ends the loop.
  for (;;) {
    const st = await reader.statPath(dir);
    if (!st) return 'ancestor-dir-not-root-owned';  // unreadable directory: fail closed
    if (!st.isDirectory) return 'ancestor-dir-not-a-directory';
    if (st.uid !== 0) return 'ancestor-dir-not-root-owned';
    if (st.mode & 0o022) return 'ancestor-dir-writable-by-group-or-other';
    const parent = path.dirname(dir);
    if (parent === dir) break;  // reached '/'
    dir = parent;
  }
  return null;
}

/**
 * Fixed sudo install locations, NEVER derived from $PATH (fake sudo on PATH).
 * Used when sudo's argv[0] is a bare name, since a setuid process's /proc exe is
 * unreadable. A distro that installs sudo elsewhere needs an entry here.
 */
const KNOWN_SUDO_LOCATIONS = ['/usr/bin/sudo', '/usr/local/bin/sudo', '/bin/sudo'];

/** First known location that exists; the caller checks ownership/setuid/writability. */
export async function firstExistingKnownSudoPath(reader: ProcReader): Promise<string | null> {
  for (const candidate of KNOWN_SUDO_LOCATIONS) {
    const st = await reader.statPath(candidate);
    if (st) return candidate;
  }
  return null;
}

/** Display label for `via` (`bash install.sh` -> `install.sh`), not a security check. */
function scriptBasenameFromArgv(argv: string[]): string | undefined {
  if (argv.length === 0) return undefined;
  for (let i = argv.length - 1; i >= 1; i--) {
    if (!argv[i].startsWith('-')) return path.basename(argv[i]);
  }
  return path.basename(argv[0]);
}

/** The full chain; `pid` is the kernel peer pid from peer-cred.ts. */
export async function verifyAskpassPeer(pid: number, deps: VerifyDeps): Promise<VerifyResult> {
  const platform = deps.platform ?? process.platform;
  const maxSteps = deps.maxAncestorSteps ?? 64;
  const { reader } = deps;

  // macOS stays off until its environ/argv reads are proven on a real Mac with SIP.
  if (platform === 'darwin' && !MAC_ENABLED) {
    return { ok: false, reason: 'macos-disabled' };
  }
  if (aborted(deps.signal)) return { ok: false, reason: 'aborted' };

  // item 0 (part 1): pin P and record its start time before reading anything else.
  const helperPin = await pin(reader, pid);
  const helperStartTime0 = await reader.startTime(pid);
  if (helperStartTime0 === null) {
    closeAll([helperPin]);
    return { ok: false, reason: 'proc-read-failed' };
  }

  try {
    // item 1: P is our helper, unmodified.
    const exePath = await reader.exePath(pid);
    if (exePath === null) return { ok: false, reason: 'proc-read-failed' };
    if (exePath !== deps.execPath) return { ok: false, reason: 'wrong-exe' };

    const argv = await reader.cmdline(pid);
    if (argv === null) return { ok: false, reason: 'proc-read-failed' };
    if (argv.length !== 2 || argv[0] !== deps.execPath || argv[1] !== deps.helperScriptRealpath) {
      return { ok: false, reason: 'wrong-argv' };
    }

    const environ = await reader.environ(pid);
    if (environ === null) return { ok: false, reason: 'proc-read-failed' };
    if (environ.size !== ALLOWED_ENV_KEYS.size) return { ok: false, reason: 'wrong-env-keys' };
    for (const key of environ.keys()) {
      if (!ALLOWED_ENV_KEYS.has(key)) return { ok: false, reason: 'wrong-env-keys' };
    }
    if (environ.get('ELECTRON_RUN_AS_NODE') !== '1') return { ok: false, reason: 'wrong-env-value' };
    if (!environ.get('YOUCODED_ASKPASS_SOCKET')) return { ok: false, reason: 'wrong-env-value' };

    const tracerPid = await reader.tracerPid(pid);
    if (tracerPid !== 0) return { ok: false, reason: 'traced' };
    if (aborted(deps.signal)) return { ok: false, reason: 'aborted' };

    // item 2: P's parent is a genuine setuid sudo.
    const sudoPid = await reader.ppid(pid);
    if (sudoPid === null || sudoPid <= 1) return { ok: false, reason: 'no-parent' };

    const sudoPin = await pin(reader, sudoPid);
    const sudoStartTime0 = await reader.startTime(sudoPid);
    if (sudoStartTime0 === null) {
      closeAll([sudoPin]);
      return { ok: false, reason: 'proc-read-failed' };
    }

    try {
      // A real sudo is setuid-root, so its exe, environ and maps are unreadable to us
      // even with a matching real uid. Only status, comm, cmdline and stat can be used.
      const sudoUids = await reader.uids(sudoPid);
      if (sudoUids === null) return { ok: false, reason: 'proc-read-failed' };
      // Effective uid 0 comes only from exec of a root-owned setuid file, so it cannot
      // be faked by naming or symlinking.
      if (sudoUids.effective !== 0) return { ok: false, reason: 'parent-euid-not-root' };
      // Real uid must be ours.
      const ourUid = deps.ourUid ?? (typeof process.getuid === 'function' ? process.getuid() : -1);
      if (sudoUids.real !== ourUid) return { ok: false, reason: 'parent-real-uid-mismatch' };

      // comm is set by the KERNEL from the executed file's name, unlike argv[0].
      const sudoComm = await reader.comm(sudoPid);
      if (sudoComm === null) return { ok: false, reason: 'proc-read-failed' };
      if (sudoComm !== 'sudo') return { ok: false, reason: 'parent-not-sudo-basename' };

      const sudoArgv = await reader.cmdline(sudoPid);
      if (sudoArgv === null || sudoArgv.length === 0) return { ok: false, reason: 'proc-read-failed' };

      // argv[0] is attacker-chosen: never proof of identity, only (if absolute) a path to
      // run the ownership/setuid/writability chain against. NEVER resolve a bare name
      // through PATH; use the fixed list.
      let sudoExePath: string;
      if (path.isAbsolute(sudoArgv[0])) {
        sudoExePath = sudoArgv[0];
      } else {
        const found = await firstExistingKnownSudoPath(reader);
        if (found === null) return { ok: false, reason: 'no-verified-sudo-candidate' };
        sudoExePath = found;
      }

      const sudoStat = await reader.statPath(sudoExePath);
      if (!sudoStat) return { ok: false, reason: 'proc-read-failed' };
      if (!sudoStat.isFile) return { ok: false, reason: 'parent-not-regular-file' };
      if (sudoStat.uid !== 0) return { ok: false, reason: 'parent-not-root-owned' };
      if (!(sudoStat.mode & 0o4000)) return { ok: false, reason: 'parent-not-setuid' };
      if (sudoStat.mode & 0o022) return { ok: false, reason: 'parent-writable-by-group-or-other' };

      const dirReason = await walkDirectoryChain(reader, sudoExePath);
      if (dirReason) return { ok: false, reason: dirReason };
      if (aborted(deps.signal)) return { ok: false, reason: 'aborted' };

      // item 3: P is inside a registered Bash call. `walked` records every pid up to the
      // call root, to name the outermost script.
      let node = sudoPid;
      let callRoot: number | null = null;
      let callRootPin: PidHandle | null = null;
      let callRootStartTime0: number | null = null;
      const walked: number[] = [];
      try {
        for (let step = 0; step < maxSteps; step++) {
          if (aborted(deps.signal)) return { ok: false, reason: 'aborted' };
          walked.push(node);
          const entry = deps.runningCalls.lookup(node);
          if (entry) {
            // Compare with the start time recorded at registration: a recycled root pid never matches.
            callRootPin = await pin(reader, node);
            callRootStartTime0 = await reader.startTime(node);
            if (callRootStartTime0 === null || callRootStartTime0 !== entry.startTime) {
              return { ok: false, reason: 'call-root-starttime-mismatch' };
            }
            callRoot = node;
            break;
          }
          const next = await reader.ppid(node);
          if (next === null || next <= 1) break;
          node = next;
        }
        // Retry the same pids: their parent chain cannot change, only whether one is registered.
        if (callRoot === null) {
          const retryMs = deps.registrationRetryMs ?? 1_000;
          const pollMs = deps.registrationPollMs ?? 50;
          const deadline = Date.now() + retryMs;
          while (callRoot === null && Date.now() < deadline) {
            if (aborted(deps.signal)) return { ok: false, reason: 'aborted' };
            await sleep(pollMs);
            for (const p of walked) {
              const entry = deps.runningCalls.lookup(p);
              if (!entry) continue;
              const pin2 = await pin(reader, p);
              const startTime2 = await reader.startTime(p);
              if (startTime2 === null || startTime2 !== entry.startTime) {
                closeAll([pin2]);
                continue;  // not a match after all
              }
              callRootPin = pin2;
              callRootStartTime0 = startTime2;
              callRoot = p;
              break;
            }
          }
        }
        if (callRoot === null) return { ok: false, reason: 'no-registered-ancestor' };
        // Narrows the type; set together with callRoot.
        if (callRootStartTime0 === null) return { ok: false, reason: 'proc-read-failed' };

        // item 5: card text comes only from sudo's argv, read in item 2.

        // `via` names the OUTERMOST script under the call root. `walked` is
        // [sudo, hops..., callRoot]; fewer than 3 entries means no script between. An
        // unreadable argv refuses, because `undefined` would claim the call was direct.
        let via: string | undefined;
        if (walked.length >= 3) {
          const outermostPid = walked[walked.length - 2];
          const outermostArgv = await reader.cmdline(outermostPid);
          if (outermostArgv === null) return { ok: false, reason: 'via-chain-unreadable' };
          via = scriptBasenameFromArgv(outermostArgv);
        } else {
          via = undefined;
        }

        // item 0 (part 2): re-read every pinned start time; any change discards it all.
        const [helperStartTime1, sudoStartTime1, callRootStartTime1] = await Promise.all([
          reader.startTime(pid),
          reader.startTime(sudoPid),
          reader.startTime(callRoot),
        ]);
        if (
          helperStartTime1 !== helperStartTime0 ||
          sudoStartTime1 !== sudoStartTime0 ||
          callRootStartTime1 !== callRootStartTime0
        ) {
          return { ok: false, reason: 'starttime-changed-mid-check' };
        }

        return { ok: true, sudoPid, sudoArgv, callRoot, via, sudoExePath };
      } finally {
        closeAll([callRootPin]);
      }
    } finally {
      closeAll([sudoPin]);
    }
  } finally {
    closeAll([helperPin]);
  }
}
