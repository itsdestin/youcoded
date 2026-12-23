// The editor saves what it holds, so a comment written into an open file is erased by its next autosave.
// Requests go to the editor instead:
//   main → window   office:comments-request {token, id, op}
//   window → main   office:comments-answer id, result, token
//   window → main   office:comments-changed token
// If it cannot answer, a change is kept in order and retried (written to the file if the editor closes);
// a read falls back to the file. Desktop only.
import { randomBytes } from 'node:crypto';
import { webContents } from 'electron';
import { log } from '../logger';
import { getOfficeSessions } from './office-session-registry';
import { EditorNotReady, setLiveCommentsRouter, type Ask, type LiveAnswer, type LiveCommentsRouter, type LiveOp } from '../doc-comments/live-comments';
import { nudgeDocumentComments } from '../doc-comments/doc-comments-watcher';

export const OFFICE_COMMENTS_REQUEST = 'office:comments-request';
export const OFFICE_COMMENTS_ANSWER = 'office:comments-answer';
export const OFFICE_COMMENTS_CHANGED = 'office:comments-changed';

/** The assistant waits 8 s for the whole request. */
const ANSWER_CAP_MS = 3_000;
const RETRY_MS = 1_500;
const KEEP_MAX = 50; // per file

interface Session { token: string; path: string; senderId: number }
interface Registry { latestByPath(p: string): Session | undefined; inUse(p: string): boolean; get(token: string): Session | undefined }
interface Target { send(channel: string, ...args: unknown[]): void; isDestroyed(): boolean }
interface Ipc {
  on(channel: string, l: (e: unknown, ...args: unknown[]) => void): unknown;
}
export interface OfficeCommentsDeps {
  sessions(): Registry | null;
  windowFor(senderId: number): Target | null;
  ipc: Ipc;
  onChanged(realPath: string): void;
  capMs?: number;
  retryMs?: number;
}

interface Kept { work: (ask: Ask) => Promise<unknown>; fallback: () => Promise<unknown>; key: string }

let seq = 0;

