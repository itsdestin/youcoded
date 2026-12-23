// Small helpers several files of this folder share.
import path from 'node:path';
import { AcpRpcError, AgyProcessError } from './acp-types';
import { AgyCommandError } from './plugin-runner';

/** Run `fn` after `ms`; returns a cancel. Never keeps the app open. */
export function later(fn: () => void, ms: number): () => void {
  const timer = setTimeout(fn, ms);
  timer.unref?.();
  return () => clearTimeout(timer);
}

/** Null when `work` takes longer than `ms`; the work goes on. */
export async function atMost<T>(work: Promise<T>, ms: number): Promise<T | null> {
  let cancel = (): void => undefined;
  try { return await Promise.race([work, new Promise<null>((resolve) => { cancel = later(() => resolve(null), ms); })]); }
  finally { cancel(); }
}

/** Compares paths as given: follow links first where that matters. */
export function isInside(root: string, target: string): boolean {
  const way = path.relative(root, target);
  return !path.isAbsolute(way) && way.split(path.sep)[0] !== '..'; // absolute = another drive (Windows)
}

/** A negative id is a process group; one we may not signal counts as alive. */
export function isAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

/** What a failure may say in the log (bug reports attach it): the kind only, never agy's or the system's text, which could hold a
 *  link, folder or somebody's words (tests/agy-log-words.test.ts). */
export function failureKind(error: unknown): string {
  if (error instanceof AcpRpcError) return `agy answered ${error.code}`;
  // The exit code/signal is the system's, not agy's words.
  if (error instanceof AgyProcessError) return error.exit !== null && /^[\w-]{1,20}$/.test(String(error.exit)) ? `${error.kind} ${error.exit}` : error.kind;
  if (error instanceof AgyCommandError) return `agy ${error.command} ended with ${error.exitCode}`;
  if (!(error instanceof Error)) return 'unknown';
  const { code } = error as { code?: unknown };
  return typeof code === 'string' && /^[\w-]{1,40}$/.test(code) ? `${error.name} ${code}` : error.name;
}
