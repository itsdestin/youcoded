import { contextBridge, ipcRenderer, IpcRendererEvent, webFrame, webUtils } from 'electron';
import type { AttentionSummary, AttentionPresence, AttentionReport, TranscriptEvent } from '../shared/types';
import type { FirstRunState } from '../shared/first-run-types';
import type { ChatGptAccountStatus } from '../shared/chatgpt-types';
import type { PreloadBridge } from '../shared/backend-contract';
// WHY these may be runtime imports: scripts/build-preload.mjs bundles this file into one, because Electron's sandboxed
// preload can require nothing but `electron`.
import { IPC } from '../shared/backend-contract';
import { DESKTOP_WINDOW_CAPABILITIES, PROTOCOL_VERSION } from '../shared/capabilities';
import { bridgeMethods } from '../shared/bridge-methods';

// Buddy geometry is in native DIPs, so its CSS pixels must stay 100% even when the main window is zoomed.
// webFrame zoom is per frame, unlike webContents' host zoom; reapply on every preload.
const buddyMode = new URLSearchParams(location.search).get('mode');
if (['buddy-mascot', 'buddy-chat', 'buddy-bar'].includes(buddyMode ?? '')) {
  webFrame.setZoomFactor(1);
}


// The pushes `session.play` may replay. Security: a list, so a reply cannot make this window emit an arbitrary channel.
const PLAYABLE_PUSHES = new Set<string>([
  'transcript:event', 'hook:event', 'hook:replay-complete', 'specialists:event',
  'native:shell-event', 'native:session-context', 'native:permission-mode', 'native:model-state',
  'session:live', 'session:permission-mode',
  // An Antigravity chat's mode, model and context size reach a reloaded window only here.
  // tests/preload-session-play.test.ts pins every kept push as playable.
  'agy:side-update',
]);

