// How a super-host's start is going, and when to give up on it (review F2). Plain Node; everything it looks at is handed in, so it is tested without a clock or a Mesh.
//
// WHY it exists: a Mesh that fails to start is caught (the desktop app must never go down with it), so the super-host's process stayed alive doing nothing: systemd saw
// no failure, the previous version was never put back and the night update, which lives inside the Mesh, never ran again.

/** A start that has not answered after this is given up on. Generous: a slow computer with a large chat history takes minutes. */
export const START_LIMIT_MS = 15 * 60_000;
/** A cause that is not the version's fault is tried again only this much later, so it is never a restart loop. */
export const RETRY_SLOWLY_MS = 15 * 60_000;
const FAILED = 1;      // counted by the start script
const TRY_LATER = 4;   // not counted

export type StartTrouble = 'version' | 'other';

// the computer's own trouble: disk, permissions, memory, network, or something else already holding what it needs
const OUTSIDE = new Set(['ENOSPC', 'EDQUOT', 'EROFS', 'EACCES', 'EPERM', 'EIO', 'ENOMEM', 'EMFILE', 'ENFILE', 'EAGAIN', 'EBUSY', 'ENETDOWN', 'ENETUNREACH', 'EHOSTUNREACH', 'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN', 'EADDRINUSE']);
export function troubleFrom(e: unknown): StartTrouble {
  const x = e as { code?: unknown; name?: unknown; message?: unknown } | null;
  if (x && typeof x.code === 'string' && OUTSIDE.has(x.code)) return 'other';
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
}

export async function watchStart(d: WatchDeps): Promise<void> {
  const from = d.now();
  for (;;) {
    if (await d.isUp()) { d.onUp(); return; }
    const t = d.trouble();
    const late = d.now() - from >= START_LIMIT_MS;
    if (t === 'version') { d.log('The Mesh could not start.'); d.exit(FAILED); return; }
    if (t === 'other' || (late && !d.network())) {
      d.log('The Mesh could not start for a reason outside this version. Trying again later.');
      await d.sleep(Math.max(0, RETRY_SLOWLY_MS - (d.now() - from)));
      d.exit(TRY_LATER); return;
    }
    if (late) { d.log('It did not come up in time.'); d.exit(FAILED); return; }
    await d.sleep(1000);
  }
}
