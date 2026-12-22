// How a super-host's start is going, and when to give up on it (review F2). Plain Node; everything it looks at is handed in, so it is tested without a clock or a Mesh.
//
// WHY it exists: a Mesh that fails to start is caught (the desktop app must never go down with it), so the super-host's process stayed alive doing nothing: systemd saw
// no failure, the previous version was never put back and the night update, which lives inside the Mesh, never ran again.

/** A start that has not answered after this is given up on. Generous: a slow computer with a large chat history takes minutes. */
export const START_LIMIT_MS = 15 * 60_000;
/** With nothing to go back to, a broken version stays up this long so the night update can fetch a fixed one. */
export const RESCUE_WAIT_MS = 24 * 60 * 60_000;
/** A cause that is not the version's fault is tried again only this much later, so it is never a restart loop. */
export const RETRY_SLOWLY_MS = 15 * 60_000;
const FAILED = 1;      // counted by the start script
const TRY_LATER = 4;   // not counted

export type StartTrouble = 'version' | 'other';

// the computer's own trouble: disk, permissions, memory, network, or something else already holding what it needs
const OUTSIDE = new Set(['ENOSPC', 'EDQUOT', 'EROFS', 'EACCES', 'EPERM', 'EIO', 'ENOMEM', 'EMFILE', 'ENFILE', 'EAGAIN', 'EBUSY', 'ENETDOWN', 'ENETUNREACH', 'EHOSTUNREACH', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'EADDRINUSE']);
// the chat store's own words for the same: a full disk, or something else holding it
const STORE_OUTSIDE = new Set(['disk-full', 'store-locked', 'store-locked-stale?']);
export function troubleFrom(e: unknown, depth = 0): StartTrouble {
  const x = e as { code?: unknown; name?: unknown; message?: unknown; cause?: unknown } | null;
  if (x && typeof x.code === 'string' && (OUTSIDE.has(x.code) || STORE_OUTSIDE.has(x.code))) return 'other';
  if (x && x.cause && depth < 4 && troubleFrom(x.cause, depth + 1) === 'other') return 'other';
  if (x && (x.name === 'MeshKeyStoreRefused' || x.message === 'control-socket-in-use')) return 'other';
  return 'version';
}

export interface WatchDeps {
  /** Does the control socket answer (which it does only once the Mesh is running)? */
  isUp(): Promise<boolean>;
  /** Has the Mesh said it could not start, and why? */
  trouble(): StartTrouble | null;
  /** Is this computer on any network at all? */
  network(): boolean;
  now(): number;
  sleep(ms: number): Promise<void>;
  exit(code: number): void;
  onUp(): void;
  log(line: string): void;
  /** Start looking for a fixed version, when there is no other copy to go back to; false when there is one (or this is setup's own run). */
  rescue?(): Promise<boolean>;
  /** How long after the start a cause outside the version is tried again (setup, with a person waiting, gives up at once). */
  retryAfterMs?: number;
}

export async function watchStart(d: WatchDeps): Promise<void> {
  const from = d.now();
  for (;;) {
    if (await d.isUp()) { d.onUp(); return; }
    const t = d.trouble();
    const late = d.now() - from >= START_LIMIT_MS;
    if (t === 'version') { await giveUp(d, 'The Mesh could not start.'); return; }
    if (t === 'other' || (late && !d.network())) {
      d.log('The Mesh could not start for a reason outside this version. Trying again later.');
      await d.sleep(Math.max(0, (d.retryAfterMs ?? RETRY_SLOWLY_MS) - (d.now() - from)));
      d.exit(TRY_LATER); return;
    }
    if (late) { await giveUp(d, 'It did not come up in time.'); return; }
    await d.sleep(1000);
  }
}

/** The version's own fault. WHY not always at once (review): when neither the new nor the previous version starts, ending only loops, and the night update
 *  (which lives in the Mesh that did not start) is never reached. */
async function giveUp(d: WatchDeps, why: string): Promise<void> {
  d.log(why);
  if (await d.rescue?.()) { d.log('There is no version to go back to. Looking for a newer one tonight.'); await d.sleep(RESCUE_WAIT_MS); }
  d.exit(FAILED);
}
