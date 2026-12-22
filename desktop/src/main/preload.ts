import { contextBridge, ipcRenderer, IpcRendererEvent, webFrame, webUtils } from 'electron';
import type { AuthStartResponse, AuthPollResponse } from '../renderer/state/marketplace-api-client';
import type { MarketplaceUser } from './marketplace-auth-store';
import type { ApiResult } from './marketplace-api-handlers';
import type { AttentionSummary, AttentionPresence, AttentionReport, PerformanceConfigSnapshot, ReopenEntry, SessionMetaResult, TranscriptEvent } from '../shared/types';
// Type-only (erased at build), so the sandboxed preload still resolves nothing at
// runtime — same footing as the '../shared/types' line above.
import type { FirstRunState } from '../shared/first-run-types';
import type { ChatGptAccountStatus } from '../shared/chatgpt-types';
import type { ClaudeAccountStatus } from '../shared/claude-account-types';
import type { AgyAccountStatus } from '../shared/agy-account-types';
import type { AgyReporterResult, AgyReporterStatus } from '../shared/agy-notice';
import type { PreloadBridge } from '../shared/backend-contract';
// WHY these may be runtime imports: scripts/build-preload.mjs bundles this file into one, because Electron's sandboxed
// preload can require nothing but `electron`.
import { IPC } from '../shared/backend-contract';
import { DESKTOP_WINDOW_CAPABILITIES, PROTOCOL_VERSION } from '../shared/capabilities';
import { bridgeMethods } from '../shared/bridge-methods';

// WHY: buddy geometry and pointer offsets are native DIPs, so its CSS pixels
// must stay at 100% even when a same-origin main window is zoomed. In Electron
// 41 webFrame sets a temporary per-frame zoom (unlike webContents' host zoom).
// Reapply on every preload/reload, without splitting theme protocol or storage
// into another session, or resetting the main window's chosen zoom.
const buddyMode = new URLSearchParams(location.search).get('mode');
if (['buddy-mascot', 'buddy-chat', 'buddy-bar'].includes(buddyMode ?? '')) {
  webFrame.setZoomFactor(1);
}

// WHY type-only shared alias: avoid a drifting mirrored update result in the sandbox.
type ChangelogIpcResult = import('../shared/update-install-types').UpdateChangelogResult;

// The pushes `session.open`'s answer replays through the live listeners (see session.play below). A list, not "anything", so a
// confused answer cannot make this window emit a channel it never meant to (an ipcRenderer.emit of an arbitrary name).
const PLAYABLE_PUSHES = new Set<string>([
  'transcript:event', 'hook:event', 'hook:replay-complete', 'specialists:event',
  'native:shell-event', 'native:session-context', 'native:permission-mode', 'native:model-state',
  // One-core R5-4a: the shared lines and live facts, and a Claude Code session's mode as the host read it.
  'session:live', 'session:permission-mode',
  // WHY (Antigravity round-2 fault 1): an Antigravity chat's mode, model and context size reach a reloaded or second window ONLY in its fill.
  // Left off this list, the computer sent them and this window dropped them, so the bar lost the mode (a chat in Auto no longer said so),
  // the model and the plan limits. tests/preload-session-play.test.ts runs this real file and pins every kept push as playable.
  'agy:side-update',
]);

