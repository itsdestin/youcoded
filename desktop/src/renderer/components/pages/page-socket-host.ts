// The host side of a page's live socket. One hub per FRAME INSTANCE: it shape-checks what the
// page says, keeps the page's socket ids apart from main's (a page never learns or names a
// main id), closes everything on dispose, and pauses while the window is hidden. Pings run
// only while visible.
import type { PageSocketCall, PageSocketEvent, PageSocketState, PagesBridge } from '../../../shared/pages-types';
import {
  PAGE_SOCKET_CLOSE_MESSAGE, PAGE_SOCKET_EVENT_MESSAGE, PAGE_SOCKET_OPEN_MESSAGE, PAGE_SOCKET_SEND_MESSAGE,
} from './page-theme';

/** Main closes a socket unpinged for 60s. */
export const SOCKET_PING_MS = 20_000;
const MAX_SEND_BYTES = 64_000;
const MAX_URL_CHARS = 2048;
const MAX_ID_CHARS = 64;
/** Above main's cap of 2, so the page gets main's plain refusal. */
const MAX_LOCAL = 8;
/** A refused resume (rate gate) stays 'paused' and retries. */
export const RESUME_RETRY_MS = 15_000;
const RESUME_RETRIES = 4;

interface Entry {
  url: string;
  mainId: string | null;
  state: PageSocketState;
  /** Bumped on open and close, so late answers drop. */
  attempt: number;
  retries: number;
  retryTimer: ReturnType<typeof setTimeout> | null;
}

export interface PageSocketHub {
  /** Shared with the video hub. */
  readonly frame: string;
  /** True when consumed. */
  handleFrameMessage(data: { type?: unknown; [k: string]: unknown }): boolean;
  dispose(): void;
}

