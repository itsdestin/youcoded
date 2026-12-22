// The host side of a page's camera video. The HOST holds the peer connection: the frame's CSP
// blocks WebRTC, and the page never sees an SDP, candidate or device. The page gets only
// pictures (ImageBitmaps), one at a time, the next after its ack. One hub per frame instance.
import type { PageVideoCall, PageSocketEvent, PagesBridge, VideoProfile } from '../../../shared/pages-types';
import {
  PAGE_VIDEO_ACK_MESSAGE, PAGE_VIDEO_EVENT_MESSAGE, PAGE_VIDEO_START_MESSAGE, PAGE_VIDEO_STOP_MESSAGE,
} from './page-theme';

export const VIDEO_PING_MS = 20_000;
/** Cap on ICE gathering before the offer goes. */
export const ICE_GATHER_CAP_MS = 3_000;
/** Main ends a video at this too. */
export const VIDEO_MAX_MS = 5 * 60_000;
/** Answered but no picture for this long: stopped. */
const NO_PICTURE_MS = 15_000;
/** No frame callback for this long while the track is live: switch to the track processor. */
const STALL_MS = 3_000;
/** At most ~15 pictures a second reach the page. */
const MIN_FRAME_GAP_MS = 66;
const MAX_FRAME_WIDTH = 1280;
/** 'disconnected' for this long ends it (it may reconnect sooner). */
export const DISCONNECT_MS = 10_000;
/** Playing but no picture for this long ends it. */
export const QUIET_MS = 15_000;
const HIDDEN_WHY = 'paused while the page was hidden';
const MAX_LOCAL = 4;

type VideoState = 'starting' | 'playing' | 'stopped';

/** The slice of RTCPeerConnection the hub uses (tests pass fakes). */
export interface PeerLike {
  addTransceiver(kind: 'audio' | 'video', init: { direction: 'recvonly' }): unknown;
  createDataChannel(label: string): unknown;
  createOffer(): Promise<{ type?: string; sdp?: string }>;
  setLocalDescription(d: { type?: string; sdp?: string }): Promise<void>;
  setRemoteDescription(d: { type: 'answer'; sdp: string }): Promise<void>;
  addIceCandidate(c: unknown): Promise<void>;
  close(): void;
  readonly localDescription: { sdp?: string } | null;
  readonly iceGatheringState: string;
  readonly connectionState: string;
  addEventListener(type: string, cb: (e: any) => void): void;
  removeEventListener(type: string, cb: (e: any) => void): void;
}
export interface VideoElLike {
  srcObject: unknown;
  muted: boolean;
  readyState: number;
  play(): Promise<void> | void;
  remove(): void;
  requestVideoFrameCallback?: (cb: () => void) => number;
  cancelVideoFrameCallback?: (h: number) => void;
}

export interface VideoHostDeps {
  createPeer: () => PeerLike;
  createVideoEl: () => VideoElLike;
  createBitmap: (source: unknown, opts?: { resizeWidth: number; resizeQuality: 'low' }) => Promise<ImageBitmap>;
  /** Chromium's track reader: the fallback if the callback stalls. */
  createProcessor?: (track: unknown) => { read: () => Promise<{ done: boolean; value?: { close(): void } }>; cancel: () => void } | null;
}

function defaultDeps(): VideoHostDeps {
  return {
    createPeer: () => new RTCPeerConnection() as unknown as PeerLike,
    createVideoEl: () => {
      const el = document.createElement('video');
      el.muted = true; el.playsInline = true; el.autoplay = true;
      // Not display:none or off-screen: browsers may stop decoding it. 2px transparent instead.
      el.setAttribute('aria-hidden', 'true');
      el.style.cssText = 'position:fixed;left:0;top:0;width:2px;height:2px;opacity:0;pointer-events:none;z-index:-1';
      document.body.appendChild(el);
      return el as unknown as VideoElLike;
    },
    createBitmap: (source, o) => (o ? createImageBitmap(source as ImageBitmapSource, o) : createImageBitmap(source as ImageBitmapSource)),
    createProcessor: (track) => {
      const P = (globalThis as any).MediaStreamTrackProcessor;
      if (!P) return null;
      const reader = new P({ track }).readable.getReader();
      return { read: () => reader.read(), cancel: () => { void reader.cancel().catch(() => {}); } };
    },
  };
}