// ── Hitch recorder, renderer half (2026-10-05) ─────────────────────────────────────────
// WHY here: a second preload file would need its own per-window registration. The main half (hitch-recorder.ts) documents
// what is and is not recorded; this half only OBSERVES what the browser already measured:
// it adds no work when nothing is slow (the observers call back only for a >50 ms frame or
// a >=104 ms interaction) and never reads text, keys or element content. Desktop only —
// nothing is added to window.claude, so the shared bridge shape is untouched.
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
  // WHY: small inputs must not crowd out severe evidence. Main independently enforces this bounded 30 + 5 policy.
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
  // Only scripts of the app's own bundle may be named: Chromium reports a script's URL/function even when it is a user file
  // (e.g. a file:// path), so anything outside this window's own base is "other" with no function name.
  const own = (u: unknown): boolean => typeof u === 'string' && (u === '' || /^(data|blob):/.test(u) || u.startsWith(env.base));
  const base = (u: unknown): string => {
    if (typeof u !== 'string' || !u || /^(data|blob):/.test(u)) return 'inline'; // never carry inline/blob content
    if (!u.startsWith(env.base)) return 'other';
    return u.split(/[?#]/)[0].split('/').pop()!.slice(0, 60);
  };
  // Invoker -> a shape that cannot carry user data: '' for script starts (the invoker IS the script URL), 'url' for anything
  // path/URL-like, TAG.onevent for element listeners (ids and classes dropped), a plain dotted name otherwise.
  const invoker = (type: unknown, raw: unknown): string => {
    if (type === 'classic-script' || type === 'module-script') return '';
    const v = String(raw || '').slice(0, 200);
    if (/[/?\s\\]|:\/\//.test(v)) return 'url';
    const el = /^([A-Za-z][A-Za-z0-9-]*)[#.].*\.(on[a-z]+)$/.exec(v);
    if (el) return `${el[1]}.${el[2]}`;
    const plain = v.replace(/#.*$/, '');
    return /^[A-Za-z0-9_.:-]{1,60}$/.test(plain) && /^[A-Za-z]+(?:[.:][A-Za-z]+)?$/.test(plain) && !/^[A-Z]+\.[a-z-]+$/.test(plain) ? plain : plain ? 'other' : '';
  };
  // Hitch-time context only: no layout reads. The element count walks the tree, so it is
  // cached for 10 s — a burst of hitches pays for it once.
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
  // ── Switch marks (2026-10-05) ───────────────────────────────────────────────────────────
  // WHAT: one `switch` line per session switch (format + privacy: docs/hitch-recorder.md, validation: hitch-validate.ts).
  // HOW IT HEARS ABOUT A SWITCH: the page (renderer/state/switch-marks.ts) dispatches a DOM event on `document` — nothing is added
  // to window.claude, so the bridge shape stays shared with Android/remote. The detail is a JSON STRING (a plain object would not
  // survive the world boundary) holding enums, ints and the session id; the id is used ONLY to find the pane in memory and is never
  // sent to main or written. Anything unexpected in the detail is ignored.
  // COST: nothing runs between switches except two idle event listeners. A switch arms: one requestAnimationFrame (first frame),
  // one MutationObserver on the visible chat pane (childList/subtree/characterData only — attributes are not watched), one
  // layout-shift observer and one or two timers, and ALL of it is torn down when the switch settles, is interrupted, or after
  // SW_CAP_MS, whichever is first. No layout reads: entry counts walk a handful of siblings, never the pane's whole subtree.
  // DEFINITIONS (blind spots are documented, not hidden):
  //  - START: the user's input event timestamp (pointerdown/click/keydown) when the page passed one, else the moment the page noticed.
  //  - FIRST FRAME: the first task after the animation frame that followed React's commit of the new pane — i.e. about when that
  //    frame was produced. Not a GPU "presented" time (no browser API gives one to a page).
  //  - SETTLED (chat view): SW_QUIET_MS with no DOM change in the pane and no layout shift; reported as the moment of the LAST change
  //    (never earlier than the first frame). Pure paint/GPU work, CSS animations and attribute-only changes are invisible to it.
  //  - SETTLED (terminal view): xterm draws on a canvas, so a DOM observer sees nothing. It is the moment xterm finished PARSING the
  //    backlog the hidden terminal had queued (an empty write whose callback runs after the drain), or the first frame if there was
  //    none. WebGL repaint after that is not seen.
  //  - A streaming destination whose pane never goes quiet ends at the cap with settled = null, why = "streaming".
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
    // Deliver what the browser has queued, so the last frames/events/mutations/shifts count (the handlers file them under `sw`,
    // so the switch is still open here).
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
      // Chat view: only a shift of something INSIDE the new pane counts. The document-wide observer also sees the session strip's
      // pills resizing for ~200 ms after every switch (measured on the rig: ~14 tiny shifts per switch, even into an empty chat), which
      // would otherwise read as "the new pane is still changing". A shift with no usable source node cannot be attributed and is skipped.
      // Shifts the browser calls "caused by input" (any shift within 500 ms of the click, i.e. every one of a real switch's) DO count:
      // the switch is the cause, which is exactly what is being measured. Terminal view: all shifts are counted but do not delay settling.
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
    // First frame = the first TASK after the frame whose rAF callback ran next (the rAF callback itself runs BEFORE that frame is drawn).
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

// Strip the transport prefix Electron puts on a rejected invoke (see the
// `chatgpt` namespace for why), keeping the handler's own sentence. Anything
// that is not that exact shape is rethrown untouched.
const INVOKE_ERROR_PREFIX = /^Error invoking remote method '[^']*': (?:Error: )?/;
/** Subscribe to one of main's office:* pushes; returns the unsubscribe. WHY a helper (final
 *  review, finding 7): the five office pushes were each a hand-written listener crammed onto one
 *  line; one shape keeps them readable and identical. */
function officePush<A extends unknown[]>(channel: string, cb: (...args: A) => void): () => void {
  const h = (_e: IpcRendererEvent, ...args: unknown[]) => cb(...(args as A));
  ipcRenderer.on(channel, h);
  return () => { ipcRenderer.off(channel, h); };
}

function unwrapInvokeError<T>(p: Promise<T>): Promise<T> {
  return p.catch((e: unknown) => {
    if (e instanceof Error && INVOKE_ERROR_PREFIX.test(e.message)) {
      throw new Error(e.message.replace(INVOKE_ERROR_PREFIX, ''));
    }
    throw e;
  });
}

// Turn a main-process {ok:false,error} answer into a rejection. Main never
// throws across IPC (house rule); the naming UI needs a rejection so its
// ErrorState + Retry can show what actually went wrong.
async function unwrap(p: Promise<any>): Promise<void> {
  const r = await p;
  if (!r || r.ok !== true) throw new Error(r?.error || 'That could not be saved.');
}

// WHY (2026-09-29 one-core R2): every call below sends ONE object ({ sessionId, text }, not (sessionId, text)) — the same object the phone sends, so one handler can serve both doors and two same-typed arguments can no longer be swapped unnoticed. tests/wire-shape-parity.test.ts checks these keys against preload's.
// The Browser namespace's two helpers: an invoke, and a push channel as subscribe → unsubscribe.
const browserInvoke = (ch: string, payload?: unknown) => ipcRenderer.invoke(ch, payload);
const browserListen = (ch: string) => (cb: (v: any) => void) => {
  const h = (_e: IpcRendererEvent, v: any) => cb(v);
  ipcRenderer.on(ch, h);
  return () => { ipcRenderer.removeListener(ch, h); };
};

// The requests shared with the phone page. Windows are not on a network, so the wait option is dropped.
const shared = bridgeMethods({ call: (channel, ...rest) => ipcRenderer.invoke(channel, ...rest.slice(0, 1)) });

contextBridge.exposeInMainWorld('claude', {
  setFavorites: shared.setFavorites,
  getIncognito: shared.getIncognito,
  setIncognito: shared.setIncognito,
  // Dev-instance descriptor from `run-dev.sh --label` (YOUCODED_DEV_LABEL). The
  // StatusBar version pill shows it so concurrent dev instances are tellable
  // apart FROM INSIDE the window: the OS window title is set too, but KDE/Wayland
  // taskbars group by app id and render the app name, not the per-window caption,
  // so the title alone isn't reliably visible. null in the built app (env unset).
  // Same sandboxed process.env read the `native.supported` kill switch uses.

  devLabel: process.env.YOUCODED_DEV_LABEL?.trim() || null,

  // WHY (one-core R4-1, seam S7): what this screen can do, as ONE object. A phone is sent the same shape in `auth:ok`
  // (main/remote-server.ts); the screens read `window.claude.capabilities` and never guess from "am I Android". The
  // WHY runtime overrides of the generated shared values: native sessions and ChatGPT each have their own kill switch.
  protocolVersion: PROTOCOL_VERSION,
  capabilities: { ...DESKTOP_WINDOW_CAPABILITIES, nativeSessions: process.env.YOUCODED_NATIVE !== '0', chatgptAccount: process.env.YOUCODED_CHATGPT !== '0' },

  // Session naming. Its own top-level namespace because the renderer decides
  // whether the whole feature exists by asking whether this own-property is
  // present (components/assistant-settings/naming-api.ts) — a nested member
  // behind the bridge's callable catch-all would answer "yes" everywhere.
  //
  // The writes REJECT on refusal instead of resolving {ok:false}: the
  // settings card and the rename dialog show <ErrorState> from a caught error
  // and keep the previously saved value, which a resolved failure would paint
  // over as success.
  sessionNaming: {
    ...shared.sessionNaming,
    set: (value: unknown) => unwrap(ipcRenderer.invoke(IPC.SESSION_NAMING_SET, { value })),
    rename: (sessionId: string, title: string) =>
      unwrap(ipcRenderer.invoke(IPC.SESSION_NAMING_RENAME, { sessionId, title })),
  },
  session: {
    ...shared.session,
    // WHY: begin returns the pending token immediately; wait is a separate bounded observation.
    handoff: shared.session.handoff,
    create: (opts: { name: string; cwd: string; skipPermissions: boolean; cols?: number; rows?: number; resumeSessionId?: string; provider?: 'claude' | 'native'; model?: string }) =>
      ipcRenderer.invoke(IPC.SESSION_CREATE, opts),
    // The ONE way a conversation is filled (one-core R5-2; the host half is main/session-open.ts): the newest page, the record's recent
    // past and what only memory holds. The caller applies the answer, then calls `play` for the pushes in it. Until the answer is sent,
    // main holds this window's pushes for the session, so the answer and the live stream never overlap or leave a gap.
    open: (req: { sessionId: string; claudeSessionId?: string; projectSlug?: string; fresh?: boolean }) =>
      ipcRenderer.invoke(IPC.SESSION_OPEN, req),
    // End a PHONE's watch of one conversation (one-core R5-3). A window has no such thing (its audience is ownership), so the
    // computer's door answers ok and changes nothing; this exists so the bridge has one shape on every screen.
    unwatch: (sessionId: string) => ipcRenderer.invoke(IPC.SESSION_UNWATCH, { sessionId }),
    // Hand pushes (an open's `before` / `after`) to the SAME listeners a live push reaches. `ipcRenderer` is an event emitter, so
    // emitting the channel locally runs exactly the handlers `on.*` registered, with no second set of rules for a filled window.
    onRefill: (cb: (sessionId: string) => void) => {
      const handler = (_e: IpcRendererEvent, sessionId: string) => cb(sessionId);
      ipcRenderer.on(IPC.SESSION_REFILL, handler);
      return () => { ipcRenderer.removeListener(IPC.SESSION_REFILL, handler); };
    },
    play: (pushes: Array<{ type: string; payload: unknown }>) => {
      for (const p of pushes ?? []) {
        if (!PLAYABLE_PUSHES.has(p.type)) continue;
        try { ipcRenderer.emit(p.type, {}, p.payload); } catch (e) { console.error('[preload] replayed push failed:', p.type, e); }
      }
    },
    list: () => ipcRenderer.invoke(IPC.SESSION_LIST),
    // The desktop talks over IPC, so there is no connection to be down. Present on both
    // bridges so the composer can ask without knowing which one it has.
    canSend: () => true,
    sendInput: (sessionId: string, text: string, notice?: 'model-switch', sendId?: string) =>
      ipcRenderer.send(IPC.SESSION_INPUT, { sessionId, text, notice, sendId }),
    queue: { action: (sessionId: string, action: import('../shared/conversation-queue-channel-types').ConversationQueueAction) => ipcRenderer.invoke(IPC.SESSION_QUEUE_ACTION, { sessionId, action }) },
    control: (sessionId: string, request: import('../shared/claude-control-types').ClaudeControlRequest) => ipcRenderer.invoke(IPC.SESSION_CLAUDE_CONTROL, { sessionId, request }),
    // "Did the computer get my message?" (one-core R5-4b). A window's sends never cross a network, but the shape is the same on every screen.
    sendOutcomes: (sessionId: string, ids: string[]) =>
      ipcRenderer.invoke(IPC.SESSION_SEND_OUTCOMES, { sessionId, ids }),
    resize: (sessionId: string, cols: number, rows: number) =>
      ipcRenderer.send(IPC.SESSION_RESIZE, { sessionId, cols, rows }),
    signalReady: (sessionId: string) =>
      ipcRenderer.send(IPC.TERMINAL_READY, { sessionId }),
    // Flow control: "this terminal finished drawing `chars` characters" — lets main lift the brake on a
    // flooding program. Fire-and-forget; only a window the session routes to is believed (terminal-output-router.ts).
    ackOutput: (sessionId: string, chars: number) =>
      ipcRenderer.send(IPC.TERMINAL_ACK, { sessionId, chars }),
    // A hidden window's backlog was cut: ask the program to repaint once (main arbitrates the size nudge).
    requestRepaint: (sessionId: string) =>
      ipcRenderer.send(IPC.TERMINAL_REPAINT, { sessionId }),
    respondToPermission: (requestId: string, decision: object) =>
      ipcRenderer.invoke(IPC.PERMISSION_RESPOND, { requestId, decision }),
    // Remote access batch 2 (§2): report this window's selection to main, which
    // caches it per window so a phone's first connect opens what the desktop shows.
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
    // The third argument (the desktop's focus, batch 2 §3) only ever comes from the remote
    // shim; a desktop window never receives it.
    sessionDestroyed: (cb: (id: string, exitCode: number, focusSessionId?: string | null) => void) => {
      // exitCode piped in so the chat reducer can classify this as a clean
      // exit vs. 'session-died'. Default to 0 when absent (older bridges).
      const handler = (_e: IpcRendererEvent, id: string, exitCode: number = 0) => cb(id, exitCode);
      ipcRenderer.on(IPC.SESSION_DESTROYED, handler);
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
    // Remote access batch 2 (§7): the host tells a reconnecting phone to clear its
    // terminal before a full redraw. A desktop terminal is never reset this way —
    // shape parity with remote-shim only, never fires here.
    ptyResetForSession: (_sessionId: string, _cb: () => void) => {
      return () => {};
    },
    // The list of permission asks still open in a session, sent at the end of every fill (`session.open`, one-core R5-2): a card
    // that is awaiting and not named was answered while this screen could not see it.
    hookReplayComplete: (cb: (payload: { sessionId: string; pendingRequestIds: string[] }) => void) => {
      const handler = (_e: IpcRendererEvent, payload: any) => cb(payload);
      ipcRenderer.on(IPC.HOOK_REPLAY_COMPLETE, handler);
      return () => { ipcRenderer.removeListener(IPC.HOOK_REPLAY_COMPLETE, handler); };
    },
    // Remote access batch 2 (§6): where a phone's copy of the conversation stands. Only
    // the remote shim ever pushes it — declared, never fires here.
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
    // The small per-session facts (working, asks waiting, attention, history) the computer pushes about EVERY session (one-core R5-3).
    // A phone draws its dots from them; the computer's own windows derive the rest of theirs from the events they receive.
    // The computer's windows read "ready", "holding" and the last message's time from it (card #232).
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
    // Plan 2b — another device took over this session's lease. Payload carries
    // the desktop sessionId + the new holder's device label, PLUS the resume
    // params (claudeSessionId / projectSlug / projectPath) so App.tsx's MovedGate
    // can offer "Resume on this device" directly. Returns the raw handler so
    // callers unsubscribe via off('session:moved', handler) — mirrors
    // sessionRenamed and stays parity with remote-shim.
    sessionMoved: (cb: (payload: { sessionId: string; device?: string; claudeSessionId?: string; projectSlug?: string; projectPath?: string }) => void) => {
      const handler = (_e: IpcRendererEvent, payload: any) => cb(payload);
      ipcRenderer.on(IPC.SESSION_MOVED, handler);
      return handler;
    },
    // Pushed when a session's metadata changes (flags, applied tags, or note).
    // Returns an UNSUBSCRIBE fn (not the raw handler) so callers can clean up via
    // `off()` — matches tagsChanged below; the leak fix for the tags hooks depends
    // on this being consistent across preload + remote-shim.
    sessionMetaChanged: (cb: (sessionId: string, meta: { flag: string; value: boolean }) => void) => {
      const handler = (_e: IpcRendererEvent, sid: string, meta: any) => cb(sid, meta);
      ipcRenderer.on(IPC.SESSION_META_CHANGED, handler);
      return () => ipcRenderer.removeListener(IPC.SESSION_META_CHANGED, handler);
    },
    // Pushed when the tag registry changes (create/update/delete) so open UIs refresh.
    tagsChanged: (cb: (payload: any) => void) => {
      const handler = (_e: any, payload: any) => cb(payload);
      ipcRenderer.on('tags:changed', handler);
      return () => ipcRenderer.removeListener('tags:changed', handler);
    },
    // Specialists 1c — one hire's ledger record changed (status,
    // model, a new note). Fired by nativeHost's 'specialists-event' listener
    // in ipc-handlers.ts, itself fed by DelegationLedger's own mutate()
    // chokepoint — never a direct emit per host method. Unsubscribe fn, same
    // as sessionMetaChanged/tagsChanged above (not the raw handler).
    specialistEvent: (cb: (e: any) => void) => {
      const handler = (_e: IpcRendererEvent, event: any) => cb(event);
      ipcRenderer.on('specialists:event', handler);
      return () => ipcRenderer.removeListener('specialists:event', handler);
    },
    // G-1: one background command's run record changed (status, tail, exit).
    // Fired by nativeHost's 'shell-event' listener in ipc-handlers.ts. Returns
    // the unsubscribe fn, same as specialistEvent.
    shellEvent: (cb: (e: any) => void) => {
      const handler = (_e: IpcRendererEvent, event: any) => cb(event);
      ipcRenderer.on('native:shell-event', handler);
      return () => ipcRenderer.removeListener('native:shell-event', handler);
    },
    // An Antigravity chat's side update (usage, commands, mode, plan, abnormal stop). Unsubscribe fn, same as shellEvent.
    agySideUpdate: (cb: (e: any) => void) => {
      const handler = (_e: IpcRendererEvent, event: any) => cb(event);
      ipcRenderer.on('agy:side-update', handler);
      return () => ipcRenderer.removeListener('agy:side-update', handler);
    },
    // A Claude Code session's permission mode. WHY real now (one-core R5-4a): the computer's main process reads the mode footer off the
    // terminal once and pushes it here (it used to be a no-op on the desktop, where each window scanned its own copy of the bytes);
    // the Android app's own runtime pushes the same event for the same fact. Same callback shape as remote-shim.
    sessionPermissionMode: (cb: (sessionId: string, mode: string) => void) => {
      const handler = (_e: IpcRendererEvent, e: { sessionId: string; mode: string }) => { if (e) cb(e.sessionId, e.mode); };
      ipcRenderer.on(IPC.SESSION_PERMISSION_MODE, handler);
      return handler; // like every on.* that App removes with window.claude.off(channel, handler)
    },
    // The shared lines and live facts of a session (queue, model, dividers, compaction spinner, prompt cards): one-core R5-4a.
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
  // Remote-access state sync — Electron-only surface (not in remote-shim.ts).
  // fireRemoteAttentionChanged: renderer→main fire when attentionState diffs.
  // (The chat-snapshot export that used to live here — a phone's copy of this window's chat state — is gone: a phone fills from the
  // computer's record, one-core R5-2.)
  fireRemoteAttentionChanged: (payload: { sessionId: string; state: string }) =>
    ipcRenderer.send(IPC.REMOTE_ATTENTION_CHANGED, payload),
  skills: shared.skills,
  commands: shared.commands,
  // Phase 3: unified marketplace APIs (packages map, per-entry config)
  marketplace: shared.marketplace,
  // Marketplace redesign Phase 3 — integrations as a first-class content kind.
  // Scaffold only: list/status return real data from integrations.json, but
  // install/uninstall/configure are stubbed pending Google OAuth work.
  integrations: shared.integrations,
  // Returns the raw process.platform code so the renderer can gate UI (e.g.
  // hide Install buttons on macOS-only integrations when running on Windows).
  getPlatform: (): Promise<'darwin' | 'win32' | 'linux' | 'android'> =>
    ipcRenderer.invoke(IPC.PLATFORM_GET),
  // FACTS about the host windowing system, read once at preload time. Pure
  // data — the decision that consumes it lives in renderer/session-drag-model.ts,
  // so the rule ("which drag model") stays testable without a live Electron.
  //
  // Synchronous on purpose: the session strip has to choose a tear-off model in
  // the middle of a pointermove, where awaiting a round-trip would mean the
  // first drag after launch silently used the wrong one. Preload must not name
  // a model itself — the ast-grep rule preload-no-drag-model-decision pins that.
  platformFacts: {
    platform: process.platform as string,
    // Wayland vs X11 decides whether window positions and the cursor's screen
    // position are readable at all — on Wayland every such API returns zero.
    wayland: !!process.env.WAYLAND_DISPLAY || process.env.XDG_SESSION_TYPE === 'wayland',
  },
  // YouCoded account (device-code OAuth) — token stays in main process.
  // start/poll/updateProfile/setHandle/deleteAccount wrap API calls and return
  // ApiResult so the renderer can inspect HTTP status codes across the contextBridge
  // (structuredClone drops Error fields). signedIn is a pure local read; user may
  // lazily heal via /auth/me; signOut best-effort revokes the session server-side
  // before the local clear. None of those three wrap in ApiResult.
  account: shared.account,
  // Social graph (accounts Phase 2) — friends / requests / blocks. Every method
  // returns ApiResult so the renderer can read .status (404 unknown/blocked
  // handle, 429 caps, 400 self-request). Args are positional to match the
  // ipcMain.handle signatures in social-handlers.ts.
  social: {
    ...shared.social,
    // Subscribe to relayed presence events (server frames + synthetic
    // connection-state events). Returns an unsubscribe that removes the listener
    // — same pattern as onChatExportSnapshot above.
    onPresenceEvent: (cb: (ev: Record<string, unknown>) => void) => {
      const handler = (_e: IpcRendererEvent, ev: Record<string, unknown>) => cb(ev);
      ipcRenderer.on(IPC.SOCIAL_PRESENCE_EVENT, handler);
      return () => ipcRenderer.off(IPC.SOCIAL_PRESENCE_EVENT, handler);
    },
  },
  // Marketplace write endpoints — all return ApiResult so the renderer can
  // surface install-gate (403) vs. generic errors.
  marketplaceApi: shared.marketplaceApi,
  dialog: {
    openFile: (): Promise<string[]> =>
      ipcRenderer.invoke(IPC.DIALOG_OPEN_FILE),
    // WHY: Electron removed File.path (v32), so a dropped file's real location can only be read
    // here, in the preload, via webUtils. Synchronous, no IPC. Returns '' if the file has no path.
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
    // Reveal a file in the OS file manager (Finder / Explorer / Files).
    showItemInFolder: (filePath: string): Promise<void> =>
      ipcRenderer.invoke(IPC.SHOW_ITEM_IN_FOLDER, { filePath }),
    // Copy a chat picture to the clipboard, or save it where the person picks (card #143 a). The computer fetches the bytes.
    pictureAction: (action: 'copy' | 'save', src: string): Promise<{ ok: boolean; canceled?: boolean; reason?: string }> =>
      ipcRenderer.invoke(IPC.PICTURE_ACTION, { action, src }),
    // Open a local file with the OS default app (HTML→browser, .docx→Word, …).
    // Returns the empty string on success, or an error message on failure.
    openPath: (filePath: string): Promise<string> =>
      ipcRenderer.invoke(IPC.OPEN_PATH, { filePath }),
  },
  update: {
    ...shared.update,
    download: () => ipcRenderer.invoke(IPC.UPDATE_DOWNLOAD),
    cancel: (jobId: string) => ipcRenderer.invoke(IPC.UPDATE_CANCEL, { jobId }),
    launch: (jobId: string, filePath: string) => ipcRenderer.invoke(IPC.UPDATE_LAUNCH, { jobId, filePath }),
    getCachedDownload: (version: string) => ipcRenderer.invoke(IPC.UPDATE_GET_CACHED_DOWNLOAD, { version }),
    // Restart to update (#183 T3).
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
    // Batch 2 (§6): shape parity with the remote shim. The strip that calls these only
    // shows on a remote client; the desktop has no remote copy to refresh or report.
    rehydrate: () => ipcRenderer.invoke(IPC.REMOTE_REHYDRATE),
    reportFill: (_report: { round?: number; failed?: number }) => {},
  },
  model: shared.model,
  appearance: {
    ...shared.appearance,
    // Multi-window appearance sync: any window calling broadcast forwards its
    // change to every OTHER peer window so ThemeProvider can apply it without
    // reading from disk. onSync receives those forwards.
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
  // Anonymous analytics opt-out — read/write the gate that analytics-service
  // checks on launch. Default state is ON; users flip from About → Privacy.
  analytics: shared.analytics,
  // Claude Code settings.json — used by Preferences panel (/config intercept).
  // Field names follow Claude Code's schema; dot-paths supported (e.g. 'permissions.defaultMode').
  settings: {
    ...shared.settings,
    // Card #11 a: asked once at start-up; answers the backup's path the first time after a repair, then null.
    takeRepairNotice: (): Promise<{ backupPath: string } | null> => ipcRenderer.invoke(IPC.SETTINGS_REPAIR_NOTICE),
  },
  // Fast mode + effort level — local-only state for /fast and /effort UI.
  modes: shared.modes,
  folders: shared.folders,
  // Settings → Development feature (bug report, contribute, known issues)
  dev: shared.dev,
  off: (channel: string, handler: (...args: any[]) => void) =>
    ipcRenderer.removeListener(channel, handler),
  sync: {
    ...shared.sync,
    force: () => ipcRenderer.invoke(IPC.SYNC_FORCE),
    // Guided setup wizard
    setup: {
      ...shared.sync.setup,
      authGdrive: (existingRemote?: string) => ipcRenderer.invoke('sync:setup:auth-gdrive', existingRemote ? { existingRemote } : undefined),
      authGithub: () => ipcRenderer.invoke('sync:setup:auth-github'),
    },
  },
  // Cross-device sync spaces (spec 2026-07-03) — the new folder-based sync
  // engine. Kept as its own namespace so it never entangles with the legacy
  // sync.* backup API above.
  syncSpaces: {
    ...shared.syncSpaces,
    // Returns an unsubscribe function — callers MUST invoke it on unmount to
    // avoid leaking listeners across mounts.
    onEvent: (cb: (e: unknown) => void) => {
      const listener = (_: unknown, e: unknown) => cb(e);
      ipcRenderer.on(IPC.SYNC_SPACES_EVENT, listener);
      return () => ipcRenderer.removeListener(IPC.SYNC_SPACES_EVENT, listener);
    },
  },
  // Connect-GitHub modal (device-flow auth). All the real work happens in the
  // main process (github-auth.ts + github-connect.ts); this namespace just relays
  // requests and the connect-done push event. The access token NEVER crosses this
  // boundary — only the public status/login/error fields do.
  github: {
    ...shared.github,
    // Push subscription — returns an unsubscribe function (callers MUST invoke it
    // on unmount to avoid leaking listeners across modal open/close cycles).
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
    // Hot-swaps the window, taskbar, Dock and tray icons to the active theme's bundle (shared/theme-icons.ts),
    // or null for the app's own. Main confines every theme-asset:// URL to that theme's own folder.
    setIcon: (icons: { app: string; windows?: string; macGlass?: string; tray?: string; trayAlert?: string } | null) =>
      ipcRenderer.invoke(IPC.WINDOW_SET_ICON, { icons }),
    // macOS-only: reposition the traffic lights so they sit inside the floating
    // header chrome. Pass null to restore the OS default. No-ops on Win/Linux.
    setTrafficLightPosition: (pos: { x: number; y: number } | null) =>
      ipcRenderer.invoke(IPC.WINDOW_SET_TRAFFIC_LIGHT_POS, { pos }),
    // Fullscreen state relay — used by renderer to adjust macOS traffic light padding
    onFullscreenChanged: (handler: (isFullscreen: boolean) => void) => {
      const wrapped = (_event: IpcRendererEvent, isFullscreen: boolean) => handler(isFullscreen);
      ipcRenderer.on('window:fullscreen-changed', wrapped);
      return () => ipcRenderer.removeListener('window:fullscreen-changed', wrapped);
    },
    // Returns this renderer's BrowserWindow webContents id — used by the detach
    // subsystem so a window can identify itself when resolving cross-window drops.
    getId: (): Promise<number> => ipcRenderer.invoke(IPC.WINDOW_GET_ID),
    // Welcome back's in-app quit warning (design §4, plan T3). Main pushes
    // this instead of showing an OS dialog when the closing window still owns
    // active sessions; the renderer answers with `{requestId, close, reopen}`.
    // Electron-only — no shim/Android twin (design §3).
    onCloseRequest: (cb: (req: { requestId: string; sessions: number; reason?: 'update' }) => void) => {
      const wrapped = (_e: IpcRendererEvent, req: { requestId: string; sessions: number; reason?: 'update' }) => cb(req);
      ipcRenderer.on(IPC.WINDOW_CLOSE_REQUEST, wrapped);
      return () => ipcRenderer.removeListener(IPC.WINDOW_CLOSE_REQUEST, wrapped);
    },
    answerClose: (answer: { requestId: string; close: boolean; reopen?: boolean }) =>
      ipcRenderer.invoke(IPC.WINDOW_ANSWER_CLOSE, answer),
    // Whole-app quit wins over a pending prompt (design §4 step 5): pushed
    // when shutdownApp() settles a request the renderer was still waiting on,
    // so the dialog does not sit open describing a window that is already
    // closing.
    onCloseRequestCancelled: (cb: (payload: { requestId: string }) => void) => {
      const wrapped = (_e: IpcRendererEvent, payload: { requestId: string }) => cb(payload);
      ipcRenderer.on(IPC.WINDOW_CLOSE_REQUEST_CANCELLED, wrapped);
      return () => ipcRenderer.removeListener(IPC.WINDOW_CLOSE_REQUEST_CANCELLED, wrapped);
    },
  },
  // Multi-window detach: drag a session pill to a new OS window, re-dock, etc.
  // Main owns a WindowRegistry (sessionId → windowId); per-session events route
  // only to the owning window. Design record: the workspace's
  // docs/archive/plans/2026-04-12-drag-session-detach-window.md (youcoded-dev).
  detach: {
    // Subscriptions — main pushes these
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
    // Commands — renderer → main
    openDetached: (payload: { sessionId: string; draft?: { text: string; attachments: string[] } }) =>
      ipcRenderer.send(IPC.WINDOW_OPEN_DETACHED, payload),
    detachStart: (payload: { sessionId: string; screenX: number; screenY: number }) =>
      ipcRenderer.send(IPC.SESSION_DETACH_START, payload),
    // Chrome-style live tear-off. Spawns peer window mid-drag and returns its
    // webContents id so the caller can stream cursor positions to it.
    detachLive: (payload: { sessionId: string; screenX: number; screenY: number }): Promise<{ windowId: number }> =>
      ipcRenderer.invoke(IPC.SESSION_DETACH_LIVE, payload),
    dragWindowMove: (payload: { windowId: number; screenX: number; screenY: number }) =>
      ipcRenderer.send(IPC.SESSION_DRAG_WINDOW_MOVE, payload),
    dragStarted: (payload: { sessionId: string }) =>
      ipcRenderer.send(IPC.SESSION_DRAG_STARTED, payload),
    dragEnded: () => ipcRenderer.send(IPC.SESSION_DRAG_ENDED),
    dragDropped: (payload: { sessionId: string; targetWindowId: number; insertIndex: number }) =>
      ipcRenderer.send(IPC.SESSION_DRAG_DROPPED, payload),
    // Sent by the window that RECEIVED a browser-drag drop (Linux/Wayland —
    // session-drag-model.ts). It names only the session:
    // main resolves the source from the WindowRegistry, so a forged drop can
    // never move a session the sender was not entitled to move.
    dragAdopt: (payload: { sessionId: string }) =>
      ipcRenderer.send(IPC.SESSION_DRAG_ADOPT, payload),
    focusAndSwitch: (payload: { windowId: number; sessionId: string }) =>
      ipcRenderer.send(IPC.WINDOW_FOCUS_AND_SWITCH, payload),
    // Request/response — ask main which window's strip currently contains the cursor
    dropResolve: (): Promise<{ targetWindowId: number | null }> =>
      ipcRenderer.invoke(IPC.SESSION_DROP_RESOLVE),
    // Pull-style: new windows call this from their mount useEffect to avoid
    // racing the WINDOW_DIRECTORY_UPDATED push (which fires before React has
    // subscribed, so it's missed on first load).
    getDirectory: (): Promise<any> =>
      ipcRenderer.invoke(IPC.WINDOW_GET_DIRECTORY),
    // Pull the ownership handoffs main queued while this window was booting.
    // Called once from App's mount effect, right after onOwnershipAcquired is
    // subscribed — a push that lands before that subscription is DROPPED by
    // Electron, not queued, which is why the pull exists.
    claimPending: (): Promise<any[]> =>
      ipcRenderer.invoke(IPC.DETACH_CLAIM_PENDING),
    // Perf cycle 2: request/response. Returns ONE page of history (newest when beforeCursor is null, else the
    // page immediately older than the cursor) so opening a huge conversation
    // renders ~30 turns instead of thousands.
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
      // Publish-lifecycle: derive button state from registry + gh PRs + local content hash
      resolvePublishState: (slug: string): Promise<any> =>
        ipcRenderer.invoke(IPC.THEME_MARKETPLACE_RESOLVE_PUBLISH_STATE, { slug }),
      // Manual "pull from GitHub now" — drops the 15-min cache and returns a fresh list
      refreshRegistry: (): Promise<any[]> =>
        ipcRenderer.invoke(IPC.THEME_MARKETPLACE_REFRESH_REGISTRY),
    },
  },
  firstRun: {
    getState: (): Promise<any> => ipcRenderer.invoke(IPC.FIRST_RUN_STATE),
    retry: (): Promise<void> => ipcRenderer.invoke(IPC.FIRST_RUN_RETRY),
    // Widened from 'oauth' | 'apikey' (backend design 2026-09-05 §5): the
    // approved first-run card has a "Sign in with ChatGPT" button and an
    // OpenRouter one, and main.ts's two FIRST_RUN_START_AUTH handlers branch on
    // the mode. 'none' is in the union only because it IS FirstRunState's; main
    // ignores it.
    startAuth: (mode: FirstRunState['authMode']): Promise<void> =>
      ipcRenderer.invoke(IPC.FIRST_RUN_START_AUTH, { mode }),
    // `service` (first-run local models, F-1/F-2): which native provider the key
    // is for. Without it main keeps the old Claude Code path.
    submitApiKey: (key: string, service?: string): Promise<void> =>
      ipcRenderer.invoke(IPC.FIRST_RUN_SUBMIT_API_KEY, { key, service }),
    // The sign-in wait screen's Cancel (2026-10-03).
    cancelAuth: (): Promise<void> => ipcRenderer.invoke(IPC.FIRST_RUN_CANCEL_AUTH),
    skip: (): Promise<void> => ipcRenderer.invoke(IPC.FIRST_RUN_SKIP),
    // First-run local models (2026-09-14).
    localSetup: (): Promise<any> => ipcRenderer.invoke(IPC.FIRST_RUN_LOCAL_SETUP),
    connectLocalApp: (baseUrl: string, name: string): Promise<{ ok: boolean; message?: string }> =>
      ipcRenderer.invoke(IPC.FIRST_RUN_CONNECT_LOCAL_APP, { baseUrl, name }),
    // WHY no sessionId (2026-09-30 one-core R3-3): main's handler for both local-download channels
    // never read the one this used to send, and the band describes the computer's single setup
    // download, not a chat. Dropped end to end rather than left as an argument that means nothing.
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
    // Fire-and-forget: pointer drag fires ~60 events/sec; invoke() round-trips
    // would starve the renderer. Main clamps target to visible workArea.
    moveMascot: (target: { localDx: number; localDy: number }) => ipcRenderer.send(IPC.BUDDY_MOVE_MASCOT, target),
    onAttentionSummary: (cb: (summary: AttentionSummary) => void) => {
      const listener = (_: unknown, summary: AttentionSummary) => cb(summary);
      ipcRenderer.on(IPC.SESSION_ATTENTION_SUMMARY, listener);
      return () => ipcRenderer.removeListener(IPC.SESSION_ATTENTION_SUMMARY, listener);
    },
    // Capture-icon renderer invokes this. Main hides the three buddy windows,
    // captures the screen the mascot sits on, saves the PNG to temp, then
    // pushes the path to the chat renderer on BUDDY_ATTACH_FILE. Returns
    // the path for renderers that want to await success, but the chat side
    // picks it up via the listener below — don't thread the path through
    // window-to-window IPC by hand.
    captureDesktop: (): Promise<string | null> =>
      ipcRenderer.invoke(IPC.BUDDY_CAPTURE_DESKTOP),
    // Chat renderer subscribes to receive file paths that should be added
    // as attachments (e.g. desktop screenshots). InputBar listens on
    // window 'buddy:attach-file' CustomEvent so we re-emit from here.
    onAttachFile: (cb: (filePath: string) => void) => {
      const listener = (_: unknown, filePath: string) => cb(filePath);
      ipcRenderer.on(IPC.BUDDY_ATTACH_FILE, listener);
      return () => ipcRenderer.removeListener(IPC.BUDDY_ATTACH_FILE, listener);
    },
    // ── Buddy upgrades ──
    dragEnded: () => ipcRenderer.send(IPC.BUDDY_DRAG_ENDED),
    mascotHit: (over: boolean) => ipcRenderer.send(IPC.BUDDY_MASCOT_HIT, { over }),
    openMain: (request?: { resume: string }): Promise<void> => ipcRenderer.invoke(IPC.BUDDY_OPEN_MAIN, request),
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
    // ── The Linux/KDE buddy helper (design §4) ──
    //
    // `needed` is the fact that decides whether ANY of this UI appears: it is
    // true only where the app genuinely cannot move its own windows. It is NOT
    // "is this Linux" — the same binary on the same KDE desktop reports
    // Wayland from every environment variable while its windows are actually
    // X11-backed and move perfectly well (probe Round 7), and a user in that
    // state must keep the buddy they already have.
    //
    // `installed` is asked freshly every time rather than cached in the
    // renderer: the user can switch the script off in KDE's own System
    // Settings mid-session, and a stale "installed" would leave the buddy
    // switched on and unable to move.
    helperStatus: (): Promise<{ needed: boolean; supported: boolean; installed: boolean; reason?: string }> =>
      ipcRenderer.invoke(IPC.BUDDY_HELPER_STATUS),
    installHelper: (): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC.BUDDY_INSTALL_HELPER),
    // The undo half (decide-uninstall#D-1). The consent card can no longer
    // promise the helper leaves when YouCoded is uninstalled — the AppImage
    // build has no uninstall step — so removal is a control the user owns.
    removeHelper: (): Promise<{ ok: boolean; error?: string }> =>
      ipcRenderer.invoke(IPC.BUDDY_REMOVE_HELPER),
  },
  // Renderer pushes per-session attention state to main whenever the chat
  // reducer's ATTENTION_STATE_CHANGED fires. Main aggregates across all windows
  // and broadcasts a global AttentionSummary to buddy subscribers.
  attention: {
    report: (payload: AttentionReport) => ipcRenderer.send(IPC.ATTENTION_REPORT, payload),
    presence: (payload: AttentionPresence) => ipcRenderer.send(IPC.ATTENTION_PRESENCE, payload),
    // Pull-style snapshot of that same aggregate. The push channel
    // (buddy.onAttentionSummary, which every window may subscribe to) only
    // fires on change, so a window that opens while a peer session is already
    // mid-turn would otherwise show it gray until the turn ended. Called once
    // from the subscriber's mount effect. Lives under `attention` rather than
    // `buddy` because the main window's session switcher reads it too.
    getSummary: (): Promise<AttentionSummary> => ipcRenderer.invoke(IPC.ATTENTION_GET_SUMMARY),
  },
  // The Browser (2026-10-13): computer's own window only (capabilities.assistantBrowser); pictures arrive only for a
  // conversation this window asked to watch. Helpers browserInvoke/browserListen sit above exposeInMainWorld.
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
    speak: (req: Record<string, unknown>) => ipcRenderer.invoke(IPC.TTS_SPEAK, req),
    stop: (readId: string) => ipcRenderer.invoke(IPC.TTS_STOP, { readId }),
    ack: (readId: string, seq: number) => ipcRenderer.send(IPC.TTS_ACK, { readId, seq }),
    onEvent: (cb: (e: unknown) => void) => {
      const listener = (_e: unknown, payload: unknown) => cb(payload);
      ipcRenderer.on(IPC.TTS_CHUNK, listener);
      return () => ipcRenderer.removeListener(IPC.TTS_CHUNK, listener);
    },
  },
  // GPU / performance preference — read and write the preferPowerSaving flag.
  // multiGpuDetected: false in the response means the UI section stays hidden.
  performance: {
    ...shared.performance,
    // Drawing without the graphics chip? (main/drawing-status.ts; the Reduce visual effects offer.)
    drawing: (opts?: { claim?: boolean }): Promise<{ withoutGpu: boolean; claimed?: boolean }> =>
      ipcRenderer.invoke(IPC.PERFORMANCE_DRAWING, opts ?? {}),
    onDrawingChanged: (cb: (state: { withoutGpu: boolean }) => void) => {
      const listener = (_: unknown, state: { withoutGpu: boolean }) => cb(state);
      ipcRenderer.on(IPC.PERFORMANCE_DRAWING_CHANGED, listener);
      return () => ipcRenderer.removeListener(IPC.PERFORMANCE_DRAWING_CHANGED, listener);
    },
  },
  // WHY: named 'app:restart' (not 'performance:restart') so any future
  // restart-required setting can reuse this single generic channel.
  app: shared.app,
  // Native first-party harness: enabled by default; YOUCODED_NATIVE=0 is the kill switch.
  native: {
    ...shared.native,
    supported: process.env.YOUCODED_NATIVE !== '0',
    // M1: invoke — matches the handle signature, returns {status,reason}
    send: (sessionId: string, text: string, attachments?: string[], sendId?: string) => ipcRenderer.invoke(IPC.NATIVE_SEND, { sessionId, text, attachments, sendId }),
    // Fire-and-forget: match ipcMain.on handler that destructures { sessionId }.
    interrupt: (sessionId: string) => ipcRenderer.send(IPC.NATIVE_INTERRUPT, { sessionId }),
    // Fire-and-forget like interrupt: the stalled card needs no answer — either
    // the step re-runs (the card clears itself) or nothing was parked (the card
    // is already gone).
    retry: (sessionId: string) => ipcRenderer.send(IPC.NATIVE_RETRY, { sessionId }),
    continueTurn: (sessionId: string) => ipcRenderer.send(IPC.NATIVE_CONTINUE_TURN, { sessionId }),
    // Pushed once per session from nativeHost's 'session-context' listener in
    // ipc-handlers.ts. Returns the unsubscribe fn, same as shellEvent above.
    onSessionContext: (cb: (e: { sessionId: string; context: unknown }) => void) => {
      const handler = (_e: IpcRendererEvent, event: { sessionId: string; context: unknown }) => cb(event);
      ipcRenderer.on(IPC.NATIVE_SESSION_CONTEXT, handler);
      return () => ipcRenderer.removeListener(IPC.NATIVE_SESSION_CONTEXT, handler);
    },
    // Per-session bound-model residency push (unloaded/loading/loaded/sleeping)
    // → ChatView's model-unloaded banner + loading indicator (2026-07-14).
    onModelState: (cb: (s: unknown) => void) => {
      const listener = (_e: unknown, s: unknown) => cb(s);
      ipcRenderer.on(IPC.NATIVE_MODEL_STATE, listener);
      return () => ipcRenderer.removeListener(IPC.NATIVE_MODEL_STATE, listener);
    },
    // Push: a session's permission mode was seeded or changed (any window,
    // any phone). The chip always takes this value — see the App.tsx listener.
    onPermissionMode: (cb: (e: { sessionId: string; mode: string }) => void) => {
      const listener = (_e: unknown, e: { sessionId: string; mode: string }) => cb(e);
      ipcRenderer.on(IPC.NATIVE_PERMISSION_MODE, listener);
      return () => ipcRenderer.removeListener(IPC.NATIVE_PERMISSION_MODE, listener);
    },
  },
  // Provider registry — CRUD + connection test + model catalog for native
  // runtime model providers. All request-response; positional args match the
  // ipcMain.handle signatures in ipc-handlers.ts.
  providers: {
    ...shared.providers,
    // `key`: an optional CANDIDATE key checked instead of the saved one, so the
    // Connect dialog can refuse a bad key before it replaces a working one.
    test: (id: string, key?: string) => ipcRenderer.invoke(IPC.PROVIDER_TEST, { id, key }),
    refreshAgyUsage: () => ipcRenderer.invoke(IPC.PROVIDER_AGY_REFRESH_USAGE),
  },
  // Sign in with ChatGPT (backend design 2026-09-05 §5, §6). The account state
  // machine the Settings card and the first-run wizard read, and its three verbs.
  // `supported` mirrors native.supported above: YOUCODED_CHATGPT=0 is the kill
  // switch, and the renderer gates the card on `=== true` (workbench and
  // remote-shim set it explicitly for that reason — review R1-9).
  //
  // WHY the invokes go through unwrapInvokeError: signIn() THROWS the two
  // sentences the card must show verbatim ("Port 1455 is already in use…", the
  // keychain one). Electron's ipcRenderer.invoke rewraps a handler's throw as
  // "Error invoking remote method 'chatgpt:sign-in': Error: <sentence>", and
  // the card prints e.message as-is — so without this the user would read the
  // transport's prefix in front of the sentence. No other namespace in this
  // file needed it: the provider handlers' throws reach a section that shows
  // them the same prefixed way (ProvidersSection.tsx, a pre-existing wart).
  chatgpt: {
    supported: process.env.YOUCODED_CHATGPT !== '0',
    status: (): Promise<ChatGptAccountStatus> => unwrapInvokeError(ipcRenderer.invoke(IPC.CHATGPT_STATUS)),
    signIn: (): Promise<boolean> => unwrapInvokeError(ipcRenderer.invoke(IPC.CHATGPT_SIGN_IN)),
    cancelSignIn: (): Promise<boolean> => unwrapInvokeError(ipcRenderer.invoke(IPC.CHATGPT_CANCEL_SIGN_IN)),
    signOut: (): Promise<boolean> => unwrapInvokeError(ipcRenderer.invoke(IPC.CHATGPT_SIGN_OUT)),
  },
  // Sign in with OpenRouter (connection-trust §3.5). Same shape and the same
  // unwrapInvokeError reason as `chatgpt` above: signIn() can THROW a sentence
  // the card shows as-is. `supported` follows the native runtime, which owns
  // the OpenRouter provider; the key never crosses to the renderer.
  openrouter: {
    supported: process.env.YOUCODED_NATIVE !== '0',
    status: () => unwrapInvokeError(ipcRenderer.invoke(IPC.OPENROUTER_SIGN_IN_STATUS)),
    signIn: (): Promise<boolean> => unwrapInvokeError(ipcRenderer.invoke(IPC.OPENROUTER_SIGN_IN)),
    cancelSignIn: (): Promise<boolean> => unwrapInvokeError(ipcRenderer.invoke(IPC.OPENROUTER_CANCEL_SIGN_IN)),
  },
  // Antigravity's own Google sign-in (main/agy/account.ts). Its verbs can THROW a sentence for the card, hence unwrapInvokeError.
  // `refresh: true` asks Antigravity again (it may have been signed in or out outside the app).
  antigravity: {
    ...shared.antigravity,
    signIn: (): Promise<boolean> => unwrapInvokeError(ipcRenderer.invoke(IPC.ANTIGRAVITY_SIGN_IN)),
    cancelSignIn: (): Promise<boolean> => unwrapInvokeError(ipcRenderer.invoke(IPC.ANTIGRAVITY_CANCEL_SIGN_IN)),
    signOut: (): Promise<boolean> => unwrapInvokeError(ipcRenderer.invoke(IPC.ANTIGRAVITY_SIGN_OUT)),
  },
  // Claude Code's own sign-in, read live from `claude auth status` (2026-09-09).
  // No sign-out verb on purpose: Claude Code owns its login and the app cannot clear it. Sign-in
  // exists since card #236: signIn/cancelSignIn rerun the first-launch `claude auth login`.
  // `refresh: true` drops main's 60s cache first; the Cloud providers page
  // passes it so opening Settings always shows today's answer.
  claudeCode: {
    ...shared.claudeCode,
    // Card #236: sign in again. signIn() can THROW a sentence written for the screen, so it
    // goes through unwrapInvokeError like the other providers' sign-ins.
    signIn: (): Promise<boolean> => unwrapInvokeError(ipcRenderer.invoke(IPC.CLAUDE_CODE_SIGN_IN)),
    cancelSignIn: (): Promise<boolean> => unwrapInvokeError(ipcRenderer.invoke(IPC.CLAUDE_CODE_CANCEL_SIGN_IN)),
  },
  // Card #236: the app's own connection check (never rejects; offline = both probes failed).
  network: shared.network,
  // WebSearch providers: keyed Tavily/Exa upgrades. list = the
  // fixed backend rows (hasKey flags); set/remove-key manage the encrypted key;
  // test = never-throws connectivity check. Positional args match ipc-handlers.
  search: shared.search,
  // Remembered "Always allow" rules (Settings → Permissions, M5 2a). Keyed by
  // PROJECT SLUG, not cwd — the cwd is not recoverable from the lossy slug, so
  // the renderer sends back the slug it was handed. remove/removeProject resolve
  // false when nothing matched, i.e. the on-screen list had gone stale.
  // Positional args match ipc-handlers, same as search:* above.
  // First bytes of a file the user attached, for the composer's preview cards.
  // Positional args like every other namespace here; main clamps maxBytes to
  // READ_HEAD_MAX_BYTES (shared/read-head.ts) and refuses sensitive paths.
  fs: shared.fs,
  // Games arcade scores. Positional args like every other namespace
  // here. Scores cross as raw NUMBERS — how a game WORDS its score ("31 pipes")
  // comes from game-registry.ts in the renderer, so adding a game never touches
  // this file, main, or the Worker.
  arcade: shared.arcade,
  permissions: shared.permissions,
  // Specialists 1c — roster + tier reads/writes + card actions.
  // Positional args, matching every other request-response namespace above
  // (permissions, search, providers) — the remote-shim equivalent below takes
  // an object payload instead, same split as those.
  specialists: {
    ...shared.specialists,
    list: (opts?: { cwd?: string; ensurePersonalFolder?: boolean }) => ipcRenderer.invoke('specialists:list', opts),
  },
  // Local llama.cpp engine (Plan B). Progress/status pushes return an
  // unsubscribe, matching every other on* subscription in this file.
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
  // Model manager (Plan C) — curated catalog, HF search, downloads, endpoint
  // detectors, engine backend switch. Download progress pushes return an
  // unsubscribe, matching engine.onInstallProgress above.
  models: {
    ...shared.models,
    onDownloadProgress: (cb: (p: unknown) => void) => {
      const listener = (_e: unknown, p: unknown) => cb(p);
      ipcRenderer.on(IPC.MODELS_DOWNLOAD_PROGRESS, listener);
      return () => ipcRenderer.removeListener(IPC.MODELS_DOWNLOAD_PROGRESS, listener);
    },
  },
  // System namespace — platform integrations like hardware back button.
  // Desktop no-op stub: notifyStackState / onBack are only meaningful on
  // Android, where MainActivity uses them to enable/disable
  // OnBackPressedCallback and broadcast back-press events. Exposed here for
  // shape parity with remote-shim.ts (PITFALLS.md → Cross-Platform parity).
  // Voice typing. `sendAudio` and `micAccess` are DESKTOP ONLY on purpose: on a
  // phone the operating system's own recogniser owns the microphone, and the
  // Activity's permission launcher owns the permission question — so the shared
  // renderer tests `typeof bridge.sendAudio === 'function'` instead of assuming.
  // WHY: vocabulary editing has no microphone side effects and stays local.
  voiceVocabulary: {
    get: (): Promise<string[]> => ipcRenderer.invoke(IPC.VOICE_VOCABULARY_GET),
    save: (phrases: string[]): Promise<void> => ipcRenderer.invoke(IPC.VOICE_VOCABULARY_SAVE, { phrases }),
  },
  voice: {
    status: (): Promise<unknown> => ipcRenderer.invoke(IPC.VOICE_STATUS),
    download: (): Promise<void> => ipcRenderer.invoke(IPC.VOICE_DOWNLOAD),
    start: (): Promise<void> => ipcRenderer.invoke(IPC.VOICE_START),
    stop: (): Promise<void> => ipcRenderer.invoke(IPC.VOICE_STOP),
    cancel: (): Promise<void> => ipcRenderer.invoke(IPC.VOICE_CANCEL),
    micAccess: (): Promise<unknown> => ipcRenderer.invoke(IPC.VOICE_MIC_ACCESS),
    // One 100 ms slice of microphone audio plus the loudness the audio worklet
    // already measured for it. The loudness travels with the audio because the
    // main process owns the two-second silence stop and must not re-measure
    // what the worklet already knows.
    sendAudio: (chunk: ArrayBuffer, rms: number) => ipcRenderer.send(IPC.VOICE_AUDIO, { chunk, rms }),
    onEvent: (cb: (e: unknown) => void) => {
      const listener = (_e: unknown, payload: unknown) => cb(payload);
      ipcRenderer.on(IPC.VOICE_EVENT, listener);
      return () => ipcRenderer.removeListener(IPC.VOICE_EVENT, listener);
    },
  },
  system: {
    notifyStackState: (_empty: boolean) => {
      // No-op on desktop. Electron has no hardware back button.
    },
    onBack: (_cb: () => void) => {
      // No-op on desktop. Returns an empty unsubscribe function so callers
      // can call it unconditionally without platform branching.
      return () => {};
    },
  },
  artifacts: {
    ...shared.artifacts,
    listProjectsIndex: (opts?: { withCounts?: boolean }) =>
      ipcRenderer.invoke('artifacts:list-projects-index', opts),
    // Read a file as base64 — binary viewers (xlsx/docx/pdf/image) decode this
    // to bytes (renderer can't fetch a file:// URL from the http/app origin).
    // `{ raw: true }`: the bytes themselves (a Uint8Array), not base64 — no encode in main, no decode loop here.
    readBinary: (absolutePath: string, opts?: { raw?: boolean }) =>
      ipcRenderer.invoke('artifacts:read-binary', opts?.raw === true ? { absolutePath, raw: true } : { absolutePath }),
    // Save a copy to THIS device — a remote-access channel (batch 3). The
    // desktop answers { ok:false, code:'not-remote' }: a file on this computer
    // is opened or revealed, never downloaded to itself. Declared so the shared
    // renderer has one shape on both transports.
    download: (absolutePath: string, opts?: { projectRoot?: string; artifactId?: string }) =>
      ipcRenderer.invoke('artifacts:download', { absolutePath, ...opts }),
    onChanged: (cb: (event: any) => void) => {
      const handler = (_e: any, payload: any) => cb(payload);
      ipcRenderer.on('artifacts:changed', handler);
      return () => ipcRenderer.removeListener('artifacts:changed', handler);
    },
  },
  // YouCoded Pages: library, pins, document + data, change push. Shape: shared/pages-types.ts PagesBridge.
  pages: {
    list: () => ipcRenderer.invoke(IPC.PAGES_LIST),
    get: (id: string) => ipcRenderer.invoke(IPC.PAGES_GET, { id }),
    setPinned: (id: string, pinned: boolean) => ipcRenderer.invoke(IPC.PAGES_SET_PINNED, { id, pinned }),
    setData: (id: string, data: unknown, edit?: unknown) => ipcRenderer.invoke(IPC.PAGES_SET_DATA, { id, data, edit }),
    onChanged: (cb: (pages: any[]) => void) => {
      const handler = (_e: any, pages: any[]) => cb(pages);
      ipcRenderer.on(IPC.PAGES_CHANGED, handler);
      return () => ipcRenderer.removeListener(IPC.PAGES_CHANGED, handler);
    },
    // Phase 2. `keys` carries a pasted key per key-connection id, or 'saved' to
    // reuse the one already kept; main is the side that decides, so a pasted
    // key from a phone is refused there rather than here.
    approve: (id: string, keys: Record<string, string>, addresses?: Record<string, string>) => ipcRenderer.invoke(IPC.PAGES_APPROVE, { id, keys, addresses }),
    removeConnection: (id: string, connectionId: string) => ipcRenderer.invoke(IPC.PAGES_REMOVE_CONNECTION, { id, connectionId }),
    refresh: (id: string) => ipcRenderer.invoke(IPC.PAGES_REFRESH, { id }),
    savedKeys: () => ipcRenderer.invoke(IPC.PAGES_SAVED_KEYS),
    // Both parts: a key is identified by service AND address.
    deleteSavedKey: (service: string, address: string) => ipcRenderer.invoke(IPC.PAGES_DELETE_SAVED_KEY, { service, address }),
    fetch: (id: string, req: unknown) => ipcRenderer.invoke(IPC.PAGES_FETCH, { id, request: req }), plaid: (id: string, req: unknown) => ipcRenderer.invoke(IPC.PAGES_PLAID, { id, request: req }),
    // Programs a page runs from its own folder (spec 2026-10-16). Main checks the page's approved `program` line AND the file's hash.
    runProgram: (id: string, file: string, input: string) => ipcRenderer.invoke(IPC.PAGES_RUN_PROGRAM, { id, file, input }),
    stopPrograms: (id: string) => ipcRenderer.invoke(IPC.PAGES_STOP_PROGRAMS, { id }),
    // Live sockets + camera video a page holds through main: ONE object each, main knows the calling window itself.
    socketOpen: (req: unknown) => ipcRenderer.invoke(IPC.PAGES_SOCKET_OPEN, req), socketSend: (req: unknown) => ipcRenderer.invoke(IPC.PAGES_SOCKET_SEND, req),
    socketClose: (req: unknown) => ipcRenderer.invoke(IPC.PAGES_SOCKET_CLOSE, req), socketPing: (req: unknown) => ipcRenderer.invoke(IPC.PAGES_SOCKET_PING, req),
    videoStart: (req: unknown) => ipcRenderer.invoke(IPC.PAGES_VIDEO_START, req), videoStop: (req: unknown) => ipcRenderer.invoke(IPC.PAGES_VIDEO_STOP, req), videoPing: (req: unknown) => ipcRenderer.invoke(IPC.PAGES_VIDEO_PING, req),
    onSocketEvent: (cb: (e: unknown) => void) => { const h = (_e: unknown, ev: unknown) => cb(ev); ipcRenderer.on(IPC.PAGES_SOCKET_EVENT, h); return () => ipcRenderer.removeListener(IPC.PAGES_SOCKET_EVENT, h); },
  },
  // Document comments (T3, design docs/active/specs/2026-09-26-doc-comments-
  // build-design.md §1.6). Every call sends ONE object argument (never positional args) so main's
  // handler can destructure `{path, ...}` uniformly — reply/resolve/reopen/
  // move all carry `path`, containment-checked identically to add's own
  // (review 3, F1): the sidecar holding a comment id can only be found by
  // knowing the file.
  docComments: {
    ...shared.docComments,
    // `projectRoot` (F3, T5 review): identifies WHICH project's copy of a
    // possibly-shared relative path changed — see doc-comments-store.ts's
    // (renderer) `keyFor`.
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
  // Office (§3a): editor requests reach main only via invoke (main re-checks). Shape: shared/office-types.ts; handlers: main/office/office-ipc.ts, main/unsaved-quit.ts.
  office: {
    ...shared.office,
    // After a restore, the editor holding the token reopens its file (EditorFrame).
    onChanged: (cb: (p: { path: string; token: string }) => void) => officePush(IPC.OFFICE_CHANGED, cb),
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
  // Project View IPC — sibling to artifacts. Backs the project overlay's
  // conversations / repo / context tabs.
  project: shared.project,
  // Session references: turn the short ids a chatsearch result printed back
  // into conversations, and read one page of one for the preview pane.
  chatsearch: shared.chatsearch,
  // WHY `satisfies`: compile-time only (erased from the built preload, so the sandbox sees no
  // import); keeps `session`, `on` and favorites in step with remote-shim.ts (shared/backend-contract.ts).
} satisfies PreloadBridge);