export function createPageSocketHub(opts: {
  pageId: string;
  bridge: () => PagesBridge | undefined;
  post: (message: unknown) => void;
  isHidden?: () => boolean;
}): PageSocketHub {
  // Main checks it, so a frame can use only its own sockets.
  const frame = typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : `f${Math.random().toString(36).slice(2)}${Date.now()}`;
  const local = new Map<string, Entry>();
  const byMain = new Map<string, string>();
  const hidden = opts.isHidden ?? (() => typeof document !== 'undefined' && document.visibilityState === 'hidden');
  let disposed = false;
  let pinger: ReturnType<typeof setInterval> | null = null;
  let unsubscribe: (() => void) | null = null;
  // A push can beat the open call's reply; keep it while an open is in flight and replay.
  const early = new Map<string, PageSocketEvent[]>();
  let opening = 0;

  const call = (): PageSocketCall => ({ page: opts.pageId, frame });
  const tell = (id: string, state: PageSocketState, why?: string) => {
    const e = local.get(id);
    if (e) e.state = state;
    opts.post({ type: PAGE_SOCKET_EVENT_MESSAGE, id, kind: 'state', state, ...(why ? { why } : {}) });
  };

  const stopPinger = () => { if (pinger !== null) { clearInterval(pinger); pinger = null; } };
  const syncPinger = () => {
    const wanted = !disposed && !hidden() && [...local.values()].some((e) => e.mainId !== null);
    if (!wanted) { stopPinger(); return; }
    if (pinger !== null) return;
    pinger = setInterval(() => {
      const b = opts.bridge();
      for (const [id, e] of [...local]) {
        if (e.mainId === null) continue;
        // Main answers {ok:false} for a socket it ended silently; ignoring that leaves it 'open'.
        void b?.socketPing?.({ ...call(), socket: e.mainId })?.then((r) => {
          if (r && r.ok === false && local.get(id) === e && e.mainId !== null && !disposed) {
            byMain.delete(e.mainId); e.mainId = null; e.state = 'closed'; local.delete(id); syncPinger();
            opts.post({ type: PAGE_SOCKET_EVENT_MESSAGE, id, kind: 'state', state: 'closed', why: 'The live connection ended.' });
          }
        }).catch(() => { /* the next ping retries */ });
      }
    }, SOCKET_PING_MS);
  };

  const ensureSubscribed = () => {
    if (unsubscribe) return;
    unsubscribe = opts.bridge()?.onSocketEvent?.((ev: PageSocketEvent) => {
      // An unmapped id resolves nothing.
      if (disposed) return;
      const id = byMain.get(ev?.socket);
      if (!id) {
        if (opening > 0 && typeof ev?.socket === 'string') { const list = early.get(ev.socket) ?? []; if (list.length < 64 && early.size < 16) { list.push(ev); early.set(ev.socket, list); } }
        return;
      }
      applyEvent(id, ev);
    }) ?? null;
  };
  const applyEvent = (id: string, ev: PageSocketEvent) => {
    const e = local.get(id);
    if (!e) return;
    if (ev.kind === 'state') {
      if (ev.state === 'closed') { byMain.delete(ev.socket); e.mainId = null; e.state = 'closed'; syncPinger(); }
      tell(id, ev.state, ev.why);
      if (ev.state === 'closed') local.delete(id);
    } else if (ev.kind === 'messages' && Array.isArray(ev.texts)) {
      opts.post({ type: PAGE_SOCKET_EVENT_MESSAGE, id, kind: 'messages', texts: ev.texts });
    }
  };

  /** `resume` = after a hidden pause. */
  const connect = async (id: string, resume = false) => {
    const e = local.get(id);
    if (!e) return;
    if (e.retryTimer !== null) { clearTimeout(e.retryTimer); e.retryTimer = null; }
    const b = opts.bridge();
    if (!b?.socketOpen) { tell(id, 'closed', 'This window cannot open live connections.'); local.delete(id); return; }
    ensureSubscribed();
    const attempt = ++e.attempt;
    tell(id, 'connecting');
    let result;
    opening++;
    try { result = await b.socketOpen({ ...call(), url: e.url }); }
    catch { result = { ok: false as const, message: 'The live connection could not be started.' }; }
    try {
      const now = local.get(id);
      // Closed or superseded while waiting: close what main just made.
      if (disposed || !now || now.attempt !== attempt) {
        if (result.ok) void b.socketClose?.({ ...call(), socket: result.socket })?.catch(() => { /* gone */ });
        return;
      }
      if (!result.ok) {
        // A resume refusal is usually momentary: stay paused and retry.
        if (resume && ++now.retries <= RESUME_RETRIES) {
          tell(id, 'paused', result.message);
          now.retryTimer = setTimeout(() => { now.retryTimer = null; if (!disposed && local.get(id) === now && now.state === 'paused' && !hidden()) void connect(id, true); }, RESUME_RETRY_MS);
          return;
        }
        tell(id, 'closed', result.message); local.delete(id); return;
      }
      now.retries = 0;
      now.mainId = result.socket;
      byMain.set(result.socket, id);
      syncPinger();
      // May include its 'closed'.
      const pending = early.get(result.socket);
      early.delete(result.socket);
      for (const ev of pending ?? []) applyEvent(id, ev);
    } finally { if (--opening === 0) early.clear(); }
  };


  const closeMain = (e: Entry) => {
    const main = e.mainId;
    e.mainId = null;
    e.attempt++;
    if (e.retryTimer !== null) { clearTimeout(e.retryTimer); e.retryTimer = null; }
    if (main === null) return;
    byMain.delete(main);
    void opts.bridge()?.socketClose?.({ ...call(), socket: main })?.catch(() => { /* gone */ });
  };

  const onVisibility = () => {
    if (disposed) return;
    if (hidden()) {
      for (const [id, e] of local) {
        if (e.state === 'closed') continue;
        closeMain(e);
        tell(id, 'paused', 'The window is hidden.');
      }
    } else {
      for (const [id, e] of local) if (e.state === 'paused') void connect(id, true);
    }
    syncPinger();
  };
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility);

  return {
    frame,
    handleFrameMessage(d) {
      const type = d.type;
      if (type !== PAGE_SOCKET_OPEN_MESSAGE && type !== PAGE_SOCKET_SEND_MESSAGE && type !== PAGE_SOCKET_CLOSE_MESSAGE) return false;
      if (disposed) return true;
      const id = d.id;
      // The page's script wrote these: assume nothing.
      if (typeof id !== 'string' || !id || id.length > MAX_ID_CHARS) return true;
      if (type === PAGE_SOCKET_OPEN_MESSAGE) {
        if (local.has(id)) return true;
        // Answer every refusal, or the handle stays 'connecting' forever.
        if (local.size >= MAX_LOCAL) { tell(id, 'closed', `A page may keep at most ${MAX_LOCAL} live connections open.`); return true; }
        if (typeof d.url !== 'string' || d.url.length > MAX_URL_CHARS) { tell(id, 'closed', 'That page asked for a live connection the app could not read.'); return true; }
        local.set(id, { url: d.url, mainId: null, state: 'connecting', attempt: 0, retries: 0, retryTimer: null });
        if (hidden()) tell(id, 'paused', 'The window is hidden.'); else void connect(id);
        return true;
      }
      const e = local.get(id);
      if (!e) return true; // an id this frame never opened
      if (type === PAGE_SOCKET_CLOSE_MESSAGE) {
        local.delete(id);
        closeMain(e);
        syncPinger();
        return true;
      }
      if (e.state !== 'open' || e.mainId === null || typeof d.text !== 'string' || new TextEncoder().encode(d.text).length > MAX_SEND_BYTES) return true;
      void opts.bridge()?.socketSend?.({ ...call(), socket: e.mainId, text: d.text })?.catch(() => { /* main refuses what it must; the page learns from state */ });
      return true;
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      // Tell the page: the document can outlive the hub.
      for (const [id, e] of local) if (e.state !== 'closed') opts.post({ type: PAGE_SOCKET_EVENT_MESSAGE, id, kind: 'state', state: 'closed', why: 'This page is not on screen any more, so its live connection was closed.' });
      stopPinger();
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
      unsubscribe?.(); unsubscribe = null;
      for (const e of local.values()) closeMain(e);
      local.clear(); byMain.clear();
    },
  };
}
