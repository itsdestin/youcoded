import { randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';

export interface OfficeSession {
  token: string;
  path: string;
  temp: string;
  senderId: number;
  lastSnapshotAt: number;
  /** File size and mtime as this editor last knew them; anything else means it changed outside Office. */
  knownStamp?: { size: number; mtimeMs: number };
  /** A phone's editor going on from an ended session. `changed`: the file is no longer the one it holds. */
  continues?: { token: string; changed: boolean; copy?: string; copyStamp?: { size: number; mtimeMs: number } };
  /** Ends the watch for outside changes; close() calls it. */
  stopWatching?: () => void;
}

// One token and temp dir per document keep storage and media apart. drain (office-commands' drainSession) is injected
// so this module does not import the command runner.
export function createSessions(tempBase: string, opts: { drain?: (s: OfficeSession) => Promise<void> } = {}) {
  const sessions = new Map<string, OfficeSession>();
  // A re-open must wait for a close still saving, or it loads the old file and later writes it back.
  const closing = new Map<string, Promise<void>>();
  // By path.
  const pendingOpens = new Map<string, number>();

  async function open(filePath: string, senderId: number): Promise<OfficeSession> {
    pendingOpens.set(filePath, (pendingOpens.get(filePath) ?? 0) + 1);
    try {
      return await openNow(filePath, senderId);
    } finally {
      const n = (pendingOpens.get(filePath) ?? 1) - 1;
      if (n > 0) pendingOpens.set(filePath, n); else pendingOpens.delete(filePath);
    }
  }

  async function openNow(filePath: string, senderId: number): Promise<OfficeSession> {
    // Also wait for a close that starts meanwhile.
    for (let c = closing.get(filePath), seen: Promise<void> | undefined; c && c !== seen; c = closing.get(filePath)) {
      seen = c;
      await c;
    }
    // tempBase may not exist yet, or was removed at shutdown.
    await mkdir(tempBase, { recursive: true });
    const temp = await mkdtemp(path.join(tempBase, 'doc-'));
    const session: OfficeSession = {
      token: randomBytes(16).toString('hex'),
      path: filePath,
      temp,
      senderId,
      lastSnapshotAt: 0,
    };
    sessions.set(session.token, session);
    return session;
  }

  function get(token: string): OfficeSession | undefined {
    return sessions.get(token);
  }

  async function close(token: string): Promise<void> {
    const session = sessions.get(token);
    if (!session) return;
    // Out of get() first, so nothing new joins the queue.
    sessions.delete(token);
    session.stopWatching?.();
    const done = (async () => {
      if (opts.drain) await opts.drain(session).catch(() => {});
      await rm(session.temp, { recursive: true, force: true });
    })();
    // Chained: two windows' documents of one file can close at once.
    const prior = closing.get(session.path);
    const all = (prior ? Promise.all([prior, done]).then(() => {}) : done).catch(() => {});
    closing.set(session.path, all);
    void all.then(() => { if (closing.get(session.path) === all) closing.delete(session.path); });
    await done;
  }

  async function closeAllFor(senderId: number): Promise<void> {
    const tokens = [...sessions.values()].filter((s) => s.senderId === senderId).map((s) => s.token);
    await Promise.all(tokens.map((token) => close(token)));
  }

  function byPath(filePath: string): OfficeSession | undefined {
    return [...sessions.values()].find((s) => s.path === filePath);
  }

  /** Newest session of a file: a reloaded window keeps dead ones until it closes. */
  function latestByPath(filePath: string): OfficeSession | undefined {
    let found: OfficeSession | undefined;
    for (const s of sessions.values()) if (s.path === filePath) found = s;
    return found;
  }

  /** Open, draining its close, or about to open: a copy must not overwrite any of these. */
  function inUse(filePath: string): boolean {
    return !!byPath(filePath) || closing.has(filePath) || pendingOpens.has(filePath);
  }

  /**
   * Holds filePath "in use" while work runs, so no editor opens it mid-restore. Starts work synchronously: the
   * caller's check and this hold are one step.
   */
  function holdWhile<T>(filePath: string, work: () => Promise<T>): Promise<T> {
    const p = work();
    const done = p.then(() => {}, () => {});
    const prior = closing.get(filePath);
    const all = prior ? Promise.all([prior, done]).then(() => {}) : done;
    closing.set(filePath, all);
    void all.then(() => { if (closing.get(filePath) === all) closing.delete(filePath); });
    return p;
  }

  function hasFor(senderId: number): boolean {
    return [...sessions.values()].some((s) => s.senderId === senderId);
  }

  return { open, get, close, closeAllFor, byPath, latestByPath, inUse, hasFor, holdWhile };
}
