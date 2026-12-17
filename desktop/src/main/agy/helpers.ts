// Small helpers several files of this folder share.
import path from 'node:path';
import { AcpRpcError, AgyProcessError } from './acp-types';
import { AgyCommandError } from './plugin-runner';

/** Run `fn` after `ms`; answers a cancel. WHY it never keeps the app open: everything waited for here is optional once the app is closing. */
export function later(fn: () => void, ms: number): () => void {
  const timer = setTimeout(fn, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
}

/** `work`, or `null` when it takes longer than `ms`; the work itself goes on. */
export async function atMost<T>(work: Promise<T>, ms: number): Promise<T | null> {
  let cancel = (): void => undefined;
  try { return await Promise.race([work, new Promise<null>((resolve) => { cancel = later(() => resolve(null), ms); })]); }
  finally { cancel(); }
}

/** Is `target` the folder `root`, or anything in it? Compares the paths as given: resolve or follow links first where that matters. */
export function isInside(root: string, target: string): boolean {
  const way = path.relative(root, target);
  return !path.isAbsolute(way) && way.split(path.sep)[0] !== '..'; // absolute = another drive (Windows)
}

/** Is there a process (or, for a negative number, a process group) with this id? One we may not signal is there too. */
export function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

/**
 * What a failure may say in the app's log, which bug reports attach: which kind it was, never agy's or the system's own text (it could hold a
 * sign-in link, a folder or somebody's words). Every Antigravity log line about an error goes through here: tests/agy-log-words.test.ts.
 */
export function failureKind(error: unknown): string {
  if (error instanceof AcpRpcError) return `agy answered ${error.code}`;
  // WHY the exit code or signal is kept: it is the system's number for how the process ended, not agy's words, and it tells crashes apart.
  if (error instanceof AgyProcessError) return error.exit !== null && /^[\w-]{1,20}$/.test(String(error.exit)) ? `${error.kind} ${error.exit}` : error.kind;
  if (error instanceof AgyCommandError) return `agy ${error.command} ended with ${error.exitCode}`;
  if (!(error instanceof Error)) return 'unknown';
  const { code } = error as { code?: unknown };
  return typeof code === 'string' && /^[\w-]{1,40}$/.test(code) ? `${error.name} ${code}` : error.name;
}
