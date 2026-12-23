// One value, settled once at app start, decides which Bash-description sentence
// (bash.ts) sessions on this machine see, so the model's guidance is true here and
// identical for early and late sessions.
'use strict';

import { spawn as spawnImpl } from 'child_process';
import { log } from '../logger';
import { createProcReader } from './askpass/proc-info';
import type { ProcReader } from './askpass/proc-info';
import { firstExistingKnownSudoPath } from './askpass/verify';

export type AdminCapability = 'card' | 'no-password-only' | 'windows';

// The settled singleton, one per app process.

let resolveReady: ((capability: AdminCapability) => void) | null = null;
function freshReadyPromise(): Promise<AdminCapability> {
  return new Promise<AdminCapability>((resolve) => {
    resolveReady = resolve;
  });
}
let readyPromise: Promise<AdminCapability> = freshReadyPromise();
let settledCapability: AdminCapability | null = null;

/**
 * Called once from app-start wiring after every deciding check. Later calls are
 * no-ops: the value never changes.
 */
export function settleAdminCapability(capability: AdminCapability): void {
  if (settledCapability !== null) return;
  settledCapability = capability;
  resolveReady?.(capability);
  resolveReady = null;
}

/**
 * Await before creating a session: its tool description is fixed for its life
 * (prompt cache), so it must not capture the placeholder.
 */
export function adminCapabilityReady(): Promise<AdminCapability> {
  // Deadline so a stalled startup check never hangs conversations; the fallback only
  // under-promises.
  if (settledCapability === null && !deadlineArmed) {
    deadlineArmed = true;
    const timer = setTimeout(() => {
      if (settledCapability !== null) return;
      log('WARN', 'AdminCapability', 'startup check did not finish in time — settling on no-password-only');
      settleAdminCapability('no-password-only');
    }, READY_DEADLINE_MS);
    timer.unref?.();
  }
  return readyPromise;
}
const READY_DEADLINE_MS = 10_000;
let deadlineArmed = false;

/** Falls back to the conservative no-password answer; never throws. */
export function getSettledAdminCapability(): AdminCapability {
  return settledCapability ?? 'no-password-only';
}

/** Test-only reset. */
export function resetAdminCapabilityForTests(): void {
  settledCapability = null;
  deadlineArmed = false;
  readyPromise = freshReadyPromise();
}

// Detection: the sudo flavour only. The askpass self-test result is passed in from
// the server that already ran it.

/**
 * Original sudo's first `--version` line. sudo-rs and anything unrecognised stay
 * unsupported until proven: never loosen this pattern.
 */
const ORIGINAL_SUDO_VERSION_LINE = /^Sudo version (\d+)\.(\d+)/;

export type SudoFlavour = 'supported' | 'unsupported' | 'missing';

/**
 * Runs only `sudo --version`, which never authenticates. stdin closed and a timeout
 * regardless; resolves null on any failure.
 */
function readSudoVersionFirstLine(sudoPath: string, spawnFn: typeof spawnImpl = spawnImpl): Promise<string | null> {
  return new Promise((resolve) => {
    let settled = false;
    let stdout = '';
    const finish = (result: string | null) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };
    let child: ReturnType<typeof spawnImpl>;
    try {
      // Empty env and closed stdin.
      child = spawnFn(sudoPath, ['--version'], { env: {}, stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      finish(null);
      return;
    }
    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // already gone
      }
      finish(null);
    }, 3_000);
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.on('error', () => {
      clearTimeout(timer);
      finish(null);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      finish(code === 0 ? (stdout.split('\n')[0] ?? '') : null);
    });
  });
}

/**
 * Uses verify.ts's fixed, never-$PATH sudo locations. 'missing' covers none found
 * and none runnable.
 */
export async function detectSudoFlavour(reader: ProcReader, spawnFn: typeof spawnImpl = spawnImpl): Promise<SudoFlavour> {
  const sudoPath = await firstExistingKnownSudoPath(reader);
  if (!sudoPath) return 'missing';
  const firstLine = await readSudoVersionFirstLine(sudoPath, spawnFn);
  if (firstLine === null) return 'missing';
  const match = ORIGINAL_SUDO_VERSION_LINE.exec(firstLine);
  if (!match) return 'unsupported';  // sudo-rs or anything unrecognised
  const major = Number.parseInt(match[1], 10);
  const minor = Number.parseInt(match[2], 10);
  const supported = major > 1 || (major === 1 && minor >= 8);
  return supported ? 'supported' : 'unsupported';
}

export interface DetectAdminCapabilityDeps {
  platform?: NodeJS.Platform;
  reader?: ProcReader;
  spawnFn?: typeof spawnImpl;
  /**
   * AskpassServer's startup self-test result (Linux only). Required so no caller
   * forgets it.
   */
  askpassSelfTestPassed: boolean;
}

/**
 * Windows uses its own permission window; macOS stays 'no-password-only' while
 * MAC_ENABLED is off.
 */
export async function detectAdminCapability(deps: DetectAdminCapabilityDeps): Promise<AdminCapability> {
  const platform = deps.platform ?? process.platform;
  if (platform === 'win32') return 'windows';
  if (platform !== 'linux') return 'no-password-only';
  if (!deps.askpassSelfTestPassed) return 'no-password-only';
  const reader = deps.reader ?? createProcReader('linux');
  const flavour = await detectSudoFlavour(reader, deps.spawnFn ?? spawnImpl);
  if (flavour !== 'supported') {
    log('WARN', 'AdminCapability', 'sudo present but not a supported flavour — password card stays off', { flavour });
    return 'no-password-only';
  }
  return 'card';
}