interface Entry {
  mainId: string | null;
  /** Bumped at start and stop, so a late answer is dropped. */
  attempt: number;
  pc: PeerLike | null;
  el: VideoElLike | null;
  state: VideoState;
  remoteSet: boolean;
  queued: unknown[];
  /** The frame number the page still owes an ack for (0 = none). */
  outstanding: number;
  seq: number;
  /** Last picture from the camera, and last bitmap made. */
  lastFrameAt: number;
  lastBitmapAt: number;
  stopPump: (() => void) | null;
  timers: { max?: ReturnType<typeof setTimeout>; nopic?: ReturnType<typeof setTimeout>; stall?: ReturnType<typeof setInterval>; disc?: ReturnType<typeof setTimeout>; quiet?: ReturnType<typeof setInterval> };
}

export interface PageVideoHub {
  /** True when the message was a video message. */
  handleFrameMessage(data: { type?: unknown; [k: string]: unknown }): boolean;
  dispose(): void;
}

export function createPageVideoHub(opts: {
  pageId: string;
  /** Shared with the socket hub, so main sees one frame. */
  frame: string;
  bridge: () => PagesBridge | undefined;
  /** False = the frame is gone: close what was being sent. */
  post: (message: unknown, transfer?: Transferable[]) => boolean | void;
  isHidden?: () => boolean;
  deps?: Partial<VideoHostDeps>;
  /** The approved device line's camera profile, by connection id (step 1b): what the
   *  offer receives and which data channel it opens. Absent: Nest's audio + video +
   *  `dataSendChannel`, as before. */
  profileOf?: (connection: string) => VideoProfile | undefined;
}): PageVideoHub {
  const deps = { ...defaultDeps(), ...opts.deps };
  const local = new Map<string, Entry>();
  const byMain = new Map<string, string>();
  const hidden = opts.isHidden ?? (() => typeof document !== 'undefined' && document.visibilityState === 'hidden');
  let disposed = false;
  let starting = 0;
  /** A pushed event can beat the start's own answer. */
  const early = new Map<string, PageSocketEvent[]>();
  let pinger: ReturnType<typeof setInterval> | null = null;
  let unsubscribe: (() => void) | null = null;

  const call = (video: string): PageVideoCall => ({ page: opts.pageId, frame: opts.frame, video });
  const tell = (id: string, state: VideoState, why?: string) => {
    const e = local.get(id);
    if (e) e.state = state;
    opts.post({ type: PAGE_VIDEO_EVENT_MESSAGE, id, kind: 'state', state, ...(why ? { why } : {}) });
  };

  const syncPinger = () => {
    const wanted = !disposed && !hidden() && [...local.values()].some((e) => e.mainId !== null);
    if (!wanted) { if (pinger !== null) { clearInterval(pinger); pinger = null; } return; }
    if (pinger !== null) return;
    pinger = setInterval(() => {
      const b = opts.bridge();
      for (const [id, e] of [...local]) {
        if (e.mainId === null) continue;
        // Main answers {ok:false} for a video it ended silently; ignoring that froze the picture.
        void b?.videoPing?.(call(e.mainId))?.then((r) => {
          if (r && r.ok === false && local.get(id) === e) end(id, 'The video stopped.', { tellMain: false, tellPage: true });
        }).catch(() => { /* the next ping retries */ });
      }
    }, VIDEO_PING_MS);
  };

  /** Releases locally; does not talk to main. */
  const teardown = (e: Entry) => {
    e.attempt++;
    e.stopPump?.(); e.stopPump = null;
    for (const k of Object.keys(e.timers) as Array<keyof Entry['timers']>) { clearTimeout(e.timers[k] as any); clearInterval(e.timers[k] as any); e.timers[k] = undefined; }
    try { e.pc?.close(); } catch { /* already closed */ }
    e.pc = null;
    if (e.el) { try { e.el.srcObject = null; } catch { /* gone */ } try { e.el.remove(); } catch { /* gone */ } e.el = null; }
    e.queued = [];
  };
  const end = (id: string, why: string | null, opts2: { tellMain: boolean; tellPage: boolean }) => {
    const e = local.get(id);
    if (!e) return;
    local.delete(id);
    const main = e.mainId; e.mainId = null;
    teardown(e);
    if (main !== null) { byMain.delete(main); if (opts2.tellMain) void opts.bridge()?.videoStop?.(call(main))?.catch(() => { /* gone */ }); }
    if (opts2.tellPage) opts.post({ type: PAGE_VIDEO_EVENT_MESSAGE, id, kind: 'state', state: 'stopped', ...(why ? { why } : {}) });
    syncPinger();
  };

  // One picture out at a time; a bitmap that cannot be sent is closed, never leaked.
  const send = async (id: string, e: Entry, source: unknown, release?: () => void) => {
    // Read by the quiet watchdog.
    e.lastFrameAt = Date.now();
    if (e.outstanding !== 0 || disposed || local.get(id) !== e) { release?.(); return; }
    // Checked before a bitmap is made, so a fast camera costs no wasted copies.
    if (e.lastFrameAt - e.lastBitmapAt < MIN_FRAME_GAP_MS) { release?.(); return; }
    e.lastBitmapAt = e.lastFrameAt;
    const n = ++e.seq;
    e.outstanding = n;
    let bitmap: ImageBitmap;
    const s = source as { videoWidth?: number; displayWidth?: number; codedWidth?: number };
    const width = s.videoWidth || s.displayWidth || s.codedWidth || 0;
    try { bitmap = await deps.createBitmap(source, width > MAX_FRAME_WIDTH ? { resizeWidth: MAX_FRAME_WIDTH, resizeQuality: 'low' } : undefined); }
    catch { e.outstanding = 0; release?.(); return; }
    release?.();
    if (disposed || local.get(id) !== e || e.outstanding !== n) { bitmap.close(); if (e.outstanding === n) e.outstanding = 0; return; }
    if (e.state !== 'playing') {
      tell(id, 'playing');
      // The no-picture timer is gone after the first picture, so this catches a camera going quiet.
      e.timers.quiet = setInterval(() => {
        if (Date.now() - e.lastFrameAt >= QUIET_MS) end(id, 'The camera stopped sending pictures.', { tellMain: true, tellPage: true });
      }, 1000);
    }
    if (e.timers.nopic) { clearTimeout(e.timers.nopic); e.timers.nopic = undefined; }
    // Posting to a gone frame does not throw, so check the return or the pump waits forever.
    let posted = false;
    try { posted = opts.post({ type: PAGE_VIDEO_EVENT_MESSAGE, id, kind: 'frame', n, bitmap }, [bitmap]) !== false; } catch { /* treated as not posted */ }
    if (!posted) { bitmap.close(); e.outstanding = 0; }
  };

  const startPump = (id: string, e: Entry, track: unknown) => {
    const el = e.el;
    if (!el) return;
    let lastCb = Date.now();
    let stopped = false;
    let usingProcessor = false;
    const cancels: Array<() => void> = [];
    e.stopPump = () => { stopped = true; for (const c of cancels.splice(0)) c(); };
    const rvfc = () => {
      if (stopped || usingProcessor) return;
      const handle = el.requestVideoFrameCallback!(() => { lastCb = Date.now(); void send(id, e, el); rvfc(); });
      cancels[0] = () => el.cancelVideoFrameCallback?.(handle);
    };
    const processor = (): boolean => {
      const proc = deps.createProcessor?.(track);
      if (!proc) return false;
      usingProcessor = true;
      cancels.push(() => proc.cancel());
      void (async () => {
        while (!stopped) {
          let r;
          try { r = await proc.read(); } catch { break; }
          if (r.done || !r.value) break;
          if (stopped) { try { r.value.close(); } catch { /* already closed */ } break; } // read just as we stopped
          const frame = r.value;
          void send(id, e, frame, () => frame.close());
        }
      })();
      return true;
    };
    if (typeof el.requestVideoFrameCallback === 'function') {
      rvfc();
      // A <video> callback may stall when unseen; then read the track directly.
      e.timers.stall = setInterval(() => {
        if (usingProcessor || stopped || Date.now() - lastCb < STALL_MS) return;
        cancels[0]?.();
        if (!processor()) rvfc();
      }, 1000);
    } else processor(); // else the no-picture timer ends it
  };

  const waitForIce = (pc: PeerLike) => new Promise<void>((resolve) => {
    if (pc.iceGatheringState === 'complete') { resolve(); return; }
    const done = () => { clearTimeout(cap); pc.removeEventListener('icegatheringstatechange', onChange); resolve(); };
    const onChange = () => { if (pc.iceGatheringState === 'complete') done(); };
    const cap = setTimeout(done, ICE_GATHER_CAP_MS);
    pc.addEventListener('icegatheringstatechange', onChange);
  });

  const applyEvent = (id: string, e: Entry, ev: PageSocketEvent) => {
    if (ev.kind === 'video-stopped') { end(id, ev.why || 'The video stopped.', { tellMain: false, tellPage: true }); return; }
    const pc = e.pc;
    if (!pc) return;
    const attempt = e.attempt;
    if (ev.kind === 'video-answer') {
      pc.setRemoteDescription({ type: 'answer', sdp: ev.answer }).then(async () => {
        if (e.attempt !== attempt) return;
        e.remoteSet = true;
        const q = e.queued; e.queued = [];
        for (const c of q) { try { await pc.addIceCandidate(c); } catch { /* one bad candidate is not the video */ } }
      }).catch(() => { if (e.attempt === attempt) end(id, 'The camera\'s answer could not be used.', { tellMain: true, tellPage: true }); });
    } else if (ev.kind === 'video-candidate') {
      let init: unknown;
      try { init = JSON.parse(ev.candidate); } catch { return; }
      if (!e.remoteSet) { if (e.queued.length < 64) e.queued.push(init); return; }
      void pc.addIceCandidate(init).catch(() => { /* ignore */ });
    }
  };

  const ensureSubscribed = () => {
    if (unsubscribe) return;
    unsubscribe = opts.bridge()?.onSocketEvent?.((ev: PageSocketEvent) => {
      if (disposed || (ev?.kind !== 'video-answer' && ev?.kind !== 'video-candidate' && ev?.kind !== 'video-stopped')) return;
      const id = byMain.get(ev.socket);
      if (!id) {
        // Keep a few early pushes, only while a start is in flight.
        if (starting > 0) { const list = early.get(ev.socket) ?? []; if (list.length < 64 && early.size < 16) { list.push(ev); early.set(ev.socket, list); } }
        return;
      }
      const e = local.get(id);
      if (e) applyEvent(id, e, ev);
    }) ?? null;
  };

  const begin = async (id: string, connection: string, target: string) => {
    const e = local.get(id);
    if (!e) return;
    const b = opts.bridge();
    if (!b?.videoStart) { end(id, 'This window cannot play camera video.', { tellMain: false, tellPage: true }); return; }
    ensureSubscribed();
    tell(id, 'starting');
    const attempt = ++e.attempt;
    const stale = () => disposed || local.get(id) !== e || e.attempt !== attempt;
    starting++;
    try {
      let offer: string;
      try {
        const pc = deps.createPeer();
        e.pc = pc;
        // Nest needs audio, video and a data channel named exactly this (the default); another camera's
        // profile names its own.
        const profile = opts.profileOf?.(connection);
        for (const kind of profile?.tracks ?? (['audio', 'video'] as const)) pc.addTransceiver(kind, { direction: 'recvonly' });
        const channel = profile?.dataChannel === undefined ? 'dataSendChannel' : profile.dataChannel;
        if (channel !== false) pc.createDataChannel(channel);
        pc.addEventListener('track', (ev: { track: unknown; streams?: unknown[] }) => {
          if (e.attempt !== attempt || !e.el) return;
          if ((ev.track as { kind?: string })?.kind !== 'video') return;
          const MS = (globalThis as any).MediaStream;
          e.el.srcObject = ev.streams?.[0] ?? (MS ? new MS([ev.track]) : null);
          void Promise.resolve(e.el.play()).catch(() => { /* a refusal shows as no picture */ });
          startPump(id, e, ev.track);
        });
        pc.addEventListener('connectionstatechange', () => {
          if (e.attempt !== attempt) return;
          if (pc.connectionState === 'failed') { end(id, 'The video connection to the camera failed.', { tellMain: true, tellPage: true }); return; }
          // 'disconnected' often heals; a camera that is gone stays so, so give it a grace period.
          if (pc.connectionState === 'disconnected') {
            if (e.timers.disc === undefined) e.timers.disc = setTimeout(() => end(id, 'The connection to the camera was lost.', { tellMain: true, tellPage: true }), DISCONNECT_MS);
          } else if (e.timers.disc !== undefined) { clearTimeout(e.timers.disc); e.timers.disc = undefined; }
        });
        e.el = deps.createVideoEl();
        const created = await pc.createOffer();
        await pc.setLocalDescription(created);
        await waitForIce(pc);
        offer = pc.localDescription?.sdp ?? created.sdp ?? '';
        if (!offer) throw new Error('no offer');
      } catch {
        if (!stale()) end(id, 'The video could not be set up in this window.', { tellMain: false, tellPage: true });
        return;
      }
      if (stale()) return;
      let result;
      try { result = await b.videoStart({ page: opts.pageId, frame: opts.frame, connection, target, offer }); }
      catch { result = { ok: false as const, message: 'The video could not be started.' }; }
      if (stale()) {
        // Stopped while main was answering: that video belongs to nobody.
        if (result.ok) void b.videoStop?.(call(result.video))?.catch(() => { /* gone */ });
        return;
      }
      if (!result.ok) { end(id, result.message, { tellMain: false, tellPage: true }); return; }
      e.mainId = result.video;
      byMain.set(result.video, id);
      e.timers.max = setTimeout(() => end(id, 'The video reached its 5-minute limit. Play again to keep watching.', { tellMain: true, tellPage: true }), VIDEO_MAX_MS);
      e.timers.nopic = setTimeout(() => end(id, 'The camera did not start playing.', { tellMain: true, tellPage: true }), NO_PICTURE_MS + ICE_GATHER_CAP_MS);
      syncPinger();
      const pending = early.get(result.video);
      early.delete(result.video);
      for (const ev of pending ?? []) { const cur = local.get(id); if (cur) applyEvent(id, cur, ev); }
    } finally { if (--starting === 0) early.clear(); }
  };

  const onVisibility = () => {
    if (disposed) return;
    // Do not reopen on show: the card offers Play again.
    if (hidden()) for (const id of [...local.keys()]) end(id, HIDDEN_WHY, { tellMain: true, tellPage: true });
    syncPinger();
  };
  if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility);

  return {
    handleFrameMessage(d) {
      const type = d.type;
      if (type !== PAGE_VIDEO_START_MESSAGE && type !== PAGE_VIDEO_STOP_MESSAGE && type !== PAGE_VIDEO_ACK_MESSAGE) return false;
      if (disposed) return true;
      const id = d.id;
      // The page's script wrote these: assume nothing.
      if (typeof id !== 'string' || !id || id.length > 64) return true;
      if (type === PAGE_VIDEO_START_MESSAGE) {
        if (local.has(id)) return true; // a repeat: its handle already hears the answer
        // Answer, or the page's video stays 'starting' forever.
        if (local.size >= MAX_LOCAL) { opts.post({ type: PAGE_VIDEO_EVENT_MESSAGE, id, kind: 'state', state: 'stopped', why: `A page may play at most ${MAX_LOCAL} videos at once.` }); return true; }
        if (typeof d.connection !== 'string' || !d.connection || d.connection.length > 64 || typeof d.target !== 'string' || !d.target || d.target.length > 128) {
          opts.post({ type: PAGE_VIDEO_EVENT_MESSAGE, id, kind: 'state', state: 'stopped', why: 'That page asked for a video the app could not read.' });
          return true;
        }
        local.set(id, { mainId: null, attempt: 0, pc: null, el: null, state: 'starting', remoteSet: false, queued: [], outstanding: 0, seq: 0, lastFrameAt: 0, lastBitmapAt: -Infinity, stopPump: null, timers: {} });
        if (hidden()) { end(id, HIDDEN_WHY, { tellMain: false, tellPage: true }); return true; }
        void begin(id, d.connection, d.target);
        return true;
      }
      if (type === PAGE_VIDEO_STOP_MESSAGE) { end(id, null, { tellMain: true, tellPage: false }); return true; }
      // Only the outstanding picture can be acked.
      const e = local.get(id);
      if (e && typeof d.n === 'number' && d.n === e.outstanding) e.outstanding = 0;
      return true;
    },
    dispose() {
      if (disposed) return;
      // Tell the page, or a 'playing' card shows a frozen picture.
      for (const id of [...local.keys()]) end(id, 'This page is not on screen any more, so its video stopped.', { tellMain: true, tellPage: true });
      disposed = true;
      if (pinger !== null) { clearInterval(pinger); pinger = null; }
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility);
      unsubscribe?.(); unsubscribe = null;
      local.clear(); byMain.clear(); early.clear();
    },
  };
}