export function createOfficeComments(deps: OfficeCommentsDeps): LiveCommentsRouter & { pending(path: string): number; flush(): Promise<void> } {
  const capMs = deps.capMs ?? ANSWER_CAP_MS;
  const retryMs = deps.retryMs ?? RETRY_MS;
  const waiting = new Map<string, { senderId: number; token: string; done: (r: unknown) => void }>();
  const kept = new Map<string, Kept[]>();
  const draining = new Set<string>();
  let timer: ReturnType<typeof setTimeout> | null = null;

  deps.ipc.on(OFFICE_COMMENTS_ANSWER, (e, id, result, token) => {
    const w = typeof id === 'string' ? waiting.get(id) : undefined;
    // A window holds several documents: match the window and the document.
    if (!w || (e as { sender?: { id?: unknown } } | null)?.sender?.id !== w.senderId || token !== w.token) return;
    waiting.delete(id as string);
    w.done(result);
  });
  deps.ipc.on(OFFICE_COMMENTS_CHANGED, (e, token) => {
    const s = typeof token === 'string' ? deps.sessions()?.get(token) : undefined;
    if (!s || (e as { sender?: { id?: unknown } } | null)?.sender?.id !== s.senderId) return;
    deps.onChanged(s.path);
  });

  /** Throws EditorNotReady. */
  function ask(s: Session, op: LiveOp & { key: string }): Promise<LiveAnswer> {
    const win = deps.windowFor(s.senderId);
    if (!win || win.isDestroyed()) return Promise.reject(new EditorNotReady());
    // Unguessable, so no editor can answer another's request.
    const id = randomBytes(12).toString('hex');
    return new Promise<LiveAnswer>((resolve, reject) => {
      const t = setTimeout(() => { waiting.delete(id); reject(new EditorNotReady()); }, capMs);
      waiting.set(id, {
        senderId: s.senderId,
        token: s.token,
        done: (raw) => {
          clearTimeout(t);
          const r = raw as { ok?: unknown; error?: unknown } | null;
          if (!r || typeof r !== 'object' || typeof r.ok !== 'boolean') { resolve({ ok: false, error: 'apply-failed' }); return; }
          if (r.ok === false && (r.error === 'editor-not-ready' || r.error === 'editor-busy')) { reject(new EditorNotReady()); return; }
          resolve(r as LiveAnswer);
        },
      });
      try { win.send(OFFICE_COMMENTS_REQUEST, { token: s.token, id, op }); } catch { waiting.delete(id); clearTimeout(t); reject(new EditorNotReady()); }
    });
  }

  /** Ops carry <key>:<n>, stable on retry, so a late-answered op is not done twice (yc-comments.js). */
  function attempt<T>(s: Session, work: (a: Ask) => Promise<T>, key: string): Promise<T> {
    let n = 0;
    return work((op) => ask(s, { ...op, key: `${key}:${n++}` }));
  }

  function keep(path: string, item: Kept): void {
    const list = kept.get(path) ?? [];
    if (list.length >= KEEP_MAX) { log('WARN', 'OfficeComments', 'too many comment changes waiting for one document; the oldest was dropped', { count: list.length }); list.shift(); }
    list.push(item);
    kept.set(path, list);
    arm();
  }
  function arm(): void {
    if (timer || kept.size === 0) return;
    timer = setTimeout(() => { timer = null; void drainAll().finally(arm); }, retryMs);
    timer.unref?.();
  }
  async function drainAll(): Promise<void> {
    await Promise.all([...kept.keys()].map((p) => drain(p)));
  }
  async function drain(path: string): Promise<void> {
    if (draining.has(path)) return;
    draining.add(path);
    try {
      const list = kept.get(path) ?? [];
      // No age limit: the assistant was told the change was made, so it waits for the editor or for the file.
      while (list.length > 0) {
        const item = list[0];
        const reg = deps.sessions();
        const s = reg?.latestByPath(path);
        if (s) {
          try { await attempt(s, item.work, item.key); } catch (e) {
            if (e instanceof EditorNotReady) break; // still not ready: next round
            log('WARN', 'OfficeComments', 'a kept comment change failed in the editor', { kind: e instanceof Error ? e.name : typeof e });
          }
        } else if (!reg || !reg.inUse(path)) {
          // The file is free again: write it.
          await toFile(item);
        } else {
          break; // opening or closing: wait for it to settle
        }
        list.shift();
      }
      if (list.length === 0) kept.delete(path);
    } finally {
      draining.delete(path);
    }
  }

  function toFile(item: Kept): Promise<unknown> {
    const failed = (kind: string) => log('WARN', 'OfficeComments', 'a kept comment change could not be written to the file', { kind });
    // The writer also refuses by answering ok:false (a reply to an id only the editor knew).
    return item.fallback().then(
      (r) => { if ((r as { ok?: unknown } | null | undefined)?.ok === false) failed('refused'); },
      (e: unknown) => failed(e instanceof Error ? e.name : typeof e),
    );
  }

  return {
    async flush() {
      if (timer) { clearTimeout(timer); timer = null; }
      for (const [path, list] of kept) {
        // A round already under way finishes its first one.
        for (const item of list.splice(draining.has(path) ? 1 : 0)) await toFile(item);
        kept.delete(path);
      }
    },
    async run<T>(realPath: string, work: (ask: Ask) => Promise<T>, fallback: () => Promise<unknown>, opts: { queueable: boolean }) {
      const reg = deps.sessions();
      if (!reg) return null;
      const key = `k${++seq}-${Date.now().toString(36)}`;
      const item: Kept = { work: work as (a: Ask) => Promise<unknown>, fallback, key };
      // Order: queue behind waiting changes.
      if (kept.has(realPath)) {
        if (!opts.queueable) return null;
        keep(realPath, item);
        return { how: 'queued' as const };
      }
      const s = reg.latestByPath(realPath);
      if (!s) {
        // Not open: use the file. Opening or closing: a write now could be lost.
        if (!reg.inUse(realPath) || !opts.queueable) return null;
        keep(realPath, item);
        return { how: 'queued' as const };
      }
      try {
        return { how: 'live' as const, value: await attempt(s, work, key) };
      } catch (e) {
        if (!(e instanceof EditorNotReady)) throw e;
        if (!opts.queueable) return null;
        keep(realPath, item);
        return { how: 'queued' as const };
      }
    },
    pending: (path: string) => kept.get(path)?.length ?? 0,
  };
}

let router: ReturnType<typeof createOfficeComments> | null = null;

/** Quit, after the editors' saves: a comment still waiting would be lost with the app. Capped. */
export async function flushOfficeComments(capMs = 3_000): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([router?.flush(), new Promise<void>((r) => (timer = setTimeout(r, capMs)))]);
  clearTimeout(timer);
}

/** Desktop startup, after registerOfficeIpc. */
export function registerOfficeComments(ipc: Ipc): void {
  router = createOfficeComments({
    sessions: () => getOfficeSessions(),
    windowFor: (id) => webContents.fromId(id) ?? null,
    ipc,
    onChanged: (realPath) => nudgeDocumentComments(realPath),
  });
  setLiveCommentsRouter(router);
}