// ── Hitch recorder, renderer half (main half: hitch-recorder.ts) ────────────────────────
// Only observes slow frames and interactions; never reads text, keys or element content.
// Desktop only: nothing is added to window.claude.
interface HitchEnv {
  PerformanceObserver: any;
  perf: { timeOrigin: number; now?: () => number; getEntriesByType(t: string): any[]; getEntriesByName(n: string): any[] }; // not `performance:` — mock-shim-window.test.ts finds the bridge's namespace by that name
  document: any;
  window: any;
  now: () => number;
  setTimeout: (f: () => void, ms: number) => unknown;
  send: (batch: unknown) => void;
  mode: string | null;
  /** This page's own directory URL: only scripts under it are named. */
  base: string;
  /** Switch marks (below). All optional: a window without them simply records no switches. */
  raf?: (f: () => void) => unknown;
  cancelRaf?: (h: unknown) => void;
  clearTimeout?: (h: unknown) => void;
  MutationObserver?: any;
}
const MAX_PLAUSIBLE = 120_000; // ms: a 'frame' longer than 2 min means the computer slept, not that the page hitched
const HITCH_EVENTS = ['keydown', 'pointerdown', 'pointerup', 'click', 'input'];
export function installHitchRecorder(env: HitchEnv): { mode: string } | null {
  const PO = env.PerformanceObserver;
  if (!PO) return null;
  const supported: string[] = PO.supportedEntryTypes || [];
  const mode = supported.includes('long-animation-frame') ? 'loaf' : supported.includes('longtask') ? 'longtask' : 'none';
  if (mode === 'none') return { mode };
  let buf: any[] = [], swBuf: any[] = []; // switch lines have their own array and cap (switch marks block)
  let tally = { f: 0, fms: 0, over: 0, oms: 0 }; // 50-100 ms frames (count, summed ms); entries past the rate limit (count, summed ms)
  let dropped = 0;
  let timer: unknown = null;
  let winStart = 0, winCount = 0, severeCount = 0;
  // Small entries must not crowd out severe ones; main enforces the same limit.
  const SEVERE_PER_MIN = 5, SEVERE_MS = 1000;
  let elsAt = -1e9;
  let els = 0;
  let startupSent = false;
  let sw: any = null; // the switch in flight, or null (switch marks block below)
  let swOver = 0; // switch lines the window itself dropped over its own cap, for the next batch
  const r = (n: unknown) => (typeof n === 'number' && isFinite(n) ? Math.round(n) : 0);
  const kindOf = (t: any): string => {
    try {
      if (!t || !t.closest) return 'other';
      if (t.closest('.xterm')) return 'terminal';
      if (t.closest('textarea,input,[contenteditable="true"]')) return 'text-input';
      if (t.closest('[data-chat-session-id]')) return 'chat';
    } catch { /* detached node */ }
    return 'other';
  };
  // Privacy: only the app's own scripts are named; Chromium reports user files too.
  const own = (u: unknown): boolean => typeof u === 'string' && (u === '' || /^(data|blob):/.test(u) || u.startsWith(env.base));
  const base = (u: unknown): string => {
    if (typeof u !== 'string' || !u || /^(data|blob):/.test(u)) return 'inline'; // never carry inline/blob content
    if (!u.startsWith(env.base)) return 'other';
    return u.split(/[?#]/)[0].split('/').pop()!.slice(0, 60);
  };
  // Privacy: reduce the invoker to a shape that cannot carry user data.
  const invoker = (type: unknown, raw: unknown): string => {
    if (type === 'classic-script' || type === 'module-script') return '';
    const v = String(raw || '').slice(0, 200);
    if (/[/?\s\\]|:\/\//.test(v)) return 'url';
    const el = /^([A-Za-z][A-Za-z0-9-]*)[#.].*\.(on[a-z]+)$/.exec(v);
    if (el) return `${el[1]}.${el[2]}`;
    const plain = v.replace(/#.*$/, '');
    return /^[A-Za-z0-9_.:-]{1,60}$/.test(plain) && /^[A-Za-z]+(?:[.:][A-Za-z]+)?$/.test(plain) && !/^[A-Z]+\.[a-z-]+$/.test(plain) ? plain : plain ? 'other' : '';
  };
  // No layout reads; the element count walks the tree, so it is cached 10 s.
  const ctx = () => {
    const d = env.document;
    const t = env.now();
    if (t - elsAt > 10_000) { elsAt = t; try { els = d.getElementsByTagName('*').length; } catch { els = 0; } }
    return {
      vis: d.visibilityState, foc: !!d.hasFocus(), vm: d.documentElement?.dataset?.viewMode,
      // Which right-side pane is open (App.tsx sets <html data-pane>: files / browser / game), so a pane's freezes are not filed under "chat".
      pane: d.documentElement?.dataset?.pane,
      dlg: !!d.querySelector('[role="dialog"]'), scr: !!d.querySelector('[data-screen-open="true"]'),
      dpr: env.window.devicePixelRatio, els,
    };
  };
  const flush = () => {
    timer = null;
    if (!buf.length && !swBuf.length && !tally.f && !tally.over && !dropped && !swOver) return;
    const batch = { v: 1, mode, kind: env.mode, entries: buf, sw: swBuf, swOver, tally, dropped };
    buf = []; swBuf = []; swOver = 0; tally = { f: 0, fms: 0, over: 0, oms: 0 }; dropped = 0;
    try { env.send(batch); } catch { /* instrumentation never throws into the app */ }
  };
  const arm = () => { if (!timer) timer = env.setTimeout(flush, 5000); };
  const keep = (e: any) => {
    const t = env.now();
    if (t - winStart >= 60_000) { winStart = t; winCount = 0; severeCount = 0; }
    if (winCount < 30) winCount++;
    else if (e.d >= SEVERE_MS && severeCount < SEVERE_PER_MIN) severeCount++;
    else { tally.over++; tally.oms += r(e.d); arm(); return; }
    e.ctx = ctx();
    if (buf.length >= 200) { buf.shift(); dropped++; }
    buf.push(e);
    arm();
  };
  const t0 = (e: any) => r(env.perf.timeOrigin + e.startTime);
  // ── Switch marks: one `switch` line per session switch (docs/hitch-recorder.md) ────────
  // The page (renderer/state/switch-marks.ts) sends a DOM event with a JSON STRING detail (objects do not cross
  // worlds). The session id only finds the pane, never leaves. All observers are torn down when the switch ends.
  const SW_QUIET_MS = 150;
  const SW_CAP_MS = 3000;
  const SW_PER_MIN = 120;
  const SW_CAUSES = ['pill', 'menu', 'key', 'drawer', 'auto', 'other'];
  const SW_KINDS = ['claude', 'native', 'shell', 'antigravity']; // WHY listed: an unlisted kind is recorded as 'claude'
  const SW_ID_RE = /^[A-Za-z0-9_:.-]{1,100}$/;
  const pnow = (): number => (typeof env.perf.now === 'function' ? env.perf.now() : env.now() - env.perf.timeOrigin);
  const visited = new Set<string>(); // sessions this window has shown (memory only; never written)
  let lastSwitchStart = -1;
  let swWinStart = 0;
  let swWinCount = 0;
  let swToken = 0;
  let frameObs: any = null;
  let evObs: any = null;
  const paneOf = (id: string): any => {
    try { return env.document.querySelector(`[data-chat-session-id="${id}"]`); } catch { return null; }
  };
  // Entries are siblings under one parent: the first one is near the top of the markup, so this is O(1) however long the chat is.
  const entriesIn = (pane: any): number | null => {
    try {
      if (!pane) return null;
      const first = pane.querySelector('.timeline-entry');
      return first && first.parentElement ? first.parentElement.childElementCount : 0;
    } catch { return null; }
  };
  const drain = (obs: any, handler: (l: any) => void) => {
    // Entries the browser has queued but not yet delivered belong to this switch: take them now rather than lose them.
    try { const recs = obs && obs.takeRecords ? obs.takeRecords() : []; if (recs.length) handler({ getEntries: () => recs }); } catch { /* ignore */ }
  };
  const swTeardown = (x: any) => {
    try { x.mo && x.mo.disconnect(); } catch { /* ignore */ }
    try { x.lso && x.lso.disconnect(); } catch { /* ignore */ }
    x.mo = null; x.lso = null; x.pane = null;
    const ct = env.clearTimeout, cr = env.cancelRaf;
    if (ct) { if (x.capT) ct(x.capT); if (x.quietT) ct(x.quietT); if (x.ffT) ct(x.ffT); }
    if (cr && x.rafH) cr(x.rafH);
    x.capT = x.quietT = x.ffT = x.rafH = null;
  };
  const swEnd = (end: string, settleAt?: number) => {
    const x = sw;
    if (!x) return;
    const endAt = settleAt ?? pnow();
    // Drain while `sw` is still set: the handlers file entries under it.
    drain(frameObs, onFramesOrTasks);
    drain(evObs, onEvents);
    sw = null; // from here nothing re-enters while the record is built
    if (x.mo) { try { const recs = x.mo.takeRecords(); x.mutN += recs.length; } catch { /* ignore */ } }
    if (x.lso) drain(x.lso, (l: any) => noteShifts(x, l));
    let loaf = 0, loafMs = 0, ind: number | null = null;
    for (const [st, du] of x.frames) if (st + du >= x.t0 && st <= endAt + 50) { loaf++; loafMs += du; }
    for (const [st, dl] of x.evs) if (st >= x.t0 - 1 && st <= endAt + 50) ind = Math.max(ind ?? 0, dl);
    const e2 = x.vm === 'chat' ? entriesIn(paneOf(x.id)) : null;
    swTeardown(x);
    const settled = end === 'settled';
    const line = {
      t: r(env.perf.timeOrigin + x.t0), cause: x.cause, vm: x.vm, dk: x.dk, str: x.str, cold: x.cold, open: x.open,
      ff: x.ff === null ? null : r(x.ff - x.t0), st: settled ? r(Math.max(x.ff ?? 0, endAt) - x.t0) : null,
      end, e1: x.e1, e2, mut: Math.min(x.mutN, 1e7), ls: x.ls, lsv: Math.round(x.lsv * 1000) / 1000,
      loaf, loafMs: r(loafMs), ind: ind === null ? null : r(ind), gap: x.gap, drain: x.drain,
    };
    const t = env.now();
    if (t - swWinStart >= 60_000) { swWinStart = t; swWinCount = 0; }
    if (swWinCount >= SW_PER_MIN) { swOver++; arm(); return; } // window-side cap; main enforces its own
    swWinCount++;
    if (swBuf.length >= 200) { swBuf.shift(); dropped++; }
    swBuf.push(line);
    arm();
  };
  const noteShifts = (x: any, list: any) => {
    for (const e of list.getEntries()) {
      // Chat view: only shifts inside the new pane count, or the session strip resizing would read as "still changing".
      // "Caused by input" shifts count: the switch is the input.
      if (x.vm === 'chat') {
        const pane = x.pane;
        const srcs = e.sources;
        if (!pane || !srcs || !Array.prototype.some.call(srcs, (s: any) => s && s.node && pane.contains(s.node))) continue;
      }
      x.ls++; x.lsv += Number(e.value) || 0;
      if (x.vm === 'chat' && typeof e.startTime === 'number') x.lastChange = Math.max(x.lastChange, e.startTime);
    }
  };
  /** Chat view: the pane is quiet once nothing has changed for SW_QUIET_MS; checked by ONE timer that re-arms itself. */
  const swQuietCheck = (token: number) => {
    const x = sw;
    if (!x || x.token !== token) return;
    x.quietT = null;
    // Pull in changes the browser has not yet delivered before judging "quiet".
    if (x.mo) { try { const recs = x.mo.takeRecords(); if (recs.length) { x.mutN += recs.length; x.lastChange = pnow(); } } catch { /* ignore */ } }
    if (x.lso) drain(x.lso, (l: any) => noteShifts(x, l));
    const wait = x.lastChange + SW_QUIET_MS - pnow();
    if (wait > 1) { x.quietT = env.setTimeout(() => swQuietCheck(token), Math.ceil(wait)); return; }
    swEnd('settled', Math.max(x.ff ?? 0, x.lastChange));
  };
  const swFirstFrame = (token: number) => {
    const x = sw;
    if (!x || x.token !== token) return;
    x.ff = pnow();
    x.ffT = null;
    if (x.vm === 'chat') {
      const pane = paneOf(x.id);
      x.e1 = entriesIn(pane);
      if (pane) x.pane = pane;
      if (!x.mo && pane && env.MutationObserver) armMutations(x, pane, token);
      x.quietT = env.setTimeout(() => swQuietCheck(token), SW_QUIET_MS);
    } else if (x.termAt !== null) {
      swEnd('settled', Math.max(x.ff, x.termAt));
    }
    // Terminal view otherwise waits for the page's "drained" event, or the cap.
  };
  const armMutations = (x: any, pane: any, token: number) => {
    try {
      x.mo = new env.MutationObserver((recs: any[]) => {
        if (!sw || sw.token !== token) return;
        sw.mutN += recs.length;
        sw.lastChange = pnow();
      });
      x.mo.observe(pane, { childList: true, subtree: true, characterData: true });
    } catch { x.mo = null; }
  };
  const swStart = (d: any) => {
    const now = pnow();
    if (sw) swEnd('interrupted');
    const id = typeof d.id === 'string' && SW_ID_RE.test(d.id) ? d.id : '';
    const cold = !visited.has(id);
    if (id) { if (visited.size >= 500) visited.clear(); visited.add(id); } // 500 is far past any real window; a clear only makes a few revisits read as first visits
    if (d.r !== 1) return; // the page marks a first selection / not-a-switch with r = 0: remembered as visited, not recorded
    if (env.document.visibilityState === 'hidden') return; // no frames are produced for a hidden page: nothing a person could feel
    const vm = d.vm === 'terminal' ? 'terminal' : 'chat';
    // The page's own event timestamp (same clock as performance.now()) when it is plausible, else "now".
    const t0 = typeof d.t === 'number' && isFinite(d.t) && d.t <= now + 5 && d.t >= now - 5000 ? d.t : now;
    const gap = lastSwitchStart >= 0 ? Math.min(3_600_000, Math.max(0, r(t0 - lastSwitchStart))) : null;
    lastSwitchStart = t0;
    const token = ++swToken;
    const x: any = {
      token, id, t0, vm, cold, gap, q: typeof d.q === 'number' ? d.q : 0, // q = the page's own switch number: a drained report for an older switch must not settle this one
      cause: SW_CAUSES.includes(d.c) ? d.c : 'other',
      dk: SW_KINDS.includes(d.k) ? d.k : 'claude',
      str: d.s === 1, open: Math.max(0, Math.min(10_000, r(d.n))),
      drain: vm === 'terminal' && typeof d.dr === 'number' && isFinite(d.dr) && d.dr >= 0 ? Math.min(1e9, r(d.dr)) : null,
      ff: null, e1: null, mutN: 0, ls: 0, lsv: 0, lastChange: now,
      // Terminal view with no terminal show reported (a native session's terminal that was never mounted): nothing to wait for.
      termAt: vm === 'terminal' && typeof d.dr !== 'number' ? now : null,
      frames: [], evs: [], pane: null, mo: null, lso: null, capT: null, quietT: null, ffT: null, rafH: null,
    };
    sw = x;
    try {
      if (vm === 'chat') x.pane = paneOf(id);
      if (env.MutationObserver && x.pane) armMutations(x, x.pane, token);
      if ((env.PerformanceObserver.supportedEntryTypes || []).includes('layout-shift')) {
        x.lso = new env.PerformanceObserver((l: any) => { if (sw && sw.token === token) noteShifts(sw, l); });
        x.lso.observe({ type: 'layout-shift' });
      }
    } catch { /* an observer that cannot be created just means fewer counts */ }
    // First frame = the first TASK after the next rAF (rAF itself runs before the frame is drawn).
    const raf = env.raf;
    const afterFrame = () => { x.ffT = env.setTimeout(() => swFirstFrame(token), 0); };
    if (raf) x.rafH = raf(afterFrame); else afterFrame();
    x.capT = env.setTimeout(() => {
      if (!sw || sw.token !== token) return;
      swEnd(sw.str ? 'streaming' : 'cap');
    }, Math.max(1, Math.ceil(SW_CAP_MS - (now - t0))));
  };
  const parse = (e: any): any => {
    try {
      const raw = e && e.detail;
      if (typeof raw !== 'string' || raw.length > 600) return null;
      const d = JSON.parse(raw);
      return d && typeof d === 'object' && !Array.isArray(d) ? d : null;
    } catch { return null; }
  };
  const swHeard = (e: any) => { const d = parse(e); if (d) { try { swStart(d); } catch { sw = null; } } };
  const swNoSession = () => { if (sw) swEnd('closed'); }; // the last session went away mid-switch
  const swTermDrained = (e: any) => {
    const d = parse(e);
    const x = sw;
    if (!d || !x || d.q !== x.q || x.vm !== 'terminal' || x.termAt !== null) return;
    x.termAt = pnow();
    if (x.ff !== null) swEnd('settled', Math.max(x.ff, x.termAt));
  };
  const swVisibility = () => { if (sw && env.document.visibilityState === 'hidden') swEnd('hidden'); };
  const onFramesOrTasks = (l: any) => (mode === 'loaf' ? onFrames(l) : onTasks(l));
  const onFrames = (list: any) => {
    for (const e of list.getEntries()) {
      if (e.duration > MAX_PLAUSIBLE) continue; // spans a suspend/resume: not a hitch
      if (sw && sw.frames.length < 200) sw.frames.push([e.startTime, e.duration]); // switch marks: long frames seen while a switch is open
      if (e.duration < 100) { tally.f++; tally.fms += r(e.duration); arm(); continue; }
      const sl = e.styleAndLayoutStart > 0 ? e.startTime + e.duration - e.styleAndLayoutStart : 0;
      const rd = e.renderStart > 0 && e.styleAndLayoutStart > e.renderStart ? e.styleAndLayoutStart - e.renderStart : 0;
      const sc = (e.scripts ? Array.from(e.scripts as any[]) : []).sort((a: any, b: any) => b.duration - a.duration).slice(0, 3).map((s: any) => ({
        it: String(s.invokerType || '').slice(0, 40), iv: invoker(s.invokerType, s.invoker),
        fn: own(s.sourceURL) ? String(s.sourceFunctionName || '').slice(0, 60) : '', src: base(s.sourceURL), pos: r(s.sourceCharPosition),
        d: r(s.duration), fl: r(s.forcedStyleAndLayoutDuration),
      }));
      keep({ k: 'frame', t: t0(e), d: r(e.duration), b: r(e.blockingDuration), sl: r(sl), rd: r(rd), inp: e.firstUIEventTimestamp > 0, sc });
    }
  };
  const onTasks = (list: any) => {
    for (const e of list.getEntries()) {
      if (e.duration > MAX_PLAUSIBLE) continue;
      if (e.duration < 100) { tally.f++; tally.fms += r(e.duration); arm(); } else keep({ k: 'task', t: t0(e), d: r(e.duration) });
    }
  };
  const onEvents = (list: any) => {
    for (const e of list.getEntries()) {
      if (!HITCH_EVENTS.includes(e.name) || e.duration > MAX_PLAUSIBLE) continue; // interactions only: no mouseover/pointermove noise
      if (sw && sw.evs.length < 100) sw.evs.push([e.startTime, e.processingStart - e.startTime]); // switch marks: worst slow-input delay
      keep({
        k: 'event', t: t0(e), type: e.name, d: r(e.duration), delay: r(e.processingStart - e.startTime),
        proc: r(e.processingEnd - e.processingStart), pres: r(e.startTime + e.duration - e.processingEnd), tgt: kindOf(e.target),
      });
    }
  };
  try {
    if (mode === 'loaf') { frameObs = new PO(onFrames); frameObs.observe({ type: 'long-animation-frame', buffered: true }); }
    else { frameObs = new PO(onTasks); frameObs.observe({ type: 'longtask', buffered: true }); }
    if (supported.includes('event')) { evObs = new PO(onEvents); evObs.observe({ type: 'event', durationThreshold: 104 }); }
  } catch { return { mode: 'none' }; }
  env.window.addEventListener('pagehide', flush);
  try {
    env.document.addEventListener?.('yc:switch', swHeard);
    env.document.addEventListener?.('yc:switch-term', swTermDrained);
    env.document.addEventListener?.('yc:switch-none', swNoSession);
    env.document.addEventListener?.('visibilitychange', swVisibility);
  } catch { /* ignore */ }
  // One-shot, 10 s after load: the app's own yc:* marks and first paint, once per window.
  env.setTimeout(() => {
    if (startupSent) return;
    startupSent = true;
    try {
      const marks: Record<string, number> = {};
      for (const m of env.perf.getEntriesByType('mark')) if (typeof m.name === 'string' && m.name.startsWith('yc:')) marks[m.name] = r(m.startTime);
      const fcp = env.perf.getEntriesByName('first-contentful-paint')[0];
      env.send({ v: 1, mode, kind: env.mode, entries: [], tally: { f: 0, fms: 0, over: 0, oms: 0 }, dropped: 0, startup: { marks, fcp: fcp ? r(fcp.startTime) : null } });
    } catch { /* ignore */ }
  }, 10_000);
  return { mode };
}
// YOUCODED_HITCH_LOG=0 switches the whole recorder off (main drops the channel too).
if (process.env.YOUCODED_HITCH_LOG !== '0') {
  try {
    installHitchRecorder({
      PerformanceObserver, perf: performance, document, window, now: () => Date.now(),
      setTimeout: (f, ms) => setTimeout(f, ms),
      send: (batch) => ipcRenderer.send(IPC.PERF_HITCH_BATCH, batch),
      raf: (f) => (typeof requestAnimationFrame === 'function' ? requestAnimationFrame(f) : setTimeout(f, 16)),
      cancelRaf: (h) => { if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(h as number); else clearTimeout(h as any); },
      clearTimeout: (h) => clearTimeout(h as any),
      MutationObserver: typeof MutationObserver === 'function' ? MutationObserver : undefined,
      mode: new URLSearchParams(location.search).get('mode'),
      base: location.href.split(/[?#]/)[0].replace(/[^/]*$/, ''),
    });
  } catch { /* a missing browser API must never break the preload */ }
}

// Strips Electron's transport prefix from a rejected invoke, keeping the handler's sentence.
const INVOKE_ERROR_PREFIX = /^Error invoking remote method '[^']*': (?:Error: )?/;
/** Subscribe to an office:* push; returns the unsubscribe. */
function officePush<A extends unknown[]>(channel: string, cb: (...args: A) => void): () => void {
  const h = (_e: IpcRendererEvent, ...args: unknown[]) => cb(...(args as A));
  ipcRenderer.on(channel, h);
  return () => { ipcRenderer.off(channel, h); };
}

function unwrapInvokeError<T>(p: Promise<T>): Promise<T> {
  return p.catch((e: unknown) => {
    const message = (e as { message?: unknown } | null)?.message;
    if (typeof message === 'string' && INVOKE_ERROR_PREFIX.test(message)) {
      throw new Error(message.replace(INVOKE_ERROR_PREFIX, ''));
    }
    throw e;
  });
}

// {ok:false} becomes a rejection so the naming UI can show ErrorState + Retry.
async function unwrap(p: Promise<any>): Promise<void> {
  const r = await p;
  if (!r || r.ok !== true) throw new Error(r?.error || 'That could not be saved.');
}

// Every call sends ONE object, the same the phone sends (tests/wire-shape-parity.test.ts).
// Browser namespace helpers.
const browserListen = (ch: string) => (cb: (v: any) => void) => {
  const h = (_e: IpcRendererEvent, v: any) => cb(v);
  ipcRenderer.on(ch, h);
  return () => { ipcRenderer.removeListener(ch, h); };
};

// The requests shared with the phone page. Windows are not on a network, so the wait option is dropped.
const shared = bridgeMethods({ call: (channel, ...rest) => ipcRenderer.invoke(channel, ...rest.slice(0, 1)) });

// The close question is sent once. Kept until answered, so a screen that starts listening later (the crash
// screen, after whatever was showing it broke) still gets it; otherwise the window's X did nothing.
type CloseRequest = { requestId: string; sessions: number; reason?: 'update' | 'restart' };
let openCloseRequest: CloseRequest | null = null;
ipcRenderer.on(IPC.WINDOW_CLOSE_REQUEST, (_e: IpcRendererEvent, req: CloseRequest) => { openCloseRequest = req; });
ipcRenderer.on(IPC.WINDOW_CLOSE_REQUEST_CANCELLED, () => { openCloseRequest = null; });

const runStarted = process.argv?.find((a) => a.startsWith('--yc-run-started='));
if (runStarted) contextBridge.exposeInMainWorld('ycRunStartedAt', Number(runStarted.split('=')[1]));

contextBridge.exposeInMainWorld('claude', {
  setFavorites: shared.setFavorites,
  getIncognito: shared.getIncognito,
  setIncognito: shared.setIncognito,
  // `run-dev.sh --label`, shown in the StatusBar because taskbars may not show window titles. null when built.
  devLabel: process.env.YOUCODED_DEV_LABEL?.trim() || null,

  // What this screen can do (a phone gets the same shape in `auth:ok`); screens never guess from "am I Android".
  // Native sessions and ChatGPT have their own kill switches.
  protocolVersion: PROTOCOL_VERSION,
  capabilities: { ...DESKTOP_WINDOW_CAPABILITIES, nativeSessions: process.env.YOUCODED_NATIVE !== '0', chatgptAccount: process.env.YOUCODED_CHATGPT !== '0' },

  // Top-level because the renderer detects the feature by this own-property (naming-api.ts). Writes
  // REJECT on refusal so a failure is not shown as saved.
  sessionNaming: {
    ...shared.sessionNaming,
    set: (value: unknown) => unwrap(ipcRenderer.invoke(IPC.SESSION_NAMING_SET, { value })),
    rename: (sessionId: string, title: string) =>
      unwrap(ipcRenderer.invoke(IPC.SESSION_NAMING_RENAME, { sessionId, title })),
  },
  session: {
    ...shared.session,
    // begin returns a pending token at once; wait is a separate bounded call.
    handoff: shared.session.handoff,
    create: (opts: { name: string; cwd: string; skipPermissions: boolean; cols?: number; rows?: number; resumeSessionId?: string; provider?: 'claude' | 'native'; model?: string }) =>
      unwrapInvokeError(ipcRenderer.invoke(IPC.SESSION_CREATE, opts)),
    // The ONE way a conversation is filled (main/session-open.ts). Apply the answer, then `play` its pushes; main
    // holds live pushes until then, so there is no overlap or gap.
    open: (req: { sessionId: string; claudeSessionId?: string; projectSlug?: string; fresh?: boolean }) =>
      ipcRenderer.invoke(IPC.SESSION_OPEN, req),
    // Phone only; a window's audience is ownership. Present for one bridge shape.
    unwatch: (sessionId: string) => ipcRenderer.invoke(IPC.SESSION_UNWATCH, { sessionId }),
    onRefill: (cb: (sessionId: string) => void) => {
      const handler = (_e: IpcRendererEvent, sessionId: string) => cb(sessionId);
      ipcRenderer.on(IPC.SESSION_REFILL, handler);
      return () => { ipcRenderer.removeListener(IPC.SESSION_REFILL, handler); };
    },
    onWatchState: (cb: (e: any) => void) => {
      const handler = (_e: IpcRendererEvent, e: any) => cb(e);
      ipcRenderer.on(IPC.SESSION_WATCH_STATE, handler);
      return () => { ipcRenderer.removeListener(IPC.SESSION_WATCH_STATE, handler); };
    },
    // Emitting locally runs the SAME handlers `on.*` registered for live pushes.
    play: (pushes: Array<{ type: string; payload: unknown }>) => {
      for (const p of pushes ?? []) {
        if (!PLAYABLE_PUSHES.has(p.type)) continue;
        try { ipcRenderer.emit(p.type, {}, p.payload); } catch (e) { console.error('[preload] replayed push failed:', p.type, e); }
      }
    },
    list: () => ipcRenderer.invoke(IPC.SESSION_LIST),
    // IPC cannot be down; present on both bridges for the composer.
    canSend: () => true,
    sendInput: (sessionId: string, text: string, notice?: 'model-switch', sendId?: string) =>
      ipcRenderer.send(IPC.SESSION_INPUT, { sessionId, text, notice, sendId }),
    queue: { action: (sessionId: string, action: import('../shared/conversation-queue-channel-types').ConversationQueueAction) => ipcRenderer.invoke(IPC.SESSION_QUEUE_ACTION, { sessionId, action }) },
    control: (sessionId: string, request: import('../shared/claude-control-types').ClaudeControlRequest) => ipcRenderer.invoke(IPC.SESSION_CLAUDE_CONTROL, { sessionId, request }),
    // "Did the computer get my message?"
    sendOutcomes: (sessionId: string, ids: string[]) =>
      ipcRenderer.invoke(IPC.SESSION_SEND_OUTCOMES, { sessionId, ids }),
    resize: (sessionId: string, cols: number, rows: number) =>
      ipcRenderer.send(IPC.SESSION_RESIZE, { sessionId, cols, rows }),
    signalReady: (sessionId: string) =>
      ipcRenderer.send(IPC.TERMINAL_READY, { sessionId }),
    noteSendRefused: (sessionId: string, reason: string) =>
      ipcRenderer.send(IPC.NOTE_SEND_REFUSED, { sessionId, reason }),
    // Flow control: chars drawn, so main can lift the brake (terminal-output-router.ts).
    ackOutput: (sessionId: string, chars: number) =>
      ipcRenderer.send(IPC.TERMINAL_ACK, { sessionId, chars }),
    // A hidden window's backlog was cut: ask the program to repaint once (main arbitrates the size nudge).
    requestRepaint: (sessionId: string) =>
      ipcRenderer.send(IPC.TERMINAL_REPAINT, { sessionId }),
    terminalLooked: (sessionId: string) =>
      ipcRenderer.send(IPC.TERMINAL_LOOKED, { sessionId }),
    respondToPermission: (requestId: string, decision: object) =>
      ipcRenderer.invoke(IPC.PERMISSION_RESPOND, { requestId, decision }),
    // So a phone's first connect opens what the desktop shows.
    noteSelected: (sessionId: string | null) =>
      ipcRenderer.send(IPC.SESSION_SELECTED, { sessionId }),
  },
  // Tag registry CRUD (custom user-defined tags shared across sessions).
  tags: shared.tags,
  on: {
    sessionCreated: (cb: (info: any) => void) => {
      const handler = (_e: IpcRendererEvent, info: any) => cb(info);
      ipcRenderer.on(IPC.SESSION_CREATED, handler);
      return handler;
    },
    // focusSessionId only comes from the remote shim, which passes `resume` (a crashed chat's ids) after it.
    sessionDestroyed: (cb: (id: string, exitCode: number, focusSessionId?: string | null, resume?: { claudeSessionId: string; projectSlug: string; projectPath: string }, chat?: string) => void) => {
      // exitCode tells a clean exit from 'session-died'.
      const handler = (_e: IpcRendererEvent, id: string, exitCode: number = 0, resume?: { claudeSessionId: string; projectSlug: string; projectPath: string }, chat?: string) => (chat ? cb(id, exitCode, undefined, resume, chat) : cb(id, exitCode, undefined, resume));
      ipcRenderer.on(IPC.SESSION_DESTROYED, handler);
      return handler;
    },
    sessionReplaced: (cb: (oldId: string, newId: string, chatId?: string) => void) => {
      const handler = (_e: IpcRendererEvent, oldId: string, newId: string, chatId?: string) => cb(oldId, newId, chatId);
      ipcRenderer.on(IPC.SESSION_REPLACED, handler);
      return handler;
    },
    ptyOutput: (cb: (sessionId: string, data: string) => void) => {
      const handler = (_e: IpcRendererEvent, sid: string, data: string) => cb(sid, data);
      ipcRenderer.on(IPC.PTY_OUTPUT, handler);
      return handler;
    },
    ptyOutputForSession: (sessionId: string, cb: (data: string) => void) => {
      const channel = `pty:output:${sessionId}`;
      const handler = (_event: IpcRendererEvent, data: string) => cb(data);
      ipcRenderer.on(channel, handler);
      return () => ipcRenderer.removeListener(channel, handler);
    },
    // Shape parity with remote-shim (phone reconnect); never fires here.
    ptyResetForSession: (_sessionId: string, _cb: () => void) => {
      return () => {};
    },
    // Asks still open, sent after every fill: an awaiting card not listed was answered unseen.
    hookReplayComplete: (cb: (payload: { sessionId: string; pendingRequestIds: string[] }) => void) => {
      const handler = (_e: IpcRendererEvent, payload: any) => cb(payload);
      ipcRenderer.on(IPC.HOOK_REPLAY_COMPLETE, handler);
      return () => { ipcRenderer.removeListener(IPC.HOOK_REPLAY_COMPLETE, handler); };
    },
    // Remote shim only; never fires here.
    remoteConversationStatus: (_cb: unknown) => () => {},
    hookEvent: (cb: (event: any) => void) => {
      const handler = (_e: IpcRendererEvent, event: any) => cb(event);
      ipcRenderer.on(IPC.HOOK_EVENT, handler);
      return handler;
    },
    statusData: (cb: (data: any) => void) => {
      const handler = (_e: IpcRendererEvent, data: any) => cb(data);
      ipcRenderer.on(IPC.STATUS_DATA, handler);
      return handler;
    },
    // Small facts about EVERY session, for dots, "ready" and idle time.
    sessionSummary: (cb: (payload: any) => void) => {
      const handler = (_e: IpcRendererEvent, payload: any) => cb(payload);
      ipcRenderer.on(IPC.SESSION_SUMMARY, handler);
      return () => { ipcRenderer.removeListener(IPC.SESSION_SUMMARY, handler); };
    },
    attentionChime: (cb: () => void) => {
      const handler = () => cb();
      ipcRenderer.on(IPC.ATTENTION_CHIME, handler);
      return () => { ipcRenderer.removeListener(IPC.ATTENTION_CHIME, handler); };
    },
    sessionRenamed: (cb: (sessionId: string, name: string) => void) => {
      const handler = (_e: IpcRendererEvent, sid: string, name: string) => cb(sid, name);
      ipcRenderer.on(IPC.SESSION_RENAMED, handler);
      return handler;
    },
    // Another device took over this session. Returns the raw handler (unsubscribe via off()).
    sessionMoved: (cb: (payload: { sessionId: string; device?: string; claudeSessionId?: string; projectSlug?: string; projectPath?: string }) => void) => {
      const handler = (_e: IpcRendererEvent, payload: any) => cb(payload);
      ipcRenderer.on(IPC.SESSION_MOVED, handler);
      return handler;
    },
    // Returns an UNSUBSCRIBE fn (not the handler), the same in remote-shim.
    sessionMetaChanged: (cb: (sessionId: string, meta: { flag: string; value: boolean }) => void) => {
      const handler = (_e: IpcRendererEvent, sid: string, meta: any) => cb(sid, meta);
      ipcRenderer.on(IPC.SESSION_META_CHANGED, handler);
      return () => ipcRenderer.removeListener(IPC.SESSION_META_CHANGED, handler);
    },
    tagsChanged: (cb: (payload: any) => void) => {
      const handler = (_e: any, payload: any) => cb(payload);
      ipcRenderer.on('tags:changed', handler);
      return () => ipcRenderer.removeListener('tags:changed', handler);
    },
    // One specialist hire's ledger record changed. Returns the unsubscribe fn.
    specialistEvent: (cb: (e: any) => void) => {
      const handler = (_e: IpcRendererEvent, event: any) => cb(event);
      ipcRenderer.on('specialists:event', handler);
      return () => ipcRenderer.removeListener('specialists:event', handler);
    },
    // One background command's run record changed. Returns the unsubscribe fn.
    shellEvent: (cb: (e: any) => void) => {
      const handler = (_e: IpcRendererEvent, event: any) => cb(event);
      ipcRenderer.on('native:shell-event', handler);
      return () => ipcRenderer.removeListener('native:shell-event', handler);
    },
    // Antigravity side update. Returns the unsubscribe fn.
    agySideUpdate: (cb: (e: any) => void) => {
      const handler = (_e: IpcRendererEvent, event: any) => cb(event);
      ipcRenderer.on('agy:side-update', handler);
      return () => ipcRenderer.removeListener('agy:side-update', handler);
    },
    // A Claude Code session's permission mode, read once by main. Same callback shape as remote-shim.
    sessionPermissionMode: (cb: (sessionId: string, mode: string) => void) => {
      const handler = (_e: IpcRendererEvent, e: { sessionId: string; mode: string }) => { if (e) cb(e.sessionId, e.mode); };
      ipcRenderer.on(IPC.SESSION_PERMISSION_MODE, handler);
      return handler; // like every on.* that App removes with window.claude.off(channel, handler)
    },
    // Queue, model, dividers, compaction spinner, prompt cards.
    sessionLive: (cb: (live: any) => void) => {
      const handler = (_e: IpcRendererEvent, live: any) => cb(live);
      ipcRenderer.on(IPC.SESSION_LIVE, handler);
      return () => { ipcRenderer.removeListener(IPC.SESSION_LIVE, handler); };
    },
    uiAction: (cb: (action: any) => void) => {
      const handler = (_e: IpcRendererEvent, action: any) => cb(action);
      ipcRenderer.on(IPC.UI_ACTION_RECEIVED, handler);
      return handler;
    },
    transcriptEvent: (cb: (event: TranscriptEvent) => void) => {
      const handler = (_e: IpcRendererEvent, event: TranscriptEvent) => cb(event);
      ipcRenderer.on(IPC.TRANSCRIPT_EVENT, handler);
      return handler;
    },
  },
  // Electron-only (not in remote-shim): fired when attentionState changes.
  fireRemoteAttentionChanged: (payload: { sessionId: string; state: string }) =>
    ipcRenderer.send(IPC.REMOTE_ATTENTION_CHANGED, payload),
  skills: shared.skills,
  commands: shared.commands,
  marketplace: shared.marketplace,
  // list/status are real; install/uninstall/configure are stubs.
  integrations: shared.integrations,
  // Raw process.platform, for gating platform-only UI.
  getPlatform: (): Promise<'darwin' | 'win32' | 'linux' | 'android'> =>
    ipcRenderer.invoke(IPC.PLATFORM_GET),
  // Windowing FACTS, synchronous because a drag picks its model mid-pointermove. The decision lives in
  // renderer/session-drag-model.ts; ast-grep preload-no-drag-model-decision pins that.
  platformFacts: {
    platform: process.platform as string,
    // On Wayland window and cursor screen positions read as zero.
    wayland: !!process.env.WAYLAND_DISPLAY || process.env.XDG_SESSION_TYPE === 'wayland',
  },
  // Security: the account token stays in main. API calls return ApiResult because Error fields are lost
  // across the contextBridge.
  account: shared.account,
  // Friends, requests, blocks: ApiResult, so the renderer can read .status.
  social: {
    ...shared.social,
    // Presence events. Returns the unsubscribe.
    onPresenceEvent: (cb: (ev: Record<string, unknown>) => void) => {
      const handler = (_e: IpcRendererEvent, ev: Record<string, unknown>) => cb(ev);
      ipcRenderer.on(IPC.SOCIAL_PRESENCE_EVENT, handler);
      return () => ipcRenderer.off(IPC.SOCIAL_PRESENCE_EVENT, handler);
    },
  },
  // ApiResult, so an install gate (403) is distinct.
  marketplaceApi: shared.marketplaceApi,
  dialog: {
    openFile: (): Promise<string[]> =>
      ipcRenderer.invoke(IPC.DIALOG_OPEN_FILE),
    // Electron has no File.path: only webUtils here can read it. '' if none.
    pathForFile: (file: File): string => {
      try { return webUtils.getPathForFile(file) || ''; } catch { return ''; }
    },
    openFolder: (): Promise<string | null> =>
      ipcRenderer.invoke(IPC.DIALOG_OPEN_FOLDER),
    openSound: (): Promise<string | null> =>
      ipcRenderer.invoke(IPC.DIALOG_OPEN_SOUND),
    saveClipboardImage: (): Promise<string | null | undefined> =>   // see backend-contract.ts for what each value means
      ipcRenderer.invoke(IPC.CLIPBOARD_SAVE_IMAGE),
  },
  shell: {
    openChangelog: (): Promise<void> =>
      ipcRenderer.invoke(IPC.OPEN_CHANGELOG),
    openExternal: (url: string): Promise<void> =>
      ipcRenderer.invoke(IPC.OPEN_EXTERNAL, { url }),
    // originSessionId: the chat whose content named this path, when one did; main refuses only when THAT chat is a watched one.
    showItemInFolder: (filePath: string, originSessionId?: string): Promise<void> =>
      ipcRenderer.invoke(IPC.SHOW_ITEM_IN_FOLDER, { filePath, originSessionId }),
    // The computer fetches the bytes.
    pictureAction: (action: 'copy' | 'save', src: string): Promise<{ ok: boolean; canceled?: boolean; reason?: string }> =>
      ipcRenderer.invoke(IPC.PICTURE_ACTION, { action, src }),
    // '' on success, else an error message.
    openPath: (filePath: string, originSessionId?: string): Promise<string> =>
      ipcRenderer.invoke(IPC.OPEN_PATH, { filePath, originSessionId }),
  },
  update: {
    ...shared.update,
    download: () => ipcRenderer.invoke(IPC.UPDATE_DOWNLOAD),
    cancel: (jobId: string) => ipcRenderer.invoke(IPC.UPDATE_CANCEL, { jobId }),
    launch: (jobId: string, filePath: string) => ipcRenderer.invoke(IPC.UPDATE_LAUNCH, { jobId, filePath }),
    getCachedDownload: (version: string) => ipcRenderer.invoke(IPC.UPDATE_GET_CACHED_DOWNLOAD, { version }),
    restartToUpdate: (): Promise<import('../shared/update-install-types').UpdateRestartResult> => ipcRenderer.invoke(IPC.UPDATE_RESTART_TO_UPDATE),
    onInstallProgress: (handler: (ev: import('../shared/update-install-types').UpdateInstallProgressEvent) => void) => {
      const wrap = (_event: unknown, ev: import('../shared/update-install-types').UpdateInstallProgressEvent) => handler(ev);
      ipcRenderer.on(IPC.UPDATE_INSTALL_PROGRESS, wrap);
      return () => ipcRenderer.removeListener(IPC.UPDATE_INSTALL_PROGRESS, wrap);
    },
    onProgress: (handler: (ev: { jobId: string; bytesReceived: number; bytesTotal: number; percent: number }) => void) => {
      const wrap = (_event: unknown, ev: any) => handler(ev);
      ipcRenderer.on(IPC.UPDATE_PROGRESS, wrap);
      return () => ipcRenderer.removeListener(IPC.UPDATE_PROGRESS, wrap);
    },
  },
  remote: {
    ...shared.remote,
    onStatus: (cb: (status: unknown) => void) => {
      const listener = (_e: unknown, status: unknown) => cb(status);
      ipcRenderer.on(IPC.REMOTE_STATUS, listener);
      return () => ipcRenderer.removeListener(IPC.REMOTE_STATUS, listener);
    },
    devices: {
      ...shared.remote.devices,
      list: () => ipcRenderer.invoke(IPC.REMOTE_DEVICES_LIST),
    },
    installTailscale: () => ipcRenderer.invoke(IPC.REMOTE_INSTALL_TAILSCALE),
    authTailscale: () => ipcRenderer.invoke(IPC.REMOTE_AUTH_TAILSCALE),
    broadcastAction: (action: any) => ipcRenderer.send(IPC.UI_ACTION_BROADCAST, action),
    // Shape parity with the remote shim.
    rehydrate: () => ipcRenderer.invoke(IPC.REMOTE_REHYDRATE),
    reportFill: (_report: { round?: number; failed?: number }) => {},
  },
  model: shared.model,
  appearance: {
    ...shared.appearance,
    // broadcast forwards to every OTHER window, which applies it without reading disk.
    broadcast: (prefs: Record<string, unknown>) => ipcRenderer.send(IPC.APPEARANCE_BROADCAST, prefs),
    onSync: (cb: (prefs: Record<string, unknown>) => void) => {
      const h = (_e: IpcRendererEvent, prefs: any) => cb(prefs);
      ipcRenderer.on(IPC.APPEARANCE_SYNC, h);
      return () => ipcRenderer.removeListener(IPC.APPEARANCE_SYNC, h);
    },
    getFavoriteThemes: (): Promise<string[]> =>
      ipcRenderer.invoke(IPC.APPEARANCE_GET_FAVORITE_THEMES),
  },
  defaults: shared.defaults,
  analytics: shared.analytics,
  // Claude Code settings.json, its field names; dot-paths supported.
  settings: {
    ...shared.settings,
    takeRepairNotice: () => ipcRenderer.invoke(IPC.SETTINGS_REPAIR_NOTICE),
  },
  modes: shared.modes,
  folders: shared.folders,
  dev: shared.dev,
  off: (channel: string, handler: (...args: any[]) => void) =>
    ipcRenderer.removeListener(channel, handler),
  sync: {
    ...shared.sync,
    force: () => ipcRenderer.invoke(IPC.SYNC_FORCE),
    setup: {
      ...shared.sync.setup,
      authGdrive: (existingRemote?: string) => ipcRenderer.invoke('sync:setup:auth-gdrive', existingRemote ? { existingRemote } : undefined),
      authGithub: () => ipcRenderer.invoke('sync:setup:auth-github'),
    },
  },
  // Folder-based sync, kept apart from the legacy sync.* backup API.
  syncSpaces: {
    ...shared.syncSpaces,
    // Call the unsubscribe on unmount.
    onEvent: (cb: (e: unknown) => void) => {
      const listener = (_: unknown, e: unknown) => cb(e);
      ipcRenderer.on(IPC.SYNC_SPACES_EVENT, listener);
      return () => ipcRenderer.removeListener(IPC.SYNC_SPACES_EVENT, listener);
    },
  },
  // Security: the GitHub access token NEVER crosses this bridge, only status/login/error.
  github: {
    ...shared.github,
    // Call the unsubscribe on unmount.
    onConnectDone: (cb: (payload: { ok: boolean; login?: string; error?: string }) => void) => {
      const handler = (_e: IpcRendererEvent, payload: any) => cb(payload);
      ipcRenderer.on(IPC.GITHUB_CONNECT_DONE, handler);
      return () => ipcRenderer.removeListener(IPC.GITHUB_CONNECT_DONE, handler);
    },
  },
  getFavorites: () => ipcRenderer.invoke('favorites:get'),
  window: {
    minimize: () => ipcRenderer.invoke(IPC.WINDOW_MINIMIZE),
    maximize: () => ipcRenderer.invoke(IPC.WINDOW_MAXIMIZE),
    close: () => ipcRenderer.invoke(IPC.WINDOW_CLOSE),
    // Theme icons, or null for the app's own. Main confines each theme-asset:// URL to that theme's folder.
    setIcon: (icons: { app: string; windows?: string; macGlass?: string; tray?: string; trayAlert?: string } | null) =>
      ipcRenderer.invoke(IPC.WINDOW_SET_ICON, { icons }),
    // macOS only; null restores the default.
    setTrafficLightPosition: (pos: { x: number; y: number } | null) =>
      ipcRenderer.invoke(IPC.WINDOW_SET_TRAFFIC_LIGHT_POS, { pos }),
    onFullscreenChanged: (handler: (isFullscreen: boolean) => void) => {
      const wrapped = (_event: IpcRendererEvent, isFullscreen: boolean) => handler(isFullscreen);
      ipcRenderer.on('window:fullscreen-changed', wrapped);
      return () => ipcRenderer.removeListener('window:fullscreen-changed', wrapped);
    },
    getId: (): Promise<number> => ipcRenderer.invoke(IPC.WINDOW_GET_ID),
    // In-app close warning when the window owns sessions. Electron only.
    onCloseRequest: (cb: (req: { requestId: string; sessions: number; reason?: 'update' | 'restart' }) => void) => {
      const wrapped = (_e: IpcRendererEvent, req: { requestId: string; sessions: number; reason?: 'update' | 'restart' }) => cb(req);
      ipcRenderer.on(IPC.WINDOW_CLOSE_REQUEST, wrapped);
      const waiting = openCloseRequest;
      if (waiting) queueMicrotask(() => { if (openCloseRequest === waiting) cb(waiting); });
      return () => ipcRenderer.removeListener(IPC.WINDOW_CLOSE_REQUEST, wrapped);
    },
    answerClose: (answer: { requestId: string; close: boolean; reopen?: boolean }) => {
      openCloseRequest = null;
      return ipcRenderer.invoke(IPC.WINDOW_ANSWER_CLOSE, answer);
    },
    // A whole-app quit wins over a pending prompt: close the dialog.
    onCloseRequestCancelled: (cb: (payload: { requestId: string }) => void) => {
      const wrapped = (_e: IpcRendererEvent, payload: { requestId: string }) => cb(payload);
      ipcRenderer.on(IPC.WINDOW_CLOSE_REQUEST_CANCELLED, wrapped);
      return () => ipcRenderer.removeListener(IPC.WINDOW_CLOSE_REQUEST_CANCELLED, wrapped);
    },
  },
  // Multi-window detach. Per-session events route only to the owning window (WindowRegistry).
  detach: {
    onDirectoryUpdated: (cb: (dir: any) => void) => {
      const h = (_e: IpcRendererEvent, dir: any) => cb(dir);
      ipcRenderer.on(IPC.WINDOW_DIRECTORY_UPDATED, h);
      return () => ipcRenderer.removeListener(IPC.WINDOW_DIRECTORY_UPDATED, h);
    },
    onLeaderChanged: (cb: (leaderId: number) => void) => {
      const h = (_e: IpcRendererEvent, id: number) => cb(id);
      ipcRenderer.on(IPC.WINDOW_LEADER_CHANGED, h);
      return () => ipcRenderer.removeListener(IPC.WINDOW_LEADER_CHANGED, h);
    },
    onOwnershipAcquired: (cb: (payload: any) => void) => {
      const h = (_e: IpcRendererEvent, p: any) => cb(p);
      ipcRenderer.on(IPC.SESSION_OWNERSHIP_ACQUIRED, h);
      return () => ipcRenderer.removeListener(IPC.SESSION_OWNERSHIP_ACQUIRED, h);
    },
    onOwnershipLost: (cb: (payload: any) => void) => {
      const h = (_e: IpcRendererEvent, p: any) => cb(p);
      ipcRenderer.on(IPC.SESSION_OWNERSHIP_LOST, h);
      return () => ipcRenderer.removeListener(IPC.SESSION_OWNERSHIP_LOST, h);
    },
    onCrossWindowCursor: (cb: (payload: { screenX: number; screenY: number }) => void) => {
      const h = (_e: IpcRendererEvent, p: any) => cb(p);
      ipcRenderer.on(IPC.CROSS_WINDOW_CURSOR, h);
      return () => ipcRenderer.removeListener(IPC.CROSS_WINDOW_CURSOR, h);
    },
    openDetached: (payload: { sessionId: string; draft?: { text: string; attachments: string[] } }) =>
      ipcRenderer.send(IPC.WINDOW_OPEN_DETACHED, payload),
    detachStart: (payload: { sessionId: string; screenX: number; screenY: number }) =>
      ipcRenderer.send(IPC.SESSION_DETACH_START, payload),
    // Live tear-off: returns the new window's id, to stream cursor positions to.
    detachLive: (payload: { sessionId: string; screenX: number; screenY: number }): Promise<{ windowId: number }> =>
      ipcRenderer.invoke(IPC.SESSION_DETACH_LIVE, payload),
    dragWindowMove: (payload: { windowId: number; screenX: number; screenY: number }) =>
      ipcRenderer.send(IPC.SESSION_DRAG_WINDOW_MOVE, payload),
    dragStarted: (payload: { sessionId: string }) =>
      ipcRenderer.send(IPC.SESSION_DRAG_STARTED, payload),
    dragEnded: () => ipcRenderer.send(IPC.SESSION_DRAG_ENDED),
    dragDropped: (payload: { sessionId: string; targetWindowId: number; insertIndex: number }) =>
      ipcRenderer.send(IPC.SESSION_DRAG_DROPPED, payload),
    // Sent by the window that received a browser-drag drop. Security: names only the session; main
    // resolves the source, so a drop cannot forge it.
    dragAdopt: (payload: { sessionId: string }) =>
      ipcRenderer.send(IPC.SESSION_DRAG_ADOPT, payload),
    // The page's drag never began (renderer/stuck-drag.ts).
    releaseStuckDrag: () => ipcRenderer.send(IPC.SESSION_DRAG_RELEASE_STUCK),
    focusAndSwitch: (payload: { windowId: number; sessionId: string }) =>
      ipcRenderer.send(IPC.WINDOW_FOCUS_AND_SWITCH, payload),
    // Which window's strip holds the cursor.
    dropResolve: (): Promise<{ targetWindowId: number | null }> =>
      ipcRenderer.invoke(IPC.SESSION_DROP_RESOLVE),
    // Pulled on mount: the directory push fires before React subscribes.
    getDirectory: (): Promise<any> =>
      ipcRenderer.invoke(IPC.WINDOW_GET_DIRECTORY),
    // Handoffs queued while booting; call right after subscribing onOwnershipAcquired (earlier
    // pushes are dropped, not queued).
    claimPending: (): Promise<any[]> =>
      ipcRenderer.invoke(IPC.DETACH_CLAIM_PENDING),
    // ONE page of history: newest when beforeCursor is null, else the next older.
    requestTranscriptPage: (req: { sessionId: string; beforeCursor: unknown; claudeSessionId?: string; projectSlug?: string; toEnd?: boolean }) =>
      ipcRenderer.invoke(IPC.TRANSCRIPT_PAGE, req),
  },
  theme: {
    ...shared.theme,
    list: () => ipcRenderer.invoke(IPC.THEME_LIST),
    readFile: (slug: string) => ipcRenderer.invoke(IPC.THEME_READ_FILE, { slug }),
    writeFile: (slug: string, content: string) => ipcRenderer.invoke(IPC.THEME_WRITE_FILE, { slug, content }),
    onReload: (handler: (slug: string) => void) => {
      const wrapped = (_event: IpcRendererEvent, slug: string) => handler(slug);
      ipcRenderer.on(IPC.THEME_RELOAD, wrapped);
      return () => ipcRenderer.removeListener(IPC.THEME_RELOAD, wrapped);
    },
    marketplace: {
      ...shared.theme.marketplace,
      // Button state from registry, PRs and local content hash.
      resolvePublishState: (slug: string): Promise<any> =>
        ipcRenderer.invoke(IPC.THEME_MARKETPLACE_RESOLVE_PUBLISH_STATE, { slug }),
      // Drops the cache and refetches.
      refreshRegistry: (): Promise<any[]> =>
        ipcRenderer.invoke(IPC.THEME_MARKETPLACE_REFRESH_REGISTRY),
    },
  },
  firstRun: {
    getState: (): Promise<any> => ipcRenderer.invoke(IPC.FIRST_RUN_STATE),
    retry: (): Promise<void> => ipcRenderer.invoke(IPC.FIRST_RUN_RETRY),
    // Main ignores mode 'none'.
    startAuth: (mode: FirstRunState['authMode']): Promise<void> =>
      ipcRenderer.invoke(IPC.FIRST_RUN_START_AUTH, { mode }),
    // `service`: which native provider the key is for; without it, the Claude Code path.
    submitApiKey: (key: string, service?: string): Promise<void> =>
      ipcRenderer.invoke(IPC.FIRST_RUN_SUBMIT_API_KEY, { key, service }),
    cancelAuth: (): Promise<void> => ipcRenderer.invoke(IPC.FIRST_RUN_CANCEL_AUTH),
    skip: (): Promise<void> => ipcRenderer.invoke(IPC.FIRST_RUN_SKIP),
    continueWithoutGit: (): Promise<void> => ipcRenderer.invoke(IPC.FIRST_RUN_CONTINUE_WITHOUT_GIT),
    localSetup: (): Promise<any> => ipcRenderer.invoke(IPC.FIRST_RUN_LOCAL_SETUP),
    connectLocalApp: (baseUrl: string, name: string): Promise<{ ok: boolean; message?: string }> =>
      ipcRenderer.invoke(IPC.FIRST_RUN_CONNECT_LOCAL_APP, { baseUrl, name }),
    localDownload: (): Promise<any> => ipcRenderer.invoke(IPC.FIRST_RUN_LOCAL_DOWNLOAD),
    resumeLocalDownload: (): Promise<void> => ipcRenderer.invoke(IPC.FIRST_RUN_RESUME_LOCAL_DOWNLOAD),
    onStateChanged: (cb: (state: any) => void) => {
      const handler = (_e: IpcRendererEvent, state: any) => cb(state);
      ipcRenderer.on(IPC.FIRST_RUN_STATE, handler);
      return handler;
    },
  },
  zoom: {
    zoomIn: (): Promise<number> => ipcRenderer.invoke(IPC.ZOOM_IN),
    zoomOut: (): Promise<number> => ipcRenderer.invoke(IPC.ZOOM_OUT),
    reset: (): Promise<number> => ipcRenderer.invoke(IPC.ZOOM_RESET),
    get: (): Promise<number> => ipcRenderer.invoke(IPC.ZOOM_GET),
  },
  buddy: {
    show: (style?: 'floating' | 'tray') => ipcRenderer.invoke(IPC.BUDDY_SHOW, { style }),
    hide: () => ipcRenderer.invoke(IPC.BUDDY_HIDE),
    toggleChat: () => ipcRenderer.invoke(IPC.BUDDY_TOGGLE_CHAT),
    setSession: (sessionId: string) => ipcRenderer.invoke(IPC.BUDDY_SET_SESSION, { sessionId }),
    toggleChatSize: () => ipcRenderer.invoke(IPC.BUDDY_TOGGLE_CHAT_SIZE),
    getViewedSession: () => ipcRenderer.invoke(IPC.BUDDY_GET_VIEWED_SESSION),
    // send, not invoke: drag fires ~60 times a second.
    moveMascot: (target: { localDx: number; localDy: number }) => ipcRenderer.send(IPC.BUDDY_MOVE_MASCOT, target),
    onAttentionSummary: (cb: (summary: AttentionSummary) => void) => {
      const listener = (_: unknown, summary: AttentionSummary) => cb(summary);
      ipcRenderer.on(IPC.SESSION_ATTENTION_SUMMARY, listener);
      return () => ipcRenderer.removeListener(IPC.SESSION_ATTENTION_SUMMARY, listener);
    },
    // Screenshot of the mascot's screen. The chat window gets the path via onAttachFile: do not
    // relay it between windows by hand.
    captureDesktop: (): Promise<string | null> =>
      ipcRenderer.invoke(IPC.BUDDY_CAPTURE_DESKTOP),
    // Paths to attach (screenshots).
    onAttachFile: (cb: (filePath: string | null) => void) => {
      const listener = (_: unknown, filePath: string | null) => cb(filePath);
      ipcRenderer.on(IPC.BUDDY_ATTACH_FILE, listener);
      return () => ipcRenderer.removeListener(IPC.BUDDY_ATTACH_FILE, listener);
    },
    dragEnded: () => ipcRenderer.send(IPC.BUDDY_DRAG_ENDED),
    mascotHit: (over: boolean) => ipcRenderer.send(IPC.BUDDY_MASCOT_HIT, { over }),
    openMain: (request?: import('../shared/types').BuddyOpenMainRequest): Promise<void> => ipcRenderer.invoke(IPC.BUDDY_OPEN_MAIN, request),
    dismiss: (): Promise<void> => ipcRenderer.invoke(IPC.BUDDY_DISMISS),
    getStatus: (): Promise<{ dismissed: boolean; visible: boolean }> =>
      ipcRenderer.invoke(IPC.BUDDY_GET_STATUS),
    onStatusChanged: (cb: (s: { dismissed: boolean; visible: boolean }) => void) => {
      const listener = (_: unknown, s: { dismissed: boolean; visible: boolean }) => cb(s);
      ipcRenderer.on(IPC.BUDDY_STATUS_CHANGED, listener);
      return () => ipcRenderer.removeListener(IPC.BUDDY_STATUS_CHANGED, listener);
    },
    onBarState: (cb: (s: { visible: boolean; under?: boolean }) => void) => {
      const listener = (_: unknown, s: { visible: boolean; under?: boolean }) => cb(s);
      ipcRenderer.on(IPC.BUDDY_BAR_STATE, listener);
      return () => ipcRenderer.removeListener(IPC.BUDDY_BAR_STATE, listener);
    },
    onMascotState: (cb: (s: { mode: 'free' | 'docked' | 'peeking'; edge: string | null }) => void) => {
      const listener = (_: unknown, s: { mode: 'free' | 'docked' | 'peeking'; edge: string | null }) => cb(s);
      ipcRenderer.on(IPC.BUDDY_MASCOT_STATE, listener);
      return () => ipcRenderer.removeListener(IPC.BUDDY_MASCOT_STATE, listener);
    },
    onChatState: (cb: (s: { visible: boolean; mascot?: 'above' | 'below'; resize?: 'out' | 'in' }) => void) => {
      const listener = (_: unknown, s: { visible: boolean; mascot?: 'above' | 'below'; resize?: 'out' | 'in' }) => cb(s);
      ipcRenderer.on(IPC.BUDDY_CHAT_STATE, listener);
      return () => ipcRenderer.removeListener(IPC.BUDDY_CHAT_STATE, listener);
    },
    onChatSize: (cb: (size: 'small' | 'large') => void) => {
      const listener = (_: unknown, size: 'small' | 'large') => cb(size);
      ipcRenderer.on(IPC.BUDDY_CHAT_SIZE, listener);
      return () => ipcRenderer.removeListener(IPC.BUDDY_CHAT_SIZE, listener);
    },
    onFocusSession: (cb: (sessionId: string) => void) => {
      const listener = (_: unknown, sessionId: string) => cb(sessionId);
      ipcRenderer.on(IPC.SESSION_FOCUS_REQUEST, listener);
      return () => ipcRenderer.removeListener(IPC.SESSION_FOCUS_REQUEST, listener);
    },
    onSeenInBuddy: (cb: (sessionId: string) => void) => {
      const listener = (_: unknown, sessionId: string) => cb(sessionId);
      ipcRenderer.on(IPC.SESSION_SEEN_IN_BUDDY, listener);
      return () => ipcRenderer.removeListener(IPC.SESSION_SEEN_IN_BUDDY, listener);
    },
    // Linux/KDE buddy helper. `needed` means the app cannot move its own windows, which is NOT "is
    // Wayland". Never cache `installed`: KDE settings can switch the script off.
    helperStatus: (): Promise<{ needed: boolean; supported: boolean; installed: boolean; reason?: string }> =>
      ipcRenderer.invoke(IPC.BUDDY_HELPER_STATUS),
    installHelper: (): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC.BUDDY_INSTALL_HELPER),
    // User-controlled removal: the AppImage has no uninstall step.
    removeHelper: (): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC.BUDDY_REMOVE_HELPER),
  },
  // Per-session attention; main aggregates across windows (window-attention.ts).
  attention: {
    report: (payload: AttentionReport) => ipcRenderer.send(IPC.ATTENTION_REPORT, payload),
    presence: (payload: AttentionPresence) => ipcRenderer.send(IPC.ATTENTION_PRESENCE, payload),
    // Pulled on mount: the push (buddy.onAttentionSummary) fires only on change.
    getSummary: (): Promise<AttentionSummary> => ipcRenderer.invoke(IPC.ATTENTION_GET_SUMMARY),
  },
  // Computer's own window only; frames arrive only for a watched conversation.
  browser: {
    ...shared.browser,
    ackFrame: (sessionId: string) => ipcRenderer.send(IPC.BROWSER_FRAME_ACK, { sessionId }),
    input: (sessionId: string, event: unknown) => ipcRenderer.send(IPC.BROWSER_INPUT, { sessionId, event }),
    viewSize: (sessionId: string, width: number, height: number) => ipcRenderer.send(IPC.BROWSER_VIEW_SIZE, { sessionId, width, height }),
    onState: browserListen(IPC.BROWSER_STATE_CHANGED),
    onFrame: browserListen(IPC.BROWSER_FRAME),
    onInfoChanged: browserListen(IPC.BROWSER_INFO_CHANGED),
  },
  media: {
    ...shared.media,
    saveRecording: (sessionId: string, wav: Uint8Array) => ipcRenderer.invoke(IPC.RECORDING_SAVE, { sessionId, wav }),
    recordingAvailable: true,
  },
  // The basic voice's sound arrives as tts:chunk pushes to THIS window only.
  tts: {
    status: () => ipcRenderer.invoke(IPC.TTS_STATUS),
    download: (lang?: string) => ipcRenderer.invoke(IPC.TTS_DOWNLOAD, { lang }),
    cancelDownload: (lang?: string) => ipcRenderer.invoke(IPC.TTS_DOWNLOAD, { lang, cancel: true }),
    speak: (req: Record<string, unknown>) => ipcRenderer.invoke(IPC.TTS_SPEAK, req),
    stop: (readId: string) => ipcRenderer.invoke(IPC.TTS_STOP, { readId }),
    ack: (readId: string, seq: number) => ipcRenderer.send(IPC.TTS_ACK, { readId, seq }),
    onEvent: (cb: (e: unknown) => void) => {
      const listener = (_e: unknown, payload: unknown) => cb(payload);
      ipcRenderer.on(IPC.TTS_CHUNK, listener);
      return () => ipcRenderer.removeListener(IPC.TTS_CHUNK, listener);
    },
  },
  // multiGpuDetected false hides the UI section.
  performance: {
    ...shared.performance,
    // Drawing without the GPU? (main/drawing-status.ts)
    drawing: (opts?: { claim?: boolean }): Promise<{ withoutGpu: boolean; claimed?: boolean }> =>
      ipcRenderer.invoke(IPC.PERFORMANCE_DRAWING, opts ?? {}),
    onDrawingChanged: (cb: (state: { withoutGpu: boolean }) => void) => {
      const listener = (_: unknown, state: { withoutGpu: boolean }) => cb(state);
      ipcRenderer.on(IPC.PERFORMANCE_DRAWING_CHANGED, listener);
      return () => ipcRenderer.removeListener(IPC.PERFORMANCE_DRAWING_CHANGED, listener);
    },
  },
  app: shared.app,
  alerts: shared.alerts,
  // YOUCODED_NATIVE=0 is the kill switch.
  native: {
    ...shared.native,
    supported: process.env.YOUCODED_NATIVE !== '0',
    send: (sessionId: string, text: string, attachments?: string[], sendId?: string) => ipcRenderer.invoke(IPC.NATIVE_SEND, { sessionId, text, attachments, sendId }),
    interrupt: (sessionId: string) => ipcRenderer.send(IPC.NATIVE_INTERRUPT, { sessionId }),
    retry: (sessionId: string) => ipcRenderer.send(IPC.NATIVE_RETRY, { sessionId }),
    continueTurn: (sessionId: string) => ipcRenderer.invoke(IPC.NATIVE_CONTINUE_TURN, { sessionId }),
    onSessionContext: (cb: (e: { sessionId: string; context: unknown }) => void) => {
      const handler = (_e: IpcRendererEvent, event: { sessionId: string; context: unknown }) => cb(event);
      ipcRenderer.on(IPC.NATIVE_SESSION_CONTEXT, handler);
      return () => ipcRenderer.removeListener(IPC.NATIVE_SESSION_CONTEXT, handler);
    },
    // The bound model's residency (unloaded/loading/loaded/sleeping).
    onModelState: (cb: (s: unknown) => void) => {
      const listener = (_e: unknown, s: unknown) => cb(s);
      ipcRenderer.on(IPC.NATIVE_MODEL_STATE, listener);
      return () => ipcRenderer.removeListener(IPC.NATIVE_MODEL_STATE, listener);
    },
    // Mode seeded or changed anywhere; the chip always takes it.
    onPermissionMode: (cb: (e: { sessionId: string; mode: string }) => void) => {
      const listener = (_e: unknown, e: { sessionId: string; mode: string }) => cb(e);
      ipcRenderer.on(IPC.NATIVE_PERMISSION_MODE, listener);
      return () => ipcRenderer.removeListener(IPC.NATIVE_PERMISSION_MODE, listener);
    },
  },
  providers: {
    ...shared.providers,
    // `key`: a candidate checked before it replaces the saved one.
    test: (id: string, key?: string) => ipcRenderer.invoke(IPC.PROVIDER_TEST, { id, key }),
    refreshAgyUsage: () => ipcRenderer.invoke(IPC.PROVIDER_AGY_REFRESH_USAGE),
  },
  // YOUCODED_CHATGPT=0 is the kill switch; the renderer requires `supported === true`.
  // unwrapInvokeError: signIn() throws sentences the card prints as-is, without Electron's prefix.
  chatgpt: {
    supported: process.env.YOUCODED_CHATGPT !== '0',
    status: (): Promise<ChatGptAccountStatus> => unwrapInvokeError(ipcRenderer.invoke(IPC.CHATGPT_STATUS)),
    signIn: (): Promise<boolean> => unwrapInvokeError(ipcRenderer.invoke(IPC.CHATGPT_SIGN_IN)),
    cancelSignIn: (): Promise<boolean> => unwrapInvokeError(ipcRenderer.invoke(IPC.CHATGPT_CANCEL_SIGN_IN)),
    signOut: (): Promise<boolean> => unwrapInvokeError(ipcRenderer.invoke(IPC.CHATGPT_SIGN_OUT)),
  },
  // What was used, by day, provider and model (usage view). The computer's window only.
  usage: {
    supported: true,
    history: () => unwrapInvokeError(ipcRenderer.invoke(IPC.USAGE_HISTORY)),
    accounts: () => unwrapInvokeError(ipcRenderer.invoke(IPC.USAGE_ACCOUNTS)),
  },
  // Like `chatgpt`; follows the native runtime. The key never crosses to the renderer.
  openrouter: {
    supported: process.env.YOUCODED_NATIVE !== '0',
    status: () => unwrapInvokeError(ipcRenderer.invoke(IPC.OPENROUTER_SIGN_IN_STATUS)),
    signIn: (): Promise<boolean> => unwrapInvokeError(ipcRenderer.invoke(IPC.OPENROUTER_SIGN_IN)),
    cancelSignIn: (): Promise<boolean> => unwrapInvokeError(ipcRenderer.invoke(IPC.OPENROUTER_CANCEL_SIGN_IN)),
  },
  // Antigravity's Google sign-in (main/agy/account.ts). `refresh: true` asks again: it can change outside the app.
  antigravity: {
    ...shared.antigravity,
    signIn: (): Promise<boolean> => unwrapInvokeError(ipcRenderer.invoke(IPC.ANTIGRAVITY_SIGN_IN)),
    cancelSignIn: (): Promise<boolean> => unwrapInvokeError(ipcRenderer.invoke(IPC.ANTIGRAVITY_CANCEL_SIGN_IN)),
    signOut: (): Promise<boolean> => unwrapInvokeError(ipcRenderer.invoke(IPC.ANTIGRAVITY_SIGN_OUT)),
  },
  // `claude auth status`. No sign-out: Claude Code owns its login. `refresh: true` skips main's cache.
  claudeCode: {
    ...shared.claudeCode,
    onInstallProgress: (cb: (p: import('../shared/claude-install-types').ClaudeInstallProgress) => void) => {
      const listener = (_e: unknown, p: import('../shared/claude-install-types').ClaudeInstallProgress) => cb(p);
      ipcRenderer.on(IPC.CLAUDE_CODE_INSTALL_PROGRESS, listener);
      return () => ipcRenderer.removeListener(IPC.CLAUDE_CODE_INSTALL_PROGRESS, listener);
    },
    signIn: (): Promise<boolean> => unwrapInvokeError(ipcRenderer.invoke(IPC.CLAUDE_CODE_SIGN_IN)),
    cancelSignIn: (): Promise<boolean> => unwrapInvokeError(ipcRenderer.invoke(IPC.CLAUDE_CODE_CANCEL_SIGN_IN)),
  },
  network: shared.network,
  mcp: shared.mcp,
  // The Mesh's Devices screens (main/ipc/mesh.ts). Every call answers "off" while the Mesh switch is off.
  mesh: {
    ...shared.mesh,
    state: () => ipcRenderer.invoke(IPC.MESH_STATE),
    notices: () => ipcRenderer.invoke(IPC.MESH_NOTICES),
    // The Resume list's chats from every paired device (see MeshChatFact). A window the Mesh is off for gets [] / a named "off".
    chats: (chatId?: string) => ipcRenderer.invoke(IPC.MESH_CHATS, ...(chatId ? [{ chatId }] : [])),
    restoreFromGithub: () => ipcRenderer.invoke(IPC.MESH_RESTORE_FROM_GITHUB, {}),
    projectFiles: (req: { folder: string }) => ipcRenderer.invoke(IPC.MESH_PROJECT_FILES, req),
    watchedFiles: (req: { chatId: string; paths: string[] }) => ipcRenderer.invoke(IPC.MESH_WATCHED_FILES, req),
    getProjectFile: (req: { folder: string; path: string }) => ipcRenderer.invoke(IPC.MESH_PROJECT_FILE_GET, req),
    stopProjectFile: (req: { folder: string; path: string }) => ipcRenderer.invoke(IPC.MESH_PROJECT_FILE_STOP, req),
    trashList: () => ipcRenderer.invoke(IPC.MESH_TRASH_LIST, {}),
    batteryExemptionStatus: () => ipcRenderer.invoke(IPC.MESH_BATTERY_EXEMPTION_STATUS, {}),
    batteryAskShown: () => ipcRenderer.invoke(IPC.MESH_BATTERY_ASK_SHOWN, {}),
    directGet: () => ipcRenderer.invoke(IPC.MESH_DIRECT_GET, {}),
    directAskShown: () => ipcRenderer.invoke(IPC.MESH_DIRECT_ASK_SHOWN, {}),
    // WHY a push that only says "ask": the list itself is read with syncProblems()
    onSyncProblemsChanged: (cb: () => void) => {
      const listener = () => cb();
      ipcRenderer.on(IPC.MESH_SYNC_PROBLEMS_CHANGED, listener);
      return () => ipcRenderer.removeListener(IPC.MESH_SYNC_PROBLEMS_CHANGED, listener);
    },
    onFetchProjectEvent: (cb: (e: unknown) => void) => {
      const listener = (_e: unknown, payload: unknown) => cb(payload);
      ipcRenderer.on(IPC.MESH_FETCH_PROJECT_EVENT, listener);
      return () => ipcRenderer.removeListener(IPC.MESH_FETCH_PROJECT_EVENT, listener);
    },
    // WHY a push that only says "ask": the notice itself is read with notices() (and acknowledged only once shown), so a push that arrives with no window listening loses nothing.
    onStateChanged: (cb: (state: import('../shared/mesh-devices-types').MeshState) => void) => {
      const listener = (_e: unknown, state: import('../shared/mesh-devices-types').MeshState) => cb(state);
      ipcRenderer.on(IPC.MESH_STATE_CHANGED, listener);
      return () => ipcRenderer.removeListener(IPC.MESH_STATE_CHANGED, listener);
    },
    onSettingsArrived: (cb: (rows?: string[] | null) => void) => {
      const listener = (_e: unknown, rows?: string[] | null) => cb(rows);
      ipcRenderer.on(IPC.MESH_SETTINGS_ARRIVED, listener);
      return () => ipcRenderer.removeListener(IPC.MESH_SETTINGS_ARRIVED, listener);
    },
    onNoticesChanged: (cb: () => void) => {
      const listener = () => cb();
      ipcRenderer.on(IPC.MESH_NOTICES_CHANGED, listener);
      return () => ipcRenderer.removeListener(IPC.MESH_NOTICES_CHANGED, listener);
    },
  },
  search: shared.search,
  // Security: main clamps maxBytes (shared/read-head.ts) and refuses sensitive paths.
  fs: shared.fs,
  // Scores are raw numbers; wording lives in game-registry.ts.
  arcade: shared.arcade,
  // "Always allow" rules, keyed by PROJECT SLUG (the cwd cannot be recovered from it).
  permissions: shared.permissions,
  assistants: shared.assistants,
  linkedAgents: shared.linkedAgents,
  specialists: {
    ...shared.specialists,
    list: (opts?: { cwd?: string; ensurePersonalFolder?: boolean }) => ipcRenderer.invoke('specialists:list', opts),
  },
  engine: {
    ...shared.engine,
    onInstallProgress: (cb: (p: unknown) => void) => {
      const listener = (_e: unknown, p: unknown) => cb(p);
      ipcRenderer.on(IPC.ENGINE_INSTALL_PROGRESS, listener);
      return () => ipcRenderer.removeListener(IPC.ENGINE_INSTALL_PROGRESS, listener);
    },
    onStatusChanged: (cb: (s: unknown) => void) => {
      const listener = (_e: unknown, s: unknown) => cb(s);
      ipcRenderer.on(IPC.ENGINE_STATUS_CHANGED, listener);
      return () => ipcRenderer.removeListener(IPC.ENGINE_STATUS_CHANGED, listener);
    },
  },
  models: {
    ...shared.models,
    onDownloadProgress: (cb: (p: unknown) => void) => {
      const listener = (_e: unknown, p: unknown) => cb(p);
      ipcRenderer.on(IPC.MODELS_DOWNLOAD_PROGRESS, listener);
      return () => ipcRenderer.removeListener(IPC.MODELS_DOWNLOAD_PROGRESS, listener);
    },
  },
  // `voice.sendAudio` and `micAccess` are DESKTOP ONLY (a phone's OS owns the microphone); the renderer
  // checks they exist.
  voiceVocabulary: {
    get: (): Promise<string[]> => ipcRenderer.invoke(IPC.VOICE_VOCABULARY_GET),
    save: (phrases: string[]): Promise<void> => ipcRenderer.invoke(IPC.VOICE_VOCABULARY_SAVE, { phrases }),
  },
  voice: {
    status: (): Promise<unknown> => ipcRenderer.invoke(IPC.VOICE_STATUS),
    download: (): Promise<void> => ipcRenderer.invoke(IPC.VOICE_DOWNLOAD),
    cancelDownload: (): Promise<void> => ipcRenderer.invoke(IPC.VOICE_DOWNLOAD, { cancel: true }),
    start: (): Promise<void> => ipcRenderer.invoke(IPC.VOICE_START),
    stop: (): Promise<void> => ipcRenderer.invoke(IPC.VOICE_STOP),
    cancel: (): Promise<void> => ipcRenderer.invoke(IPC.VOICE_CANCEL),
    micAccess: (): Promise<unknown> => ipcRenderer.invoke(IPC.VOICE_MIC_ACCESS),
    // Audio slice plus the worklet's loudness: main owns the silence stop and does not re-measure.
    sendAudio: (chunk: ArrayBuffer, rms: number) => ipcRenderer.send(IPC.VOICE_AUDIO, { chunk, rms }),
    onEvent: (cb: (e: unknown) => void) => {
      const listener = (_e: unknown, payload: unknown) => cb(payload);
      ipcRenderer.on(IPC.VOICE_EVENT, listener);
      return () => ipcRenderer.removeListener(IPC.VOICE_EVENT, listener);
    },
  },
  // Hardware back button is Android only; no-ops for shape parity.
  system: {
    notifyStackState: (_empty: boolean) => {
    },
    onBack: (_cb: () => void) => {
      return () => {};
    },
  },
  artifacts: {
    ...shared.artifacts,
    listProjectsIndex: (opts?: { withCounts?: boolean }) =>
      ipcRenderer.invoke('artifacts:list-projects-index', opts),
    // For binary viewers: base64, or a Uint8Array with `{ raw: true }`.
    readBinary: (absolutePath: string, opts?: { raw?: boolean; attachment?: boolean }) =>
      ipcRenderer.invoke('artifacts:read-binary', opts?.attachment === true ? { absolutePath, raw: opts.raw === true, attachment: true }
        : opts?.raw === true ? { absolutePath, raw: true } : { absolutePath }),
    // Remote only; the desktop answers 'not-remote'.
    download: (absolutePath: string, opts?: { projectRoot?: string; artifactId?: string }) =>
      ipcRenderer.invoke('artifacts:download', { absolutePath, ...opts }),
    onChanged: (cb: (event: any) => void) => {
      const handler = (_e: any, payload: any) => cb(payload);
      ipcRenderer.on('artifacts:changed', handler);
      return () => ipcRenderer.removeListener('artifacts:changed', handler);
    },
  },
  // Automations (pages-finish step 4). Shape: shared/automation-types.ts AutomationsBridge. Every change
  // answers with the fresh list, and `onChanged` carries it to every window when a run starts, waits or ends.
  automations: {
    list: () => ipcRenderer.invoke(IPC.AUTOMATIONS_LIST),
    runs: (id: string) => ipcRenderer.invoke(IPC.AUTOMATIONS_RUNS, { id }),
    save: (job: unknown) => ipcRenderer.invoke(IPC.AUTOMATIONS_SAVE, { job }),
    setEnabled: (id: string, enabled: boolean) => ipcRenderer.invoke(IPC.AUTOMATIONS_SET_ENABLED, { id, enabled }),
    runNow: (id: string) => ipcRenderer.invoke(IPC.AUTOMATIONS_RUN_NOW, { id }),
    stop: (id: string) => ipcRenderer.invoke(IPC.AUTOMATIONS_STOP, { id }),
    answer: (id: string, allow: boolean, note?: string, fromNowOn?: boolean, question?: string) => ipcRenderer.invoke(IPC.AUTOMATIONS_ANSWER, { id, allow, note, fromNowOn, question }),
    remove: (id: string) => ipcRenderer.invoke(IPC.AUTOMATIONS_REMOVE, { id }),
    transcript: (id: string, runId: string, before?: number) => ipcRenderer.invoke(IPC.AUTOMATIONS_TRANSCRIPT, { id, runId, before }),
    pageStart: (pageId: string, how: { job?: string; event?: string; data?: string }) => ipcRenderer.invoke(IPC.AUTOMATIONS_PAGE_START, { pageId, ...how }),
    onChanged: (cb: (jobs: any[]) => void) => {
      const handler = (_e: any, jobs: any[]) => cb(jobs);
      ipcRenderer.on(IPC.AUTOMATIONS_CHANGED, handler);
      return () => ipcRenderer.removeListener(IPC.AUTOMATIONS_CHANGED, handler);
    },
    onProposed: (cb: (draft: any) => void) => {
      const handler = (_e: any, draft: any) => cb(draft);
      ipcRenderer.on(IPC.AUTOMATIONS_PROPOSED, handler);
      return () => ipcRenderer.removeListener(IPC.AUTOMATIONS_PROPOSED, handler);
    },
  },
  // Shape: shared/pages-types.ts PagesBridge.
  pages: {
    list: () => ipcRenderer.invoke(IPC.PAGES_LIST),
    get: (id: string, opts?: { dataOnly?: boolean }) => ipcRenderer.invoke(IPC.PAGES_GET, { id, ...(opts?.dataOnly ? { dataOnly: true } : {}) }),
    setPinned: (id: string, pinned: boolean) => ipcRenderer.invoke(IPC.PAGES_SET_PINNED, { id, pinned }),
    setData: (id: string, data: unknown, edit?: unknown) => ipcRenderer.invoke(IPC.PAGES_SET_DATA, { id, data, edit }),
    onChanged: (cb: (pages: any[]) => void) => {
      const handler = (_e: any, pages: any[]) => cb(pages);
      ipcRenderer.on(IPC.PAGES_CHANGED, handler);
      return () => ipcRenderer.removeListener(IPC.PAGES_CHANGED, handler);
    },
    // `keys`: a pasted key per connection, or 'saved'. Security: main decides what is accepted.
    approve: (id: string, keys: Record<string, string>, addresses?: Record<string, string>, folders?: Record<string, string>, acknowledgedPrograms?: string[]) => ipcRenderer.invoke(IPC.PAGES_APPROVE, { id, keys, addresses, folders, acknowledgedPrograms }),
    removeConnection: (id: string, connectionId: string) => ipcRenderer.invoke(IPC.PAGES_REMOVE_CONNECTION, { id, connectionId }),
    openWebsite: (id: string, url: string, remember: boolean, open: boolean) => ipcRenderer.invoke(IPC.PAGES_OPEN_WEBSITE, { id, url, remember, open }),
    forgetOpenSite: (id: string, site: string) => ipcRenderer.invoke(IPC.PAGES_FORGET_OPEN_SITE, { id, site }),
    assistantChats: (id: string) => ipcRenderer.invoke(IPC.PAGES_ASSISTANT_CHATS, { id }),
    versions: (id: string) => ipcRenderer.invoke(IPC.PAGES_VERSIONS, { id }),
    restoreVersion: (id: string, at: number) => ipcRenderer.invoke(IPC.PAGES_RESTORE_VERSION, { id, at }),
    // A page's files (pages-finish step 2): main knows the calling window itself, and shows the Open/Save windows for it.
    files: (id: string, req: unknown) => ipcRenderer.invoke(IPC.PAGES_FILES, { id, request: req }),
    chooseFolder: () => ipcRenderer.invoke(IPC.PAGES_CHOOSE_FOLDER),
    setFolder: (id: string, connectionId: string, token: string) => ipcRenderer.invoke(IPC.PAGES_SET_FOLDER, { id, connectionId, token }),
    forgetFile: (id: string, connectionId: string, fileId: string) => ipcRenderer.invoke(IPC.PAGES_FORGET_FILE, { id, connectionId, fileId }),
    listFolder: (id: string, ask: string, folder: string) => ipcRenderer.invoke(IPC.PAGES_LIST_FOLDER, { id, ask, folder }),
    refresh: (id: string) => ipcRenderer.invoke(IPC.PAGES_REFRESH, { id }),
    savedKeys: () => ipcRenderer.invoke(IPC.PAGES_SAVED_KEYS),
    // Delete a page; `deleteAutomations` names the linked automations to delete with it (the rest are kept, unlinked).
    deletePage: (id: string, deleteAutomations: string[]) => ipcRenderer.invoke(IPC.PAGES_DELETE, { id, deleteAutomations }),
    // Both parts: a key is identified by service AND address.
    deleteSavedKey: (service: string, address: string) => ipcRenderer.invoke(IPC.PAGES_DELETE_SAVED_KEY, { service, address }),
    fetch: (id: string, req: unknown) => ipcRenderer.invoke(IPC.PAGES_FETCH, { id, request: req }), plaid: (id: string, req: unknown) => ipcRenderer.invoke(IPC.PAGES_PLAID, { id, request: req }),
    // Security: main checks the page's approved `program` line AND the file's hash.
    runProgram: (id: string, file: string, input: string) => ipcRenderer.invoke(IPC.PAGES_RUN_PROGRAM, { id, file, input }),
    stopPrograms: (id: string) => ipcRenderer.invoke(IPC.PAGES_STOP_PROGRAMS, { id }),
    // Sockets and video held through main; main identifies the calling window itself.
    socketOpen: (req: unknown) => ipcRenderer.invoke(IPC.PAGES_SOCKET_OPEN, req), socketSend: (req: unknown) => ipcRenderer.invoke(IPC.PAGES_SOCKET_SEND, req),
    socketClose: (req: unknown) => ipcRenderer.invoke(IPC.PAGES_SOCKET_CLOSE, req), socketPing: (req: unknown) => ipcRenderer.invoke(IPC.PAGES_SOCKET_PING, req),
    videoStart: (req: unknown) => ipcRenderer.invoke(IPC.PAGES_VIDEO_START, req), videoStop: (req: unknown) => ipcRenderer.invoke(IPC.PAGES_VIDEO_STOP, req), videoPing: (req: unknown) => ipcRenderer.invoke(IPC.PAGES_VIDEO_PING, req),
    onSocketEvent: (cb: (e: unknown) => void) => { const h = (_e: unknown, ev: unknown) => cb(ev); ipcRenderer.on(IPC.PAGES_SOCKET_EVENT, h); return () => ipcRenderer.removeListener(IPC.PAGES_SOCKET_EVENT, h); },
  },
  // Pages sharing (task 16): share, add, update. Shape: shared/page-share-types.ts PageShareBridge. Every call sends ONE
  // object; main takes the caller from the window itself, never from the request.
  pageShare: {
    prepare: (pageId: string) => ipcRenderer.invoke(IPC.PAGESHARE_PREPARE, { pageId }),
    discard: (prepId: string) => ipcRenderer.invoke(IPC.PAGESHARE_DISCARD, { prepId }),
    publish: (prepId: string, who: 'everyone' | 'private', includeEntries: boolean) => ipcRenderer.invoke(IPC.PAGESHARE_PUBLISH, { prepId, who, includeEntries }),
    packageBytes: (prepId: string) => ipcRenderer.invoke(IPC.PAGESHARE_PACKAGE_BYTES, { prepId }),
    saveFile: (prepId: string, includeEntries?: boolean) => ipcRenderer.invoke(IPC.PAGESHARE_SAVE_FILE, { prepId, includeEntries }),
    chooseFile: () => ipcRenderer.invoke(IPC.PAGESHARE_CHOOSE_FILE),
    upload: (base64: string) => ipcRenderer.invoke(IPC.PAGESHARE_UPLOAD, { base64 }),
    inspect: (source: unknown) => ipcRenderer.invoke(IPC.PAGESHARE_INSPECT, { source }),
    add: (inspectId: string, mode: string, opts?: { projectName?: string; tickedAutomations?: number[] }) => ipcRenderer.invoke(IPC.PAGESHARE_ADD, { inspectId, mode, ...opts }),
    updates: () => ipcRenderer.invoke(IPC.PAGESHARE_UPDATES),
    state: (pageId: string) => ipcRenderer.invoke(IPC.PAGESHARE_STATE, { pageId }),
    listing: (pageId: string) => ipcRenderer.invoke(IPC.PAGESHARE_LISTING, { pageId }),
    browse: () => ipcRenderer.invoke(IPC.PAGESHARE_BROWSE),
    updateApply: (pageId: string, choice: string, contentId?: string) => ipcRenderer.invoke(IPC.PAGESHARE_UPDATE_APPLY, { pageId, choice, contentId }),
    keepChanges: (pageId: string, action: string) => ipcRenderer.invoke(IPC.PAGESHARE_KEEP_CHANGES, { pageId, action }),
    notes: (pageId: string) => ipcRenderer.invoke(IPC.PAGESHARE_NOTES, { pageId }),
    answerNotes: (pageId: string, allow: boolean, hash: string) => ipcRenderer.invoke(IPC.PAGESHARE_ANSWER_NOTES, { pageId, allow, hash }),
    onUpdateChanged: (cb: (list: any[]) => void) => {
      const handler = (_e: any, list: any[]) => cb(list);
      ipcRenderer.on(IPC.PAGESHARE_UPDATE_CHANGED, handler);
      return () => ipcRenderer.removeListener(IPC.PAGESHARE_UPDATE_CHANGED, handler);
    },
  },
  // The walled-off address for untrusted documents (pages sharing task 18). Every call sends ONE object; main takes the
  // owner from the window itself, never from the request. Desktop windows only for now (capabilities.wall).
  wall: {
    open: (kind: string, document: string) => ipcRenderer.invoke(IPC.WALL_OPEN, { kind, document }),
    close: (token: string) => ipcRenderer.invoke(IPC.WALL_CLOSE, { token }),
  },
  // Every call carries `path`, which main containment-checks.
  docComments: {
    ...shared.docComments,
    // `projectRoot` says which project's copy of a relative path changed.
    onChanged: (cb: (evt: { path: string; projectRoot?: string }) => void) => {
      const handler = (_e: any, evt: { path: string; projectRoot?: string }) => cb(evt);
      ipcRenderer.on('docComments:changed', handler);
      return () => ipcRenderer.removeListener('docComments:changed', handler);
    },
  },
  git: {
    ...shared.git,
    onChanged: (cb: (event: any) => void) => {
      const handler = (_e: any, payload: any) => cb(payload);
      ipcRenderer.on('git:changed', handler);
      return () => ipcRenderer.removeListener('git:changed', handler);
    },
  },
  // Editor requests reach main only via invoke (main re-checks). Shape: shared/office-types.ts.
  office: {
    ...shared.office,
    // After a restore, the editor holding the token reopens its file (EditorFrame).
    onChanged: (cb: (p: { path: string; token: string; outside?: boolean }) => void) => officePush(IPC.OFFICE_CHANGED, cb),
    // Before its window closes, its editors journal their newest edits (main/office/office-journal-sync.ts) — desktop only.
    onJournalRequest: (cb: (id: string) => void) => officePush(IPC.OFFICE_JOURNAL_REQUEST, cb),
    journalDone: (id: string) => ipcRenderer.send(IPC.OFFICE_JOURNAL_DONE, { id }),
    // A quit refused for unsaved files (main/unsaved-quit.ts) — desktop only.
    onUnsavedPrompt: (cb: (p: unknown) => void) => officePush(IPC.OFFICE_UNSAVED_PROMPT, cb),
    proceedClose: () => ipcRenderer.send(IPC.OFFICE_PROCEED),
    dismissPrompt: () => ipcRenderer.send(IPC.OFFICE_DISMISS),
    setOtherUnsaved: (names: string[]) => ipcRenderer.send(IPC.OFFICE_OTHER_UNSAVED, { names }),
    // Comments on an open document go through its editor (main/office/office-comments.ts) — desktop only.
    onCommentsRequest: (cb: (req: { token: string; id: string; op: unknown }) => void) => officePush(IPC.OFFICE_COMMENTS_REQUEST, cb),
    commentsAnswer: (id: string, result: unknown, token: string) => ipcRenderer.send(IPC.OFFICE_COMMENTS_ANSWER, { id, result, token }),
    commentsChanged: (token: string) => ipcRenderer.send(IPC.OFFICE_COMMENTS_CHANGED, { token }),
  },
  project: shared.project,
  chatImport: shared.chatImport,
  chatsearch: shared.chatsearch,
  // `satisfies` (erased at build) keeps this shape in step with remote-shim.ts.
} satisfies PreloadBridge);
