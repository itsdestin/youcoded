// The ONE owner of the assistant's Browser. Runs in the worker process (browser-host.ts); Electron-free,
// so tests drive a real browser.
// - One browser context (a persistent profile, or the person's Chrome) for every conversation; each OWNS
//   its tabs, tools see only those, popups join their opener.
// - Starts lazily; a conversation's tabs close after 30 idle minutes, the browser 5 minutes after its
//   last tab.
// - Show/hide is app-wide: restart() reopens every tab by address and notes that element refs went stale.
// - Asks (site, final step, sign-in hand-off…) are prompts owned here, one per conversation.
import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as path from 'path';
import { pasteDir } from '../upload-store';
import type { Browser, BrowserContext, CDPSession, Frame, Page, chromium as ChromiumType } from 'playwright-core';
import { pickerAt, type PagePicker } from './browser-select';
import type { FoundBrowser } from '../../shared/browser-types';
import { normalUserAgent, readBrowserVersion } from './browser-version';

const SESSION_IDLE_MS = 30 * 60_000;
/** How long a website's "are you sure?" waits for the person before it is answered Cancel. */
const DIALOG_MS = 60_000;
/** A question this soon after the last one was answered is the page asking by itself. */
const ASKED_AGAIN_MS = 10_000;
const CRASHED_LINE = 'The browser stopped unexpectedly.';
const BROWSER_IDLE_MS = 5 * 60_000;
/** A second crash within this long is not reopened again: a page that kills the browser would loop. */
const CRASH_AGAIN_MS = 5 * 60_000;
/** Bounded wait for in-flight calls before a restart proceeds anyway. */
const RESTART_DRAIN_MS = 10_000;
/** A hidden browser renders a common laptop-sized page so sites serve desktop
 *  layouts — until a Browser panel reports its size (setViewSize). */
const BACKGROUND_VIEWPORT = { width: 1280, height: 800 } as const;
/** The hidden browser's pixel density when the app names none. Only the live picture gets denser. */
const HIDDEN_PIXEL_RATIO = 2;
/** Bounds for a panel-fitted page (CSS px); wide enough for an expanded panel on a big screen. */
const VIEW_MIN = 320;
/** Default page width for a panel: at the panel's own width sites send phone layouts, so a desktop-wide
 *  page is shrunk to fit. */
const AUTO_PAGE_WIDTH = 1024;
/** The furthest a page can be zoomed out; below this nothing is readable. */
const ZOOM_MIN = 0.25;
const VIEW_MAX_W = 2560;
const VIEW_MAX_H = 2000;
/** The live picture's largest size in screen pixels. It bounds the cost of a
 *  full-screen panel on a dense screen; anything bigger is scaled down to fit. */
const PICTURE_MAX = 2560;
/** Files kept per conversation's download folder. */
const MAX_DOWNLOADS = 20;
/** Frame gap while the person only watches. */
const MIN_FRAME_GAP_MS = 100;
/** Every quarter second: five seconds for a slow page to take over its tab. */
const PICTURE_TRIES = 20;
const PICTURE_RETRY_MS = 250;
/** personPagePicture's names, in the folder it shares with pasted pictures. */
const PAGE_PICTURE = /^page-.*-\d{13}\.jpg$/;
/** For this long after the person's input, frames go as fast as the screen acks (a 100 ms gap made the
 *  picture trail their hands). */
const PERSON_FAST_MS = 3000;

import type { BrowserCapture, BrowserDownload, BrowserFrame, BrowserInputEvent, BrowserPrompt, BrowserRunState, BrowserSessionState, PromptAnswer } from '../../shared/browser-types';
export type { BrowserPrompt, BrowserSessionState, PromptAnswer, BrowserRunState } from '../../shared/browser-types';
export type FrameEvent = BrowserFrame;

interface LaunchConfig {
  showWindow: boolean;
  myChrome: boolean;
  browser: FoundBrowser | null;
}

export interface BrowserServiceOptions {
  /** userData/assistant-browser — profile, shots, downloads live under it. */
  rootDir: string;
  /** The computer's Downloads folder, for files the PERSON downloads in the panel. */
  downloadsDir?: string;
  chromium: typeof ChromiumType;
  /** Read at every (re)start. */
  getLaunchConfig: () => Promise<LaunchConfig>;
  /** The person's own Chrome endpoint (browser-my-chrome.ts). */
  findMyChrome?: () => Promise<{ wsEndpoint: string } | { error: string }>;
  log?: (level: 'INFO' | 'WARN' | 'ERROR', msg: string, data?: Record<string, unknown>) => void;
  platform?: NodeJS.Platform;
  /** Decides whether a page or embedded page may load an address (home network /
   *  metadata, browser-tool-runners.ts navigationVerdict). `sessionId` is null for
   *  a tab no conversation owns yet. */
  requestGuard?: (sessionId: string | null, url: string) => Promise<'allow' | 'block' | 'block-home'>;
  /** My Chrome only: guard one of the assistant's tabs (CDP, per tab — a
   *  browser-wide route there would also touch the person's own tabs). Awaited
   *  before the tab loads anything. */
  guardPage?: (sessionId: string, page: Page) => Promise<void>;
  /** The person closed the shown window: record "hidden" as their choice
   *  (closing the window means hide it, never stop the browser). */
  onWindowClosedByPerson?: () => Promise<void>;
  /** Test seams. */
  sessionIdleMs?: number;
  dialogMs?: number;
  browserIdleMs?: number;
  forceHeadless?: boolean;
  /** The screens' pixel density (1–2): the hidden browser draws at it. */
  pixelRatio?: number;
}

/** A refusal the tools turn into a plain error result (not a crash). */
export class BrowserUnavailableError extends Error {
  constructor(message: string, readonly code: 'no-browser' | 'start-failed' | 'my-chrome' | 'other' = 'other') { super(message); }
}

/** Which answers each kind of card offers (BrowserAskCard.tsx). */
const ANSWERS_BY_KIND: Record<BrowserPrompt['kind'], readonly PromptAnswer[]> = {
  site: ['allow_chat', 'allow_always', 'no'],
  form: ['once', 'allow_always', 'no'], // WHY: "Always allow" here means forms on this site only, never the click/type list
  final: ['once', 'no'],
  local: ['allow_chat', 'no'],
  handoff: ['done', 'cant'],
  'no-browser': ['download', 'no'],
};

export interface BrowserCallLifecycleOptions {
  signal?: AbortSignal;
  /** Absolute timestamp in milliseconds, not a duration. */
  deadline?: number;
}

/** Browser-local delivery failure; cancellation cannot undo dispatched events. */
export class BrowserCallLifecycleError extends Error {
  constructor(readonly reason: 'cancelled' | 'deadline', readonly inFlight: boolean) {
    super(`Browser call ${reason === 'cancelled' ? 'cancelled' : 'deadline reached'}; ${inFlight
      ? 'the browser may already have acted. Check the current page before deciding what to do next; do not blindly repeat the action.'
      : 'not started.'}`);
    this.name = 'BrowserCallLifecycleError';
  }
}

interface SessionEntry {
  pages: Page[];
  active: Page | null;
  used: boolean;
  busy: number;
  /** Who drove this conversation's browser last: decides whose a download is. */
  lastBy: 'person' | 'assistant';
  download: BrowserDownload | null;
  /** A website's question left for the person: in the panel, or in the box a shown window draws itself. */
  dialog: PageQuestion | null;
  /** A drop-down the person pressed, waiting for their choice from the panel. */
  picker: PagePicker | null;
  /** The press opened the drop-down list, so its release is not the page's. */
  swallowUp: boolean;
  /** Why this tab shows a blocked page, when the person went there. */
  blocked: { page: Page; line: string } | null;
  /** Its pages were lost to a crash that was not reopened: kept until Try again, whoever starts the browser. */
  stranded: boolean;
  prompt: BrowserPrompt | null;
  promptResolve: ((answer: PromptAnswer | 'cancelled' | 'timeout') => void) | null;
  /** What the person wrote with their last No, until the waiting step takes it. */
  noNote?: string;
  completedHandoff?: { message: string; answer: 'done' | 'cant' };
  /** Short notes for the NEXT tool result: downloads, dialogs, new tabs, restarts. */
  notes: string[];
  /** Addresses to report/reopen after the browser closed under the conversation. */
  lastUrls: string[];
  queue: Promise<unknown>;
  idleTimer: NodeJS.Timeout | null;
  /** The Browser panel's picture area (CSS px), when a panel has reported one. */
  viewSize: { width: number; height: number; phone?: boolean } | null;
  /** The person's last press on a phone that landed in a box to type in. */
  typing: number | null;
  /** The page zoom someone picked (0.25–1), or null for the default (zoomOf). */
  zoom: number | null;
  /** The person's clicks and keys, run in order. */
  inputChain: Promise<unknown>;
  /** The scroll waiting its turn in `inputChain`; later scroll steps merge into it. */
  wheelPending: { type: 'wheel'; x: number; y: number; dx: number; dy: number } | null;
  /** The drag step waiting its turn; a later step only moves it to the newer point. */
  movePending: { x: number; y: number } | null;
  /** Tabs that closed without the app, newest last: a closing window closes them one by one BEFORE the
   *  browser reports it closed. */
  justClosed: Array<{ url: string; at: number }>;
}

let promptSeq = 0;
let downloadSeq = Date.now(); // not 0: the panel remembers dismissed ids across a restart of this process
let dialogSeq = 0;
let pickerSeq = Date.now(); // as downloadSeq
let typingSeq = 0;
interface PageQuestion {
  id: number; message: string; kind: 'alert' | 'confirm' | 'prompt' | 'beforeunload'; value?: string;
  inPanel: boolean; page: Page; repeated: boolean; settle(ok: boolean, text?: string): void;
}

/** The text Chromium prints when it cannot build its sandbox on this computer. */
const SANDBOX_START_FAILURE = /no usable sandbox|sandbox is not supported|failed to move to new namespace|namespace.*(not permitted|operation not permitted)|setuid sandbox|zygote.*sandbox|running as root without --no-sandbox/i;

/** Starts with the sandbox. Only on Linux, and only for a sandbox error, retries without it and logs;
 *  every other failure is passed on. */
export async function launchSandboxed<T>(
  launch: (chromiumSandbox: boolean) => Promise<T>,
  platform: NodeJS.Platform,
  warn: (message: string, details?: Record<string, unknown>) => void,
  beforeRetry?: () => Promise<void>,
): Promise<T> {
  try {
    return await launch(true);
  } catch (err) {
    const text = err instanceof Error ? err.message : String(err);
    if (platform !== 'linux' || !SANDBOX_START_FAILURE.test(text)) throw err;
    warn('Browser sandbox unavailable on this computer (user namespaces are off or restricted); starting WITHOUT the browser sandbox', { error: text.split('\n')[0].slice(0, 200) });
    if (beforeRetry) await beforeRetry().catch(() => undefined);
    return await launch(false);
  }
}

export class BrowserService extends EventEmitter {
  private readonly opts: BrowserServiceOptions;
  private context: BrowserContext | null = null;
  /** Only for My Chrome: the connected (not launched) browser. */
  private connected: Browser | null = null;
  private starting: Promise<BrowserContext> | null = null;
  private run: BrowserRunState = 'stopped';
  private lastError: string | null = null;
  private noBrowser = false;
  private windowShown = false;
  private myChrome = false;
  private browserLabel: string | null = null;
  /** Linux only: the browser had to start without its sandbox (shown to the person, not only logged). */
  private sandboxOff = false;
  private readonly sessions = new Map<string, SessionEntry>();
  private readonly owner = new WeakMap<Page, string>();
  private browserIdleTimer: NodeJS.Timeout | null = null;
  private closingOnPurpose = false;
  private crashReopenedAt = -Infinity;
  /** Downloads still arriving, by the panel's download id. */
  private saving = new Map<number, import('playwright-core').Download>();
  private cancelled = new Set<number>();
  private readonly cachedVersions = new Map<string, string | null>();
  private readonly watchers = new Map<string, LiveView>();
  private readonly blankToClose = new Set<Page>();
  /** Back-to-back questions from one tab. */
  private readonly asked = new WeakMap<Page, { times: number; answeredAt: number }>();
  /** The newest typed address per tab: only its failure ends the spinner. */
  private readonly opening = new WeakMap<Page, object>();
  /** The size each page was last asked to take. */
  private readonly wanted = new WeakMap<Page, object>();
  /** Tabs the app itself is closing (a tool, a chat ending) — not lost ones. */
  private readonly closingPages = new WeakSet<Page>();
  private shotSeq = 0;
  /** Who last clicked, typed or ran a tool — the likely owner of a tab that
   *  is opening right now (see installRequestGuard). */
  private lastActor: { sessionId: string; at: number } | null = null;
  downloadPercent: number | null = null;
  installError: string | null = null;
  /** While a hand-off asked for a window, the browser runs shown regardless of settings. */
  private windowOverride: boolean | null = null;

  constructor(opts: BrowserServiceOptions) {
    super();
    this.opts = opts;
  }

  // ── state ────────────────────────────────────────────────────────────────

  private entry(sessionId: string): SessionEntry {
    let e = this.sessions.get(sessionId);
    if (!e) {
      e = { pages: [], active: null, used: false, busy: 0, lastBy: 'assistant', download: null, dialog: null, picker: null, typing: null, swallowUp: false, blocked: null, stranded: false, prompt: null, promptResolve: null, notes: [], lastUrls: [], queue: Promise.resolve(), idleTimer: null, viewSize: null, zoom: null, inputChain: Promise.resolve(), wheelPending: null, movePending: null, justClosed: [] };
      this.sessions.set(sessionId, e);
    }
    return e;
  }

  state(sessionId: string): BrowserSessionState {
    const e = this.sessions.get(sessionId);
    // After a crash that was not reopened, the lost tabs stay named so Try again can bring them back.
    const stranded = !!e?.stranded && !e.pages.length;
    const lost = e && (stranded || this.run === 'error') && !e.pages.length
      ? e.lastUrls.map((url, index) => ({ index, title: hostOf(url), url, active: false, loading: false, canGoBack: false, canGoForward: false }))
      : [];
    const tabs = e && e.pages.length ? e.pages.map((p, index) => {
      const n = navInfo.get(p);
      return { index, title: tabTitle(p), url: p.url(), active: p === e.active, crashed: n?.crashed, loading: n?.loading ?? false, canGoBack: n?.back ?? false, canGoForward: n?.forward ?? false };
    }) : lost;
    return {
      sessionId,
      run: stranded ? 'error' : this.run,
      windowShown: this.windowShown,
      myChrome: this.myChrome,
      browserLabel: this.browserLabel,
      sandboxOff: this.sandboxOff,
      tabs,
      prompt: e?.prompt ?? null,
      error: stranded ? CRASHED_LINE : this.run === 'error' ? this.lastError : null,
      blocked: e?.blocked && e.blocked.page === e.active ? e.blocked.line : null,
      used: e?.used ?? false,
      busy: (e?.busy ?? 0) > 0,
      downloadPercent: this.downloadPercent,
      installError: this.installError,
      errorCode: !stranded && this.run === 'error' && this.noBrowser ? 'no-browser' : null,
      download: e?.download ?? null,
      dialog: e?.dialog?.inPanel ? { id: e.dialog.id, message: e.dialog.message, kind: e.dialog.kind, value: e.dialog.value, repeated: e.dialog.repeated } : null,
      typing: e?.typing ?? null,
      picker: e?.picker ? { id: e.picker.id, x: e.picker.x, y: e.picker.y, options: e.picker.options } : null,
      zoom: this.canZoom() ? { percent: Math.round((e ? this.zoomOf(e) : 1) * 100), auto: (e?.zoom ?? null) === null } : null,
    };
  }

  emitState(sessionId: string): void { this.emit('state', this.state(sessionId)); }

  emitAll(): void { for (const id of this.sessions.keys()) this.emitState(id); }

  isRunning(): boolean { return this.context !== null; }

  private log(level: 'INFO' | 'WARN' | 'ERROR', msg: string, data?: Record<string, unknown>): void {
    this.opts.log?.(level, msg, data);
  }

  private openTabCount(): number {
    let n = 0;
    for (const e of this.sessions.values()) n += e.pages.length;
    return n;
  }

  /** Conversations other than `except` with tabs open (the restart confirm names the count). */
  otherSessionsWithTabs(except: string | null): number {
    let n = 0;
    for (const [id, e] of this.sessions) if (id !== except && e.pages.length) n++;
    return n;
  }

  // ── per-conversation serialization + idle ─────────────────────────────────

  /** Run `fn` after every earlier call of this conversation settles, so two tool
   *  calls never drive the same tab at once. Marks the conversation busy and
   *  re-arms its idle close. */
  withSession<T>(sessionId: string, fn: () => Promise<T>, opts: BrowserCallLifecycleOptions = {}): Promise<T> {
    const expired = () => opts.deadline !== undefined && Date.now() >= opts.deadline;
    if (opts.signal?.aborted) return Promise.reject(new BrowserCallLifecycleError('cancelled', false));
    if (expired()) return Promise.reject(new BrowserCallLifecycleError('deadline', false));
    const e = this.entry(sessionId);
    const prev = e.queue;
    return new Promise<T>((resolve, reject) => {
      let delivered = false;
      let admitted = false;
      let timer: NodeJS.Timeout | undefined;
      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
      };
      const interrupt = (reason: 'cancelled' | 'deadline') => {
        if (delivered) return;
        delivered = true;
        cleanup();
        reject(new BrowserCallLifecycleError(reason, admitted));
      };
      const onAbort = () => interrupt('cancelled');
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      if (opts.deadline !== undefined) {
        timer = setTimeout(() => interrupt('deadline'), Math.max(0, opts.deadline - Date.now()));
        timer.unref?.();
      }
      // The queue waits for fn's real settlement: a raced delivery promise is not a lock.
      e.queue = prev.catch(() => undefined).then(async () => {
        if (delivered) return;
        if (opts.signal?.aborted) { interrupt('cancelled'); return; }
        if (expired()) { interrupt('deadline'); return; }
        admitted = true;
        e.busy++;
        e.lastBy = 'assistant';
        e.dialog?.settle(false); // a question still open would freeze the assistant's step
        e.picker = null; // the assistant may change the page under it
        e.used = true;
        this.lastActor = { sessionId, at: Date.now() };
        this.clearSessionIdle(e);
        try {
          if (e.busy === 1) this.emitState(sessionId);
          const value = await fn();
          if (!delivered) { delivered = true; cleanup(); resolve(value); }
        } catch (error) {
          // Always observe late failures, even after the caller has left.
          if (!delivered) { delivered = true; cleanup(); reject(error); }
        } finally {
          e.busy--;
          this.armSessionIdle(sessionId, e);
          this.emitState(sessionId);
        }
      });
    });
  }

  private armSessionIdle(sessionId: string, e: SessionEntry): void {
    this.clearSessionIdle(e);
    if (!e.pages.length) return;
    e.idleTimer = setTimeout(() => {
      e.idleTimer = null;
      // Tabs the person can see (the panel, or a shown window) are not idle.
      if (e.busy || e.prompt || this.watchers.has(sessionId) || this.windowShown) return this.armSessionIdle(sessionId, e);
      e.notes.push('This conversation\'s browser tabs were closed after 30 minutes without use.');
      void this.closeSession(sessionId, false, true);
    }, this.opts.sessionIdleMs ?? SESSION_IDLE_MS);
    e.idleTimer.unref?.();
  }

  private clearSessionIdle(e: SessionEntry): void {
    if (e.idleTimer) { clearTimeout(e.idleTimer); e.idleTimer = null; }
  }

  private armBrowserIdle(): void {
    this.clearBrowserIdle();
    if (!this.context || this.openTabCount() > 0) return;
    this.browserIdleTimer = setTimeout(() => {
      this.browserIdleTimer = null;
      // A download still arriving would be lost with the browser: look again later.
      if (this.saving.size) return this.armBrowserIdle();
      if (this.openTabCount() === 0 && !this.anyBusy()) void this.stop();
    }, this.opts.browserIdleMs ?? BROWSER_IDLE_MS);
    this.browserIdleTimer.unref?.();
  }

  private clearBrowserIdle(): void {
    if (this.browserIdleTimer) { clearTimeout(this.browserIdleTimer); this.browserIdleTimer = null; }
  }

  private anyBusy(): boolean {
    for (const e of this.sessions.values()) if (e.busy) return true;
    return false;
  }

  // ── lifecycle ────────────────────────────────────────────────────────────

  /** The live context, starting the browser if needed. */
  async ensureContext(): Promise<BrowserContext> {
    if (this.context) return this.context;
    if (this.startsBlocked) throw new BrowserUnavailableError('The browser is signing out of every site right now. Try again in a moment.');
    if (!this.starting) this.starting = this.start().finally(() => { this.starting = null; });
    return this.starting;
  }

  private async start(): Promise<BrowserContext> {
    this.run = 'starting';
    this.lastError = null;
    this.emitAll();
    try {
      const cfg = await this.opts.getLaunchConfig();
      const ctx = cfg.myChrome ? await this.startMyChrome() : await this.launchOwn(this.windowOverride ?? cfg.showWindow, cfg.browser);
      // Own browser: guard every document load at the context from the first request. Not in My Chrome,
      // whose context is the person's.
      if (!cfg.myChrome && this.opts.requestGuard) await this.installRequestGuard(ctx, this.opts.requestGuard);
      this.context = ctx;
      this.run = 'running';
      this.closingOnPurpose = false;
      ctx.on('page', (p) => this.adoptPopup(p));
      if (this.connected) this.connected.on('disconnected', () => this.onContextClosed(ctx));
      else ctx.on('close', () => this.onContextClosed(ctx));
      this.armBrowserIdle();
      this.emitAll();
      return ctx;
    } catch (err) {
      // Do not leave a half-made My Chrome connection.
      const half = this.connected;
      this.connected = null;
      if (half) await half.close().catch(() => undefined);
      this.run = 'error';
      const known = err instanceof BrowserUnavailableError;
      this.noBrowser = known && err.code === 'no-browser';
      this.lastError = known ? err.message : startFailureMessage(err);
      this.log('ERROR', 'Browser failed to start', { error: firstLine(err) });
      this.emitAll();
      throw known ? err : new BrowserUnavailableError(this.lastError, 'start-failed');
    }
  }

  private async launchOwn(showWindow: boolean, browser: FoundBrowser | null): Promise<BrowserContext> {
    if (!browser) throw new BrowserUnavailableError('No browser was found on this computer for the assistant to use.', 'no-browser');
    const headless = this.opts.forceHeadless ? true : !showWindow;
    const profileDir = path.join(this.opts.rootDir, 'profile');
    await fs.promises.mkdir(profileDir, { recursive: true });
    await clearStaleProfileLock(profileDir, this.opts.platform ?? process.platform, (m, d) => this.log('INFO', m, d));
    let userAgent: string | undefined;
    if (headless) {
      if (!this.cachedVersions.has(browser.executablePath)) {
        this.cachedVersions.set(browser.executablePath, await readBrowserVersion(browser.executablePath, this.opts.platform));
      }
      const v = this.cachedVersions.get(browser.executablePath);
      if (v) userAgent = normalUserAgent(v, this.opts.platform);
    }
    const ratio = this.opts.pixelRatio ?? HIDDEN_PIXEL_RATIO;
    // Playwright adds --no-sandbox unless told not to, and this browser visits arbitrary sites. Some Linux
    // computers cannot sandbox (launchSandboxed retries without).
    const launch = (chromiumSandbox: boolean) => this.opts.chromium.launchPersistentContext(profileDir, {
      chromiumSandbox,
      executablePath: browser.executablePath,
      headless,
      // A shown window follows its own size; a hidden one renders a laptop-sized page.
      viewport: headless ? BACKGROUND_VIEWPORT : null,
      ...(headless ? { deviceScaleFactor: ratio } : {}),
      userAgent,
      acceptDownloads: true,
      timeout: 60_000,
      // --enable-automation sets navigator.webdriver, and many sites then refuse ordinary visits.
      ignoreDefaultArgs: ['--enable-automation'],
      args: [
        '--disable-blink-features=AutomationControlled', '--no-first-run', '--no-default-browser-check', '--hide-crash-restore-bubble',
        // A hidden browser's picture stays 1x whatever deviceScaleFactor says; this flag makes it follow.
        ...(headless ? [`--force-device-scale-factor=${ratio}`] : []),
      ],
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
    });
    this.sandboxOff = false;
    // Remembered too, so the panel says the sandbox is off.
    const ctx = await launchSandboxed(launch, this.opts.platform ?? process.platform, (m, d) => { this.sandboxOff = true; this.log('WARN', m, d); }, async () => {
      // A failed first start can leave the profile marked in-use; clear it exactly as before a normal start.
      await clearStaleProfileLock(profileDir, this.opts.platform ?? process.platform, (m, d) => this.log('INFO', m, d));
    });
    this.windowShown = !headless;
    this.myChrome = false;
    this.browserLabel = browser.label;
    // The persistent context opens an unowned tab (and may restore old ones): close them once a real tab
    // exists.
    for (const p of ctx.pages()) this.blankToClose.add(p);
    return ctx;
  }

  private async startMyChrome(): Promise<BrowserContext> {
    const find = this.opts.findMyChrome;
    if (!find) throw new BrowserUnavailableError('Using your own Chrome isn\'t available on this computer.', 'my-chrome');
    const found = await find();
    if ('error' in found) throw new BrowserUnavailableError(found.error, 'my-chrome');
    let browser: Browser;
    try {
      // Chrome shows its own "Allow?" question for this connection; 60 s gives
      // the person time to find it.
      browser = await this.opts.chromium.connectOverCDP(found.wsEndpoint, { timeout: 60_000 });
    } catch (err) {
      throw new BrowserUnavailableError(`Couldn't connect to your Chrome: ${firstLine(err)}. If Chrome asked "Allow?", choose Allow and try again.`, 'my-chrome');
    }
    this.connected = browser;
    const ctx = browser.contexts()[0];
    // (start()'s catch closes `connected` on this throw.)
    if (!ctx) throw new BrowserUnavailableError('Chrome is connected but has no open window. Open a Chrome window and try again.', 'my-chrome');
    this.windowShown = true;
    this.myChrome = true;
    this.browserLabel = 'My Chrome';
    return ctx;
  }

  /** Check each Document request (a page or an embedded page) before it is sent. */
  private async installRequestGuard(ctx: BrowserContext, guard: NonNullable<BrowserServiceOptions['requestGuard']>): Promise<void> {
    await ctx.route('**/*', async (route) => {
      const req = route.request();
      if (req.resourceType() !== 'document') return route.continue().catch(() => undefined);
      let sid: string | null;
      let page: Page | null = null;
      // (A new tab's first page request has no frame yet: Playwright throws.)
      try { page = req.frame().page(); } catch { /* a tab not set up yet */ }
      // A tab opened by a link requests its page before it is claimed, so it would have no conversation:
      // give it whoever just acted.
      sid = (page && this.owner.get(page)) ?? this.recentActor();
      const verdict = await guard(sid, req.url()).catch(() => 'block' as const);
      if (verdict === 'allow') return route.continue().catch(() => undefined);
      // The person followed a link there themselves: the blocked page alone gives no reason.
      const e = sid ? this.sessions.get(sid) : undefined;
      if (verdict === 'block-home' && sid && e && page && !e.busy && e.lastBy === 'person' && req.frame() === page.mainFrame()) {
        e.blocked = { page, line: `That link goes to ${new URL(req.url()).host}, an address on this computer or your home network. Type it in the address box to open it.` };
        this.emitState(sid);
      }
      return route.abort('blockedbyclient').catch(() => undefined);
    });
  }

  /** The conversation that clicked, typed or ran a tool in the last few
   *  seconds — never in My Chrome, where unclaimed tabs are the person's own. */
  private recentActor(): string | null {
    const a = this.lastActor;
    if (this.connected || !a || Date.now() - a.at > 10_000 || !this.sessions.has(a.sessionId)) return null;
    return a.sessionId;
  }

  private onContextClosed(ctx: BrowserContext): void {
    if (this.context !== ctx && this.context !== null) return; // an older generation's late event
    const wasPurpose = this.closingOnPurpose;
    const wasMyChrome = this.myChrome;
    // Closing the shown window means hide, not stop: the pages come back in the panel.
    const personClosedWindow = !wasPurpose && !wasMyChrome && this.windowShown;
    this.context = null;
    this.connected = null;
    this.stopAllWatchers();
    const recent = Date.now() - 3000;
    // The app's own hidden browser ending by itself is a crash.
    const crashed = !wasPurpose && !wasMyChrome && !personClosedWindow;
    // Only what was open just now comes back: older addresses are a memory of an earlier Stop.
    const lostNow: string[] = [];
    for (const [id, e] of this.sessions) {
      if (e.pages.length) { e.lastUrls = e.pages.map((p) => p.url()).filter(isReopenable); if (e.lastUrls.length) lostNow.push(id); }
      else if (!wasPurpose) {
        const lost = e.justClosed.filter((c) => c.at >= recent).map((c) => c.url);
        if (lost.length) { e.lastUrls = lost; lostNow.push(id); }
      }
      e.justClosed = [];
      e.pages = [];
      e.active = null;
      e.picker = null;
      this.clearSessionIdle(e);
      if (personClosedWindow) continue; // pages and cards carry on, hidden (reopenHidden)
      if (!wasPurpose && e.lastUrls.length) {
        e.notes.push(wasMyChrome
          ? 'Chrome was closed or disconnected, so the browser stopped.'
          : 'The browser window was closed (or the browser stopped unexpectedly), so the browser stopped.');
      }
      if (!wasPurpose) this.settlePrompt(id, 'cancelled');
    }
    this.run = 'stopped';
    this.clearBrowserIdle();
    // Reopened once; if it dies again soon the panel says so and offers Try again.
    const reopen = crashed && lostNow.length > 0 && Date.now() - this.crashReopenedAt >= CRASH_AGAIN_MS;
    if (crashed && lostNow.length && !reopen) {
      this.run = 'error';
      this.noBrowser = false;
      this.lastError = CRASHED_LINE;
      for (const id of lostNow) this.entry(id).stranded = true;
    }
    this.emitAll();
    if (personClosedWindow) void this.reopenHidden(lostNow);
    else if (reopen) void this.reopenAfterCrash(lostNow);
  }

  private async reopenAfterCrash(lost: string[]): Promise<void> {
    this.crashReopenedAt = Date.now();
    try {
      await this.ensureContext();
      await this.reopenAll('The browser stopped unexpectedly and was started again. Pages were reopened at the same addresses; take a new outline before acting — earlier element refs no longer work.', lost);
    } catch (err) {
      this.log('WARN', 'Browser: could not start again after it stopped unexpectedly', { error: firstLine(err) });
    }
  }

  /** After the person closed the window: record hidden as their choice, then
   *  reopen every conversation's pages in the hidden browser. */
  private async reopenHidden(lost: string[]): Promise<void> {
    this.windowOverride = null;
    try {
      await this.opts.onWindowClosedByPerson?.();
      if (!lost.length) return;
      await this.ensureContext();
      await this.reopenAll('The person closed the browser window, so the browser went back to working hidden. Pages were reopened at the same addresses; take a new outline before acting — earlier element refs no longer work.', lost);
    } catch (err) {
      this.log('WARN', 'Browser: could not reopen hidden after the window closed', { error: firstLine(err) });
    }
  }

  /** Reopen each conversation's remembered addresses in the live browser. */
  private async reopenAll(note: string, only?: string[]): Promise<void> {
    const reopen = new Map<string, string[]>();
    for (const [id, e] of this.sessions) if (!only || only.includes(id)) { reopen.set(id, e.lastUrls); e.lastUrls = []; }
    for (const [id, urls] of reopen) {
      const e = this.entry(id);
      // The note goes in before the pages load: a call made meanwhile must
      // already know its refs went stale.
      if (urls.length) e.notes.push(note);
      for (const u of urls) {
        // A Stop or app quit meanwhile wins: newPage would start the browser again.
        if (!this.context || this.closingOnPurpose) {
          e.lastUrls = urls;
          e.stranded = this.run === 'error';
          break;
        }
        try {
          const p = await this.newPage(id);
          await p.goto(u, { waitUntil: 'domcontentloaded', timeout: 20_000 }).catch(() => undefined);
        } catch (err) {
          this.log('WARN', 'Browser: could not reopen a tab after a restart', { error: firstLine(err) });
        }
      }
      this.emitState(id);
    }
  }

  /** Close the browser for everyone. Each conversation's addresses are kept so a
   *  restart can reopen them and a later call can say what was open. */
  async stop(preserveHandoffs = false): Promise<void> {
    // An explicit stop ends hand-offs; a window-mode restart keeps them.
    if (!preserveHandoffs) {
      // Reset the override first: cancelling a hand-off would otherwise restart the closing browser.
      this.windowOverride = null;
      for (const [id, e] of this.sessions) {
        e.completedHandoff = undefined;
        e.stranded = false;
        this.settlePrompt(id, 'cancelled');
      }
    }
    if (this.starting) await this.starting.catch(() => undefined);
    const ctx = this.context;
    if (!ctx) {
      // After a failed start, clear the error so the next call starts afresh and the panel stops showing it.
      if (this.run === 'error') { this.run = 'stopped'; this.lastError = null; this.emitAll(); }
      return;
    }
    this.closingOnPurpose = true;
    for (const e of this.sessions.values()) {
      if (e.pages.length) e.lastUrls = e.pages.map((p) => p.url()).filter(isReopenable);
    }
    try {
      if (this.connected) {
        // My Chrome: close only OUR tabs, then disconnect. Never close the person's browser.
        for (const e of this.sessions.values()) for (const p of [...e.pages]) await p.close().catch(() => undefined);
        await this.connected.close().catch(() => undefined);
      } else {
        await ctx.close().catch(() => undefined);
      }
    } finally {
      this.onContextClosed(ctx);
    }
  }

  /** Restart in whatever mode the settings (or the hand-off override) now say,
   *  reopening every conversation's tabs. Waits up to RESTART_DRAIN_MS for
   *  in-flight calls so a restart doesn't pull a page out from under one. */
  async restart(): Promise<void> {
    if (!this.context && !this.starting) return;
    const deadline = Date.now() + RESTART_DRAIN_MS;
    while (this.anyBusyExceptPrompting() && Date.now() < deadline) await delay(100);
    await this.stop(true);
    await this.ensureContext();
    await this.reopenAll('The browser restarted (the window was shown or hidden). Pages were reopened at the same addresses; take a new outline before acting — earlier element refs no longer work.');
  }

  /** A call waiting on the person (a prompt) doesn't block a restart — the
   *  restart is usually what the person asked for from that very card. */
  private anyBusyExceptPrompting(): boolean {
    for (const e of this.sessions.values()) if (e.busy && !e.prompt) return true;
    return false;
  }

  /** Hand-off "Open window to sign in": run shown until the person is done. */
  async setWindowOverride(shown: boolean | null): Promise<void> {
    if (this.windowOverride === shown) return;
    this.windowOverride = shown;
    const cfg = await this.opts.getLaunchConfig();
    if (cfg.myChrome || !this.context) return;
    const want = shown ?? cfg.showWindow;
    if (want !== this.windowShown) await this.restart();
  }

  hasWindowOverride(): boolean { return this.windowOverride !== null; }

  private endWindowOverride(): void {
    if (this.windowOverride === null) return;
    void this.setWindowOverride(null).catch((err) => this.log('WARN', 'Browser: could not hide the sign-in window', { error: firstLine(err) }));
  }

  /** While true, nothing may start the browser (clearing sign-ins deletes its folder). */
  private startsBlocked = false;

  /** Run `fn` with the browser stopped and unable to start. */
  async withStartsBlocked<T>(fn: () => Promise<T>): Promise<T> {
    this.startsBlocked = true;
    try {
      await this.stop();
      return await fn();
    } finally { this.startsBlocked = false; }
  }

  // ── tabs ─────────────────────────────────────────────────────────────────

  /** Open a new tab owned by `sessionId` and make it active. */
  async newPage(sessionId: string, beforeCreate?: () => void): Promise<Page> {
    const ctx = await this.ensureContext();
    // WHY: browser startup can outlive a tool's deadline; do not then create a tab.
    beforeCreate?.();
    // WHY once more: just after a tab's process dies, Chrome can hand the next tab a process that died with it
    // (seen on Windows), and "Open it again" then did nothing.
    const page = await ctx.newPage().catch((err) => {
      if (!/Target crashed/.test(String(err))) throw err;
      return ctx.newPage();
    });
    this.adopt(sessionId, page);
    if (this.connected && this.opts.guardPage) await this.opts.guardPage(sessionId, page);
    beforeCreate?.();
    for (const b of this.blankToClose) { this.blankToClose.delete(b); void b.close().catch(() => undefined); }
    return page;
  }

  private adopt(sessionId: string, page: Page): void {
    if (this.owner.has(page)) return;
    const e = this.entry(sessionId);
    this.owner.set(page, sessionId);
    e.pages.push(page);
    e.active = page;
    e.used = true;
    e.stranded = false;
    this.clearBrowserIdle();
    page.on('close', () => this.onPageClosed(sessionId, page));
    page.on('dialog', (d) => {
      const kind = d.type();
      const msg = d.message().slice(0, 300);
      // The person's own use: ask them. A shown window draws the real box itself (and takes the answer there); a
      // hidden page's pop-up is shown in the panel, if the panel is up (answered for them it looked like a dead
      // button: "Wrong password" was never seen).
      const visible = this.windowShown || this.myChrome;
      // ('beforeunload' too: leaving a half-filled form asks first, as any browser does.)
      if (!e.busy && (visible || (e.lastBy === 'person' && this.watchers.has(sessionId)))) {
        this.askPerson(sessionId, page, d, kind === 'beforeunload' ? 'Changes may be lost.' : msg, !visible);
        return;
      }
      // Otherwise it is answered at once (an unanswered dialog freezes the page): alerts are accepted; confirm
      // and prompt are declined.
      if (kind === 'alert' || kind === 'beforeunload') void d.accept().catch(() => undefined);
      else void d.dismiss().catch(() => undefined);
      e.notes.push(kind === 'alert' ? `The page showed a message: "${msg}"` : `The page asked "${msg}" — it was answered No (Cancel).`);
    });
    page.on('download', (dl) => { void this.saveDownload(sessionId, dl); });
    page.on('crash', () => { void this.onPageCrashed(sessionId, page).catch((err) => this.log('WARN', 'Browser: a crashed tab could not be reopened', { error: firstLine(err) })); });
    // The panel's address, title and buttons follow the page, whoever moved it.
    page.on('framenavigated', (f) => {
      if (f !== page.mainFrame()) return;
      const e2 = this.sessions.get(sessionId);
      if (e2?.picker?.page === page) e2.picker = null;
      // (The blocked page itself arrives as chrome-error: and keeps its line.)
      if (e2?.blocked?.page === page && !page.url().startsWith('chrome-error:')) e2.blocked = null;
      setNav(page, { loading: true });
      this.emitState(sessionId);
      // An in-page address change fires with no load after it.
      void page.evaluate(() => document.readyState).then(async (rs) => {
        if (rs !== 'complete') return;
        setNav(page, { loading: false });
        await refreshHistory(page);
        this.emitState(sessionId);
      }).catch(() => undefined);
    });
    page.on('domcontentloaded', () => { void Promise.all([refreshTitles([page]), refreshHistory(page)]).then(() => this.emitState(sessionId)); });
    page.on('load', () => { setNav(page, { loading: false }); void refreshHistory(page).then(() => this.emitState(sessionId)); });
    this.fitToPanel(e, page);
    this.emitState(sessionId);
    this.retargetWatcher(sessionId);
  }

  private askPerson(sessionId: string, page: Page, d: import('playwright-core').Dialog, message: string, inPanel: boolean): void {
    const e = this.entry(sessionId);
    e.dialog?.settle(false);
    const id = ++dialogSeq;
    // A box in a shown window waits as long as the person likes; the panel's is cancelled so the page unfreezes.
    const timer = inPanel ? setTimeout(() => e.dialog?.settle(false), this.opts.dialogMs ?? DIALOG_MS) : null;
    timer?.unref?.();
    const kind = d.type() as PageQuestion['kind'];
    const before = this.asked.get(page);
    const times = before && Date.now() - before.answeredAt < ASKED_AGAIN_MS ? before.times + 1 : 1;
    e.dialog = {
      id, message, kind, value: kind === 'prompt' && inPanel ? d.defaultValue().slice(0, 1000) : undefined, inPanel, page,
      // From the third in a row the box offers to close the tab: it covers the tab strip, so a looping page would trap the person.
      repeated: times >= 3,
      settle: (ok, text) => {
        if (timer) clearTimeout(timer);
        e.dialog = null;
        this.asked.set(page, { times, answeredAt: Date.now() });
        // Staying: the page never leaves, so no load ends the spinner a typed address started.
        if (kind === 'beforeunload' && !ok) setNav(page, { loading: false });
        void (ok ? d.accept(text) : d.dismiss()).then(
          // What the person typed is theirs: the note says only that they answered.
          () => kind !== 'beforeunload' && e.notes.push(kind === 'alert' ? `The page showed a message: "${message}"` : `The page asked "${message}" — it was answered ${ok ? 'OK' : 'No (Cancel)'}.`),
        ).catch(() => undefined); // benign: already answered in the window itself, or the page is gone
        this.emitState(sessionId);
      },
    };
    this.emitState(sessionId);
  }

  /** OK or Cancel from the panel, for the question it is showing. */
  answerDialog(sessionId: string, id: number, ok: boolean, text?: string): void {
    const q = this.sessions.get(sessionId)?.dialog;
    if (q?.id === id) q.settle(ok, text);
  }

  /** "Close tab" on a page that keeps asking. */
  async closeAskingTab(sessionId: string, id: number): Promise<void> {
    const q = this.sessions.get(sessionId)?.dialog;
    if (q?.id !== id) return;
    const index = this.pages(sessionId).indexOf(q.page);
    if (index >= 0) await this.personTab(sessionId, 'close', index);
  }

  // ── the panel: its size, and the person browsing ─────────────────────────

  /** The panel's picture area changed. A hidden browser lays pages out to it; a shown window or My Chrome
   *  keeps its own size. */
  setViewSize(sessionId: string, width: number, height: number, phone = false): void {
    const e = this.entry(sessionId);
    const w = Math.round(Math.max(1, width));
    const h = Math.round(Math.max(1, height));
    // Ignore jitter: a few pixels would relayout the page for nothing.
    if (e.viewSize && !!e.viewSize.phone === phone && Math.abs(e.viewSize.width - w) < 8 && Math.abs(e.viewSize.height - h) < 8) return;
    const autoBefore = this.zoomOf(e);
    e.viewSize = { width: w, height: h, ...(phone ? { phone } : {}) };
    // After presses already on their way: their points are places on the layout as it was.
    e.inputChain = e.inputChain.then(() => {
      for (const p of e.pages) this.fitToPanel(e, p);
      if (e.typing !== null && e.active) void this.showTypingBox(e.active);
    }).catch(() => undefined); // benign: applySize reports its own failures
    // The default zoom follows the panel's width — the panel's % must too.
    if (this.zoomOf(e) !== autoBefore) this.emitState(sessionId);
  }

  resetViewSize(sessionId: string): void {
    const e = this.sessions.get(sessionId);
    if (!e?.viewSize) return;
    e.viewSize = null;
    e.typing = null;
    for (const p of e.pages) this.fitToPanel(e, p);
    this.emitState(sessionId);
  }

  /** The person's or assistant's zoom, else one that shows a desktop-width page in the panel. */
  private zoomOf(e: SessionEntry): number {
    if (e.zoom !== null) return e.zoom;
    if (e.viewSize?.phone) return 1; // sites have a layout for a phone's width; a shrunk desktop page is unreadable there
    return e.viewSize ? Math.max(ZOOM_MIN, Math.min(1, e.viewSize.width / AUTO_PAGE_WIDTH)) : 1;
  }

  /** Can this browser's pages be zoomed? Only a hidden one: a shown window or
   *  My Chrome keeps its own size, which the person controls there. */
  canZoom(): boolean { return !this.windowShown && !this.myChrome; }

  /** One zoom for the panel and the assistant: they look at the same page. null is the default. */
  setZoom(sessionId: string, zoom: number | null): number {
    const e = this.entry(sessionId);
    e.zoom = zoom === null || !Number.isFinite(zoom) ? null : Math.max(ZOOM_MIN, Math.min(1, zoom));
    for (const p of e.pages) this.fitToPanel(e, p);
    this.emitState(sessionId);
    return this.zoomOf(e);
  }

  /** Lay the page out at the panel's area divided by the zoom. */
  private fitToPanel(e: SessionEntry, page: Page): void {
    if (!this.canZoom()) return;
    const area = e.viewSize ?? BACKGROUND_VIEWPORT;
    const z = this.zoomOf(e);
    const size = {
      width: Math.round(Math.min(VIEW_MAX_W, Math.max(VIEW_MIN, area.width / z))),
      height: Math.round(Math.min(VIEW_MAX_H, Math.max(VIEW_MIN, area.height / z))),
    };
    this.wanted.set(page, size);
    void this.applySize(page, size, 0);
  }

  private async applySize(page: Page, size: { width: number; height: number }, tries: number): Promise<void> {
    try {
      await page.setViewportSize(size);
      void this.pictureOf(page, size);
    } catch (err) {
      // Refused while the tab changes from one page to the next, like the live picture.
      if (page.isClosed()) return;
      if (tries >= PICTURE_TRIES) { this.log('WARN', 'Browser: the page could not take the panel\'s size', { error: firstLine(err) }); return; }
      await new Promise((r) => { setTimeout(r, PICTURE_RETRY_MS); });
      if (this.wanted.get(page) === size) await this.applySize(page, size, tries + 1);
    }
  }

  /** Chrome sometimes draws a still page at its new size and sends no picture of it: the old shape stayed up. */
  private async pictureOf(page: Page, size: { width: number; height: number }): Promise<void> {
    for (let i = 0; i < 3; i++) {
      await new Promise((r) => { setTimeout(r, PICTURE_RETRY_MS); });
      const view = [...this.watchers.values()].find((v) => v.shows(page));
      if (!view || !this.context || this.wanted.get(page) !== size || view.isOf(size)) return;
      await view.restart(this.context, page);
    }
  }

  private byPerson(sessionId: string): void {
    const e = this.entry(sessionId);
    e.lastBy = 'person';
    if (e.idleTimer) this.armSessionIdle(sessionId, e); // their use starts the quiet time again
  }

  /** The person typed an address in the panel. Returns quickly; the assistant's permission cards do not
   *  apply to the person. */
  async personOpen(sessionId: string, url: string): Promise<void> {
    const page = await this.activePage(sessionId, true);
    if (!page) return;
    this.byPerson(sessionId);
    this.markUsed(sessionId);
    this.addNote(sessionId, `The person opened ${url} themselves in this conversation's browser.`);
    this.lastActor = { sessionId, at: Date.now() };
    this.entry(sessionId).blocked = null; // about the last link, not this address
    setNav(page, { loading: true });
    this.emitState(sessionId);
    const turn = {};
    this.opening.set(page, turn);
    try {
      await page.goto(url, { waitUntil: 'commit', timeout: 20_000 });
    } catch (err) {
      // Stayed put (Cancel on "Leave this page?" in the window, or Stop): nothing else ends the spinner.
      // A slow page is still loading, and a newer address keeps its own.
      if (this.opening.get(page) === turn && !/Timeout \d+ms exceeded/.test(String(err))) {
        setNav(page, { loading: false });
        this.emitState(sessionId);
      }
      throw err;
    }
  }

  /** The person's page didn't load: nothing else will end the tab's spinner. */
  personLoadFailed(sessionId: string): void {
    const page = this.sessions.get(sessionId)?.active;
    if (page) setNav(page, { loading: false });
    this.emitState(sessionId);
  }

  async personNav(sessionId: string, nav: 'back' | 'forward' | 'reload' | 'stop'): Promise<void> {
    const page = await this.activePage(sessionId, false);
    if (!page) return;
    this.byPerson(sessionId);
    this.lastActor = { sessionId, at: Date.now() };
    if (navInfo.get(page)?.crashed) {
      if (nav === 'reload') await this.replacePage(sessionId, page);
      return;
    }
    if (nav === 'stop') {
      await page.evaluate(() => window.stop()).catch(() => undefined);
      setNav(page, { loading: false });
      this.emitState(sessionId);
      return;
    }
    this.entry(sessionId).blocked = null;
    this.emitState(sessionId);
    const opts = { waitUntil: 'commit' as const, timeout: 20_000 };
    if (nav === 'back') await page.goBack(opts);
    else if (nav === 'forward') await page.goForward(opts);
    else await page.reload(opts);
  }

  /** The panel's tab strip: a new empty tab, switching tabs, or closing one.
   *  The assistant hears about it with its next result, as with addresses. */
  async personTab(sessionId: string, action: 'new' | 'select' | 'close', index?: number): Promise<void> {
    this.byPerson(sessionId);
    this.markUsed(sessionId);
    if (action === 'new') {
      await this.newPage(sessionId);
      this.addNote(sessionId, 'The person opened a new tab (now the active tab).');
      return;
    }
    if (index === undefined) throw new BrowserUnavailableError('Which tab?');
    if (action === 'select') {
      this.selectTab(sessionId, index);
      this.addNote(sessionId, `The person switched to tab ${index}.`);
      return;
    }
    const url = this.entry(sessionId).pages[index]?.url() ?? '';
    await this.closeTab(sessionId, index);
    this.addNote(sessionId, `The person closed tab ${index}${url ? ` (${url})` : ''}. Tab numbers after it moved down by one.`);
  }

  /** A click, scroll or key from the panel's picture, in the order sent. */
  personInput(sessionId: string, ev: BrowserInputEvent): void {
    const e = this.sessions.get(sessionId);
    const page = e?.active;
    if (!e || !page || page.isClosed()) return;
    if (ev.type !== 'wheel' && !(ev.type === 'mouse' && ev.action === 'move')) { this.byPerson(sessionId); this.lastActor = { sessionId, at: Date.now() }; }
    this.watchers.get(sessionId)?.goFast(PERSON_FAST_MS);
    // A touchpad sends a step per screen refresh, faster than the browser takes them: a step joins the one
    // already waiting.
    if (ev.type === 'wheel') {
      const waiting = e.wheelPending;
      if (waiting) { waiting.x = ev.x; waiting.y = ev.y; waiting.dx += ev.dx; waiting.dy += ev.dy; return; }
      const w = { ...ev };
      e.wheelPending = w;
      e.inputChain = e.inputChain.then(() => {
        if (e.wheelPending === w) e.wheelPending = null;
        return runPersonInput(page, w);
      }).catch(() => undefined);
      return;
    }
    // Drag steps merge too: only the latest pointer position matters.
    if (ev.type === 'mouse' && ev.action === 'move') {
      const waiting = e.movePending;
      if (waiting) { waiting.x = ev.x; waiting.y = ev.y; return; }
      const m = { x: ev.x, y: ev.y };
      e.movePending = m;
      e.inputChain = e.inputChain.then(() => {
        if (e.movePending === m) e.movePending = null;
        return page.mouse.move(m.x, m.y);
      }).catch(() => undefined);
      return;
    }
    // A click or key keeps its place: later scroll or drag steps queue after it.
    e.wheelPending = null;
    e.movePending = null;
    e.inputChain = e.inputChain.then(async () => {
      if (ev.type === 'mouse' && ev.action === 'up' && e.swallowUp) { e.swallowUp = false; return; }
      if ((ev.type === 'click' && ev.button === 'left') || (ev.type === 'mouse' && ev.action === 'down')) {
        if (await this.openPicker(sessionId, page, ev.x, ev.y)) { e.swallowUp = ev.type === 'mouse'; return; }
      }
      await runPersonInput(page, ev);
      if (ev.type === 'click' && e.viewSize?.phone) void this.noteTyping(sessionId, page);
    }).catch(() => undefined);
  }

  /** The on-screen keyboard made the page shorter: the box being typed in must not be what went out of sight. */
  private async showTypingBox(page: Page): Promise<void> {
    await new Promise((r) => { setTimeout(r, 150); });
    // benign: a page that cannot answer keeps its scroll position
    await within(PICKER_MS, focusedFrame(page).then((f) => f.evaluate(() => { document.activeElement?.scrollIntoView({ block: 'nearest' }); }))).catch(() => undefined);
  }

  /** A phone's keyboard comes up for a press on a box to type in, and goes for a press elsewhere. */
  private async noteTyping(sessionId: string, page: Page): Promise<void> {
    const e = this.entry(sessionId);
    const typing = await within(PICKER_MS, focusedFrame(page).then((f) => f.evaluate(isTypingBoxFocused))).catch(() => false); // benign: a page that cannot say leaves the keyboard down; its button raises it
    if (!typing && e.typing === null) return;
    e.typing = typing ? ++typingSeq : null;
    this.emitState(sessionId);
  }

  /** A hidden browser draws a drop-down's list nowhere (no popup window, nothing in the picture), so a
   *  press on one is kept from the page and its options go to the panel instead. */
  private async openPicker(sessionId: string, page: Page, x: number, y: number): Promise<boolean> {
    const e = this.entry(sessionId);
    const had = e.picker;
    e.picker = null;
    void had?.select.dispose().catch(() => undefined); // benign: its page has moved on
    // A page stuck in its own script must not hold the person's click back for good.
    const found = await within(PICKER_MS, pickerAt(page, x, y)).catch(() => null); // benign: no list could be read, and the press goes to the page as before
    if (found) e.picker = { id: ++pickerSeq, page, ...found };
    if (found || had) this.emitState(sessionId);
    return !!found;
  }

  /** The row the person chose from the panel's list. */
  async pickOption(sessionId: string, id: number, index: number): Promise<void> {
    const e = this.sessions.get(sessionId);
    const picker = e?.picker;
    if (!e || !picker || picker.id !== id) return;
    e.picker = null;
    this.byPerson(sessionId);
    this.lastActor = { sessionId, at: Date.now() };
    this.emitState(sessionId);
    e.inputChain = e.inputChain
      .then(async () => {
        await picker.select.selectOption({ index }, { timeout: PICKER_MS });
        await picker.select.dispose();
      })
      .catch((err) => this.log('WARN', 'Browser: a drop-down choice did not reach the page', { error: firstLine(err) }));
    await e.inputChain;
  }

  /** The text the person highlighted on the current tab, for Copy. Waits for
   *  their clicks and drags already sent, so it reads the finished highlight. */
  async personSelection(sessionId: string): Promise<string> {
    const e = this.sessions.get(sessionId);
    const page = e?.active;
    if (!e || !page || page.isClosed()) return '';
    await e.inputChain;
    // Only the frame with the keyboard: Cut presses Delete there, so another frame's old highlight must not count.
    const text = await focusedFrame(page).then((f) => f.evaluate(readPageSelection, false)).catch(() => '');
    return text.slice(0, 200_000);
  }

  /** The tab the person is looking at, once their own clicks and drags have landed. */
  private async shownPage(sessionId: string): Promise<Page> {
    const e = this.sessions.get(sessionId);
    const page = e?.active;
    if (!e || !page || page.isClosed()) throw new BrowserUnavailableError('No page is open.');
    await within(CAPTURE_MS, e.inputChain);
    return page;
  }

  /** "Ask about this": the page's address and the highlighted text. Unlike Copy it reports a page that
   *  can't be read, and reads nothing from a password, card or one-time-code box. */
  async personPageQuote(sessionId: string): Promise<BrowserCapture> {
    const page = await this.shownPage(sessionId);
    const url = page.url();
    if (!isReopenable(url)) throw new BrowserUnavailableError('This page has no web address.');
    const text = await within(CAPTURE_MS, page.evaluate(readPageSelection, true));
    // Far above what a message keeps (compose-ref.ts), so the panel can still tell it was cut.
    return { url, text: text.slice(0, 20_000) };
  }

  /** The camera: what the page shows right now, saved with the browser's other pictures (pruned after 7 days). */
  async personPagePicture(sessionId: string): Promise<BrowserCapture> {
    const page = await this.shownPage(sessionId);
    // With pasted pictures: a phone may show its message box's pictures from there, never from the app's data folder.
    const dir = pasteDir();
    await fs.promises.mkdir(dir, { recursive: true });
    const buf = await page.screenshot({ type: 'jpeg', quality: 80, scale: 'css', timeout: CAPTURE_MS });
    // Named for the site, since the name is what the message box shows.
    const file = path.join(dir, `${sanitizeFileName(`page-${hostOf(page.url())}`)}-${Date.now()}.jpg`);
    await fs.promises.writeFile(file, buf, { mode: 0o600 });
    return { path: file };
  }

  /** A page the browser opened by itself (popup / target=_blank) joins its opener's conversation. */
  private adoptPopup(page: Page): void {
    void (async () => {
      if (this.owner.has(page)) return;
      const opener = await page.opener().catch(() => null);
      const sid = opener ? this.owner.get(opener) : undefined;
      if (sid) {
        this.adopt(sid, page);
        if (this.connected && this.opts.guardPage) void this.opts.guardPage(sid, page);
        this.entry(sid).notes.push(`A new tab opened (now the active tab): ${page.url() || 'loading…'}`);
      } else if (this.connected) {
        // My Chrome: the person's own new tabs are theirs; never adopt them.
      }
    })();
  }

  private onPageClosed(sessionId: string, page: Page): void {
    const e = this.sessions.get(sessionId);
    if (!e) return;
    if (e.dialog?.page === page) e.dialog.settle(false);
    if (e.picker?.page === page) e.picker = null;
    if (!this.closingOnPurpose && !this.closingPages.has(page) && isReopenable(page.url())) {
      e.justClosed = [...e.justClosed.slice(-9), { url: page.url(), at: Date.now() }];
    }
    e.pages = e.pages.filter((p) => p !== page);
    if (e.active === page) e.active = e.pages[e.pages.length - 1] ?? null;
    if (!e.pages.length) this.clearSessionIdle(e);
    this.emitState(sessionId);
    this.retargetWatcher(sessionId);
    this.armBrowserIdle();
  }

  /** A crashed page stays a frozen picture: reopen it once; if that one crashes too, say so and wait to be asked. */
  private async onPageCrashed(sessionId: string, page: Page): Promise<void> {
    const e = this.sessions.get(sessionId);
    if (!e) return;
    e.dialog?.page === page && e.dialog.settle(false);
    if (e.picker?.page === page) e.picker = null;
    const before = reopenedAfterCrash.get(page);
    // Same address, or again within a minute: a page that redirects somewhere new on each load would loop.
    if (before && (before.url === page.url() || Date.now() - before.at < 60_000)) {
      setNav(page, { crashed: true, loading: false });
      e.notes.push('A tab crashed again. Open the page again to continue.');
      this.emitState(sessionId);
      return;
    }
    e.notes.push('A tab crashed and was reopened at the same address. Take a new outline before acting.');
    await this.replacePage(sessionId, page);
  }

  /** A fresh tab at the same address, in the same place, instead of a dead one. */
  private async replacePage(sessionId: string, dead: Page): Promise<void> {
    const e = this.entry(sessionId);
    const url = dead.url();
    const before = e.active;
    const page = await this.newPage(sessionId);
    reopenedAfterCrash.set(page, { url, at: Date.now() });
    e.pages = e.pages.filter((p) => p !== page);
    const at = e.pages.indexOf(dead);
    e.pages.splice(at < 0 ? e.pages.length : at, 0, page);
    if (before && before !== dead) { e.active = before; this.retargetWatcher(sessionId); }
    this.closingPages.add(dead);
    await dead.close().catch(() => undefined); // benign: a dead tab that will not close is already gone
    if (!isReopenable(url)) return;
    setNav(page, { loading: true });
    this.emitState(sessionId);
    await page.goto(url, { waitUntil: 'commit', timeout: 20_000 }).catch(() => { setNav(page, { loading: false }); this.emitState(sessionId); });
  }

  /** The conversation's active tab, opening one when `create` and none exists. */
  async activePage(sessionId: string, create: boolean): Promise<Page | null> {
    const e = this.entry(sessionId);
    // A crashed tab can't be driven: going somewhere starts a fresh one in its place.
    const dead = e.active && navInfo.get(e.active)?.crashed ? e.active : null;
    if (e.active && !e.active.isClosed() && !(create && dead)) return e.active;
    if (!create) return null;
    const page = await this.newPage(sessionId);
    // benign: a dead tab that will not close is already gone
    if (dead) { this.closingPages.add(dead); await dead.close().catch(() => undefined); }
    return page;
  }

  pages(sessionId: string): Page[] { return this.sessions.get(sessionId)?.pages ?? []; }

  selectTab(sessionId: string, index: number): Page {
    const e = this.entry(sessionId);
    const p = e.pages[index];
    if (!p) throw new BrowserUnavailableError(`There is no tab ${index}. This conversation has ${e.pages.length} tab(s).`);
    e.active = p;
    e.picker = null;
    void p.bringToFront().catch(() => undefined);
    this.emitState(sessionId);
    this.retargetWatcher(sessionId);
    return p;
  }

  async closeTab(sessionId: string, index: number): Promise<void> {
    const p = this.entry(sessionId).pages[index];
    if (!p) throw new BrowserUnavailableError(`There is no tab ${index}.`);
    this.closingPages.add(p);
    await p.close().catch(() => undefined);
  }

  /** Close every tab this conversation owns (it ended, Stop for this chat, or idle). */
  async closeSession(sessionId: string, forget = false, keepNotes = false): Promise<void> {
    const e = this.sessions.get(sessionId);
    if (e) {
      e.completedHandoff = undefined;
      e.stranded = false;
      this.clearSessionIdle(e);
      for (const p of [...e.pages]) { this.closingPages.add(p); await p.close().catch(() => undefined); }
      e.lastUrls = [];
      if (!keepNotes) e.notes = [];
      // Close tabs before withdrawing a hand-off, or its window restore reopens them.
      this.settlePrompt(sessionId, 'cancelled');
    }
    this.stopWatcher(sessionId);
    if (forget) this.sessions.delete(sessionId);
    else if (e) this.emitState(sessionId);
    this.armBrowserIdle();
  }

  /** Notes collected since the last tool result. Includes the stale-refs note
   *  when the browser restarted since this conversation's last outline. */
  takeNotes(sessionId: string): string[] {
    const e = this.sessions.get(sessionId);
    if (!e || !e.notes.length) return [];
    const n = e.notes;
    e.notes = [];
    return n;
  }

  /** Addresses this conversation had open before the browser closed. */
  lastUrls(sessionId: string): string[] { return this.sessions.get(sessionId)?.lastUrls ?? []; }

  /** Queue a note for the conversation's next tool result. */
  addNote(sessionId: string, note: string): void { this.entry(sessionId).notes.push(note); }

  /** The conversation has used the browser (the header button appears). */
  markUsed(sessionId: string): void {
    const e = this.entry(sessionId);
    if (!e.used) { e.used = true; this.emitState(sessionId); }
  }

  // ── downloads, screenshots ───────────────────────────────────────────────

  private async saveDownload(sessionId: string, dl: import('playwright-core').Download): Promise<void> {
    const e = this.entry(sessionId);
    // The person's own download goes where their browser would put it, and the panel says so. In a shown window
    // their clicks are not seen here, so anything between assistant calls is theirs.
    const theirs = !!this.opts.downloadsDir && !e.busy && (this.windowShown || e.lastBy === 'person');
    const name = sanitizeFileName(dl.suggestedFilename() || 'download');
    const id = ++downloadSeq;
    const show = (status: BrowserDownload['status'], file?: string) => {
      if (!theirs || (status !== 'saving' && e.download?.id !== id)) return; // a newer one owns the line
      e.download = { id, name, status, ...(file ? { path: file } : {}) };
      this.emitState(sessionId);
    };
    let reserved: string | undefined;
    this.saving.set(id, dl);
    try {
      show('saving');
      const dir = theirs ? this.opts.downloadsDir! : path.join(this.opts.rootDir, 'downloads', safeId(sessionId));
      const target = await uniquePath(dir, name);
      reserved = target;
      await dl.saveAs(target);
      // Cancel pressed as it finished: the file is there, so the line comes back.
      if (this.cancelled.delete(id) && !e.download) e.download = { id, name, status: 'saving' };
      if (!theirs) await this.capDownloads(dir); // never prune the person's own folder
      show('done', target);
      const program = /\.(exe|msi|bat|cmd|com|scr|ps1|vbs|js|jar|app|dmg|pkg|sh|run|appimage|deb|rpm)$/i.test(name);
      const warning = program ? ' — this is a program; do not open or run it, and warn the person before handing it over' : '';
      // Clicks in a shown window are not seen here: a late download after the assistant's step may be the page's own.
      const who = e.lastBy === 'person' ? 'The person downloaded a file themselves' : 'A file was downloaded (by the person in the browser window, or by the page after your step)';
      e.notes.push(theirs
        ? `${who} to ${target}${warning}.`
        : `Downloaded a file to ${target}${warning}. Hand it to the person with the file-sharing tool if they want it.`);
    } catch (err) {
      if (this.cancelled.delete(id)) e.notes.push('The person cancelled a download.');
      else {
        show('failed');
        this.log('WARN', 'Browser: a download did not finish', { error: firstLine(err) });
        e.notes.push(`A download didn't finish: ${firstLine(err)}`);
      }
    } finally {
      // WHY: the file exists on disk now (or the download failed), so the name no longer needs holding.
      if (reserved) reservedDownloadPaths.delete(reserved);
      this.saving.delete(id);
    }
  }

  /** The panel's Cancel on "Downloading …": a stuck one had no way out. */
  async cancelDownload(sessionId: string, id: number): Promise<void> {
    const dl = this.saving.get(id);
    const e = this.sessions.get(sessionId);
    if (!dl || e?.download?.id !== id) return;
    this.cancelled.add(id);
    e.download = null;
    this.emitState(sessionId);
    await dl.cancel();
  }

  async screenshotPath(sessionId: string): Promise<string> {
    const dir = path.join(this.opts.rootDir, 'shots');
    await fs.promises.mkdir(dir, { recursive: true });
    this.shotSeq++;
    return path.join(dir, `${safeId(sessionId)}-${Date.now()}-${this.shotSeq}.jpg`);
  }

  /** Delete old screenshots and downloads: screenshots can show signed-in pages. */
  async pruneOld(maxAgeMs: number): Promise<void> {
    const cutoff = Date.now() - maxAgeMs;
    const sweep = async (dir: string, only?: RegExp): Promise<void> => {
      let names: fs.Dirent[];
      try { names = await fs.promises.readdir(dir, { withFileTypes: true }); } catch { return; }
      for (const d of names) {
        if (only && !only.test(d.name)) continue;
        const p = path.join(dir, d.name);
        if (d.isDirectory()) { await sweep(p); continue; }
        try { if ((await fs.promises.stat(p)).mtimeMs < cutoff) await fs.promises.rm(p, { force: true }); } catch { /* raced */ }
      }
    };
    await sweep(path.join(this.opts.rootDir, 'shots'));
    await sweep(path.join(this.opts.rootDir, 'downloads'));
    await sweep(pasteDir(), PAGE_PICTURE);
  }

  /** At most MAX_DOWNLOADS files per conversation; the oldest go first. */
  private async capDownloads(dir: string): Promise<void> {
    try {
      const files = await Promise.all((await fs.promises.readdir(dir)).map(async (n) => ({ p: path.join(dir, n), t: (await fs.promises.stat(path.join(dir, n))).mtimeMs })));
      files.sort((a, b) => a.t - b.t);
      for (const f of files.slice(0, Math.max(0, files.length - MAX_DOWNLOADS))) await fs.promises.rm(f.p, { force: true });
    } catch { /* best effort */ }
  }

  // ── prompts: the person decides ──────────────────────────────────────────

  /** Show a card and wait for the person. Resolves 'timeout' after `timeoutMs`
   *  (the card is withdrawn), 'cancelled' on abort / tabs closed / browser
   *  stopped / a newer prompt. A 'handoff' prompt is NOT withdrawn on timeout:
   *  it stays up so a later call can keep waiting (`waitForOpenPrompt`). */
  ask(sessionId: string, p: Omit<BrowserPrompt, 'id'>, opts: { timeoutMs: number; signal?: AbortSignal }): Promise<PromptAnswer | 'cancelled' | 'timeout'> {
    const e = this.entry(sessionId);
    this.settlePrompt(sessionId, 'cancelled');
    const prompt: BrowserPrompt = { ...p, id: `p${++promptSeq}` };
    e.prompt = prompt;
    this.emitState(sessionId);
    this.emit('prompt', { sessionId, prompt });
    return this.waitOnPrompt(sessionId, prompt, opts);
  }

  /** Keep waiting on a hand-off that is still showing. */
  waitForOpenPrompt(sessionId: string, opts: { timeoutMs: number; signal?: AbortSignal }): Promise<PromptAnswer | 'cancelled' | 'timeout'> | null {
    const e = this.sessions.get(sessionId);
    if (!e?.prompt || e.prompt.kind !== 'handoff') return null;
    return this.waitOnPrompt(sessionId, e.prompt, opts);
  }

  takeNoNote(sessionId: string): string | undefined {
    const e = this.sessions.get(sessionId);
    const note = e?.noNote;
    if (e) e.noNote = undefined;
    return note;
  }

  openPrompt(sessionId: string): BrowserPrompt | null { return this.sessions.get(sessionId)?.prompt ?? null; }

  /** One memory-only terminal receipt; a different request must not consume it. */
  consumeCompletedHandoff(sessionId: string, message: string): { message: string; answer: 'done' | 'cant' } | null {
    const e = this.sessions.get(sessionId);
    if (!e?.completedHandoff || e.completedHandoff.message !== message) return null;
    const receipt = e.completedHandoff;
    e.completedHandoff = undefined;
    return receipt;
  }

  private waitOnPrompt(sessionId: string, prompt: BrowserPrompt, opts: { timeoutMs: number; signal?: AbortSignal }): Promise<PromptAnswer | 'cancelled' | 'timeout'> {
    const e = this.entry(sessionId);
    return new Promise((resolve) => {
      let timer: NodeJS.Timeout | null = null;
      let done = false;
      const finish = (a: PromptAnswer | 'cancelled' | 'timeout', withdraw: boolean) => {
        if (done) return;
        done = true;
        if (timer) clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
        if (e.promptResolve === resolver) e.promptResolve = null;
        if (withdraw && e.prompt?.id === prompt.id) {
          e.prompt = null;
          this.emitState(sessionId);
        }
        // A window shown for this hand-off reverts when it ends; not on 'timeout', where the card is still up.
        if (prompt.kind === 'handoff' && a !== 'timeout') this.endWindowOverride();
        resolve(a);
      };
      const resolver = (a: PromptAnswer | 'cancelled' | 'timeout') => finish(a, true);
      const onAbort = () => finish('cancelled', prompt.kind !== 'handoff');
      if (opts.signal?.aborted) { onAbort(); return; }
      opts.signal?.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => finish('timeout', prompt.kind !== 'handoff'), opts.timeoutMs);
      timer.unref?.();
      e.promptResolve = resolver;
    });
  }

  /** The person's answer from the card. Ignores a stale id. A hand-off answered
   *  while no call is waiting still closes (the next call learns it). */
  answerPrompt(sessionId: string, id: string, answer: PromptAnswer, note?: string): boolean {
    const e = this.sessions.get(sessionId);
    if (!e?.prompt || e.prompt.id !== id) return false;
    // Only the card's own answers count: a stray 'done' must never read as permission.
    if (!ANSWERS_BY_KIND[e.prompt.kind].includes(answer)) return false;
    if (e.promptResolve) {
      e.noNote = answer === 'no' ? note : undefined;
      e.promptResolve(answer);
    } else {
      if (e.prompt.kind === 'handoff') {
        // Kept, so a late answer is not lost and the card is not recreated.
        if (answer === 'done' || answer === 'cant') e.completedHandoff = { message: e.prompt.message, answer };
        e.notes.push(answer === 'done' ? 'The person said they are done.' : 'The person said they can\'t do this step.');
        this.endWindowOverride();
      }
      e.prompt = null;
      this.emitState(sessionId);
    }
    return true;
  }

  /** A download started anywhere (the panel's button, Settings) is the yes every waiting "no browser" card asks for. */
  answerDownloadOffers(): void {
    for (const [sessionId, e] of this.sessions) if (e.prompt?.kind === 'no-browser') this.answerPrompt(sessionId, e.prompt.id, 'download');
  }

  private settlePrompt(sessionId: string, answer: 'cancelled'): void {
    const e = this.sessions.get(sessionId);
    if (!e) return;
    if (e.promptResolve) e.promptResolve(answer);
    else if (e.prompt) {
      // A timed-out hand-off has no resolver left, so restore the window here too.
      if (e.prompt.kind === 'handoff') this.endWindowOverride();
      e.prompt = null;
      this.emitState(sessionId);
    }
  }

  // ── live picture ─────────────────────────────────────────────────────────

  /** Start streaming the conversation's active tab. Hidden means idle: the screen
   *  calls unwatch when the panel closes, and nothing streams without a watcher. */
  watch(sessionId: string): void {
    if (this.watchers.has(sessionId)) return;
    const view = new LiveView(sessionId, (f) => this.emit('frame', f), (msg, err) => this.log('WARN', msg, { error: firstLine(err) }));
    this.watchers.set(sessionId, view);
    const p = this.sessions.get(sessionId)?.active ?? null;
    if (p && this.context) void view.attach(this.context, p);
  }

  unwatch(sessionId: string): void { this.stopWatcher(sessionId); }

  ackFrame(sessionId: string): void { this.watchers.get(sessionId)?.ack(); }

  private stopWatcher(sessionId: string): void {
    const v = this.watchers.get(sessionId);
    if (!v) return;
    this.watchers.delete(sessionId);
    void v.detach();
  }

  private stopAllWatchers(): void {
    for (const v of this.watchers.values()) void v.detach();
  }

  private retargetWatcher(sessionId: string): void {
    const v = this.watchers.get(sessionId);
    if (!v) return;
    const p = this.sessions.get(sessionId)?.active ?? null;
    if (!p || !this.context) { void v.detach(); return; }
    void v.attach(this.context, p);
  }

  /** App quit / host shutdown: close the browser. */
  async dispose(): Promise<void> {
    this.clearBrowserIdle();
    for (const e of this.sessions.values()) this.clearSessionIdle(e);
    await this.stop().catch(() => undefined);
  }
}

/** One conversation's screencast. We ack a frame only after the screen drew it and the gap passed, so a
 *  busy screen slows the stream instead of queueing. */
class LiveView {
  private cdp: CDPSession | null = null;
  private page: Page | null = null;
  private pendingAck: number | null = null;
  private screenReady = true;
  private lastSent = 0;
  private gapTimer: NodeJS.Timeout | null = null;
  private retryTimer: NodeJS.Timeout | null = null;
  private generation = 0;
  private latest: { data: string; w: number; h: number; sx: number; sy: number } | null = null;
  /** Until this time, frames are acked with no gap (the person is using the page). */
  private fastUntil = 0;
  private askedSize = '';
  /** The page size of the newest picture. */
  private size: { width: number; height: number } | null = null;

  constructor(
    private readonly sessionId: string,
    private readonly send: (f: FrameEvent) => void,
    private readonly warn: (msg: string, err: unknown) => void,
  ) {}

  shows(page: Page): boolean { return this.page === page; }
  isOf(size: { width: number; height: number }): boolean { return this.size?.width === size.width && this.size.height === size.height; }
  async restart(ctx: BrowserContext, page: Page): Promise<void> {
    this.page = null;
    await this.attach(ctx, page);
  }

  async attach(ctx: BrowserContext, page: Page, tries = 0): Promise<void> {
    if (this.page === page && this.cdp) return;
    await this.detach();
    const gen = ++this.generation;
    try {
      const cdp = await ctx.newCDPSession(page);
      if (gen !== this.generation) { void cdp.detach().catch(() => undefined); return; }
      this.cdp = cdp;
      this.page = page;
      cdp.on('Page.screencastFrame', (f: { data: string; sessionId: number; metadata: { deviceWidth: number; deviceHeight: number; scrollOffsetX?: number; scrollOffsetY?: number } }) => {
        // WHY: CDP can deliver a queued event after unwatch/retarget detached this view.
        if (gen !== this.generation || this.cdp !== cdp) return;
        this.pendingAck = f.sessionId;
        this.size = { width: f.metadata.deviceWidth, height: f.metadata.deviceHeight };
        this.fitWindow(cdp, page, f.metadata.deviceWidth, f.metadata.deviceHeight);
        const l = { data: f.data, w: f.metadata.deviceWidth, h: f.metadata.deviceHeight, sx: f.metadata.scrollOffsetX ?? 0, sy: f.metadata.scrollOffsetY ?? 0 };
        if (this.screenReady) this.flush(l);
        else this.latest = l;
      });
      await cdp.send('Page.startScreencast', { format: 'jpeg', quality: 60, maxWidth: PICTURE_MAX, maxHeight: PICTURE_MAX, everyNthFrame: 1 });
    } catch (err) {
      if (gen !== this.generation) return;
      const ended = this.detach(); // or the next attach takes this one for a working picture
      const mine = this.generation;
      await ended;
      if (mine !== this.generation) return; // another tab, or nobody watching, since
      // Chrome refuses while a tab changes from one page to the next ("Not attached to an active page").
      if (tries < PICTURE_TRIES && !page.isClosed()) this.retryTimer = setTimeout(() => { void this.attach(ctx, page, tries + 1); }, PICTURE_RETRY_MS);
      else this.warn('Browser: the live picture could not start', err);
    }
  }

  /** A hidden Chrome's picture is its window's content area, not the page: on macOS 87 px of the window go
   *  to a toolbar, so the page's bottom is missing. Only ever grows: every tab shares one window, and two
   *  watched chats sizing it to themselves would resize each other forever. A larger picture has a blank edge. */
  private fitWindow(cdp: CDPSession, page: Page, width: number, height: number): void {
    const want = page.viewportSize?.(); // null for a shown window or My Chrome, which keep their own size
    if (!want || (width >= want.width && height >= want.height)) { this.askedSize = ''; return; }
    const key = `${want.width}x${want.height} ${width}x${height}`;
    if (key === this.askedSize) return;
    this.askedSize = key;
    void cdp.send('Browser.getWindowForTarget')
      .then(({ windowId }) => {
        // The panel may have been resized while the id was on its way: growing to the old size would undo a shrink for good.
        const now = page.viewportSize?.();
        if (now?.width !== want.width || now?.height !== want.height) { this.askedSize = ''; return undefined; }
        return cdp.send('Browser.setContentsSize', { windowId, width: Math.max(width, want.width), height: Math.max(height, want.height) });
      })
      .catch((err) => this.warn('Browser: the window could not be sized to the page', err));
  }

  private flush(l: { data: string; w: number; h: number; sx: number; sy: number }): void {
    this.screenReady = false;
    this.lastSent = Date.now();
    this.send({ sessionId: this.sessionId, data: l.data, width: l.w, height: l.h, scrollX: l.sx, scrollY: l.sy });
  }

  /** The person is using the page: drop the gap now, and for `ms` more. */
  goFast(ms: number): void {
    this.fastUntil = Date.now() + ms;
    // A frame already waiting out the gap is released at once.
    if (this.gapTimer) { clearTimeout(this.gapTimer); this.gapTimer = null; this.sendAck(); }
  }

  private sendAck(): void {
    const id = this.pendingAck;
    this.pendingAck = null;
    if (id !== null && this.cdp) void this.cdp.send('Page.screencastFrameAck', { sessionId: id }).catch(() => undefined);
  }

  ack(): void {
    this.screenReady = true;
    if (this.latest) {
      const l = this.latest; this.latest = null;
      this.flush(l);
      return;
    }
    if (this.gapTimer) return;
    if (Date.now() < this.fastUntil) { this.sendAck(); return; }
    const wait = Math.max(0, MIN_FRAME_GAP_MS - (Date.now() - this.lastSent));
    this.gapTimer = setTimeout(() => {
      this.gapTimer = null;
      this.sendAck();
    }, wait);
    this.gapTimer.unref?.();
  }

  async detach(): Promise<void> {
    this.generation++;
    if (this.retryTimer) { clearTimeout(this.retryTimer); this.retryTimer = null; }
    if (this.gapTimer) { clearTimeout(this.gapTimer); this.gapTimer = null; }
    const cdp = this.cdp;
    this.cdp = null;
    this.page = null;
    this.pendingAck = null;
    this.latest = null;
    this.screenReady = true;
    if (cdp) {
      await cdp.send('Page.stopScreencast').catch(() => undefined);
      await cdp.detach().catch(() => undefined);
    }
  }
}

// ── helpers ────────────────────────────────────────────────────────────────

const CAPTURE_MS = 8_000;
const PICKER_MS = 3_000;

/** A page stuck in its own script must not leave the button waiting for good. */
function within<T>(ms: number, work: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('The page took too long to answer.')), ms);
    work.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/** Runs in the page. */
function isTypingBoxFocused(): boolean {
  let el = document.activeElement;
  while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
  if (el instanceof HTMLInputElement) return !el.readOnly && !el.disabled && !['button', 'checkbox', 'color', 'file', 'image', 'radio', 'range', 'reset', 'submit'].includes(el.type);
  if (el instanceof HTMLTextAreaElement) return !el.readOnly && !el.disabled;
  return el instanceof HTMLElement && el.isContentEditable;
}

/** The frame the person's keys go to, following the focused element down through embedded frames. */
async function focusedFrame(page: Page): Promise<Frame> {
  let frame = page.mainFrame();
  for (let depth = 0; depth < 5; depth++) {
    const focused = await frame.evaluateHandle(() => {
      let el = document.activeElement;
      while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement;
      return el;
    });
    const inner = await focused.asElement()?.contentFrame();
    await focused.dispose();
    if (!inner) break;
    frame = inner;
  }
  return frame;
}

/** Runs INSIDE the page, and only reads. The page's selection is empty while the highlight is in a text
 *  box, so the box's own is read. `guarded` also refuses every box that holds a secret. */
function readPageSelection(guarded: boolean): string {
  const active = document.activeElement as HTMLInputElement | HTMLTextAreaElement | null;
  if (guarded && active && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA')) {
    const secret = active.type === 'password'
      || /password|one-time-code|cc-/i.test(active.getAttribute('autocomplete') ?? '')
      || !['', 'none'].includes((getComputedStyle(active) as unknown as { webkitTextSecurity?: string }).webkitTextSecurity ?? '');
    if (secret) return '';
  }
  if (active && (active.tagName === 'TEXTAREA' || (active.tagName === 'INPUT' && /^(text|search|url|email|tel|number)?$/i.test(active.type)))) {
    const { selectionStart: a, selectionEnd: b } = active;
    if (a != null && b != null && b > a) return active.value.slice(a, b);
  }
  return String(window.getSelection() ?? '');
}

async function runPersonInput(page: Page, ev: BrowserInputEvent): Promise<void> {
  switch (ev.type) {
    case 'click':
      await page.mouse.move(ev.x, ev.y);
      // One down/up carrying the count, like a real double-click — not two clicks.
      await page.mouse.down({ button: ev.button, clickCount: ev.clickCount });
      await page.mouse.up({ button: ev.button, clickCount: ev.clickCount });
      return;
    case 'wheel':
      await page.mouse.move(ev.x, ev.y);
      await page.mouse.wheel(ev.dx, ev.dy);
      return;
    case 'mouse':
      await page.mouse.move(ev.x, ev.y);
      if (ev.action === 'down') await page.mouse.down({ clickCount: ev.clickCount });
      else if (ev.action === 'up') await page.mouse.up({ clickCount: ev.clickCount });
      return;
    case 'key': await page.keyboard.press(ev.key); return;
    case 'text':
      // One character is a key press: inserted text fires no keydown, so Space would not scroll or tick a box
      // and sites' one-letter shortcuts did nothing. (A character no US key makes is still inserted.)
      // eslint-disable-next-line no-control-regex
      if ([...ev.text].length === 1 && !/[\x00-\x1f]/.test(ev.text)) await page.keyboard.type(ev.text);
      else await page.keyboard.insertText(ev.text);
      return;
  }
}

/** Remove a stale profile lock ("SingletonLock" → "<host>-<pid>") left by a crash. A live pid is left
 *  alone: start then fails with a message rather than killing anything. */
export async function clearStaleProfileLock(profileDir: string, platform: NodeJS.Platform, info: (m: string, d?: Record<string, unknown>) => void): Promise<void> {
  if (platform === 'win32') return;
  let target: string;
  try { target = await fs.promises.readlink(path.join(profileDir, 'SingletonLock')); } catch { return; }
  const pid = Number(target.split('-').pop());
  if (!Number.isFinite(pid) || pid <= 0) return;
  try { process.kill(pid, 0); return; } catch { /* not running */ }
  for (const f of ['SingletonLock', 'SingletonSocket', 'SingletonCookie']) {
    await fs.promises.rm(path.join(profileDir, f), { force: true }).catch(() => undefined);
  }
  info('Browser: removed a stale profile lock', { pid });
}

function startFailureMessage(err: unknown): string {
  const m = firstLine(err);
  if (/ProcessSingleton|profile.*in use|SingletonLock/i.test(m)) {
    return 'The browser couldn\'t start because another YouCoded window is already using it. Close the other YouCoded and try again.';
  }
  return `The browser couldn't start: ${m}`;
}

export function firstLine(err: unknown): string {
  const m = err instanceof Error ? err.message : String(err);
  // Playwright errors append a call log after the first line; the first line is the cause.
  return m.split('\n')[0].replace(/^[\w.]+: /, '').slice(0, 300);
}

const titleCache = new WeakMap<Page, string>();

/** Per tab: loading, and whether Back / Forward can go anywhere. */
interface NavInfo { loading: boolean; back: boolean; forward: boolean; crashed?: boolean }
const navInfo = new WeakMap<Page, NavInfo>();
/** The address a tab was opened at to replace a crashed one: crashing there again is not retried. */
const reopenedAfterCrash = new WeakMap<Page, { url: string; at: number }>();
function setNav(p: Page, patch: Partial<NavInfo>): void {
  navInfo.set(p, { loading: false, back: false, forward: false, ...navInfo.get(p), ...patch });
}
/** Ask the page whether its history goes back/forward (the Navigation API;
 *  older pages fall back to "anything in history" for Back). */
async function refreshHistory(p: Page): Promise<void> {
  const h = await p.evaluate(() => {
    const n = (window as unknown as { navigation?: { canGoBack: boolean; canGoForward: boolean } }).navigation;
    return n ? { back: n.canGoBack, forward: n.canGoForward } : { back: history.length > 1, forward: false };
  }).catch(() => null);
  if (h) setNav(p, h);
}

function tabTitle(p: Page): string { return titleCache.get(p) ?? hostOf(p.url()); }

/** Refresh cached titles for a conversation's tabs (after each call). */
export async function refreshTitles(pages: Page[]): Promise<void> {
  await Promise.all(pages.map(async (p) => {
    try { titleCache.set(p, (await p.title()) || hostOf(p.url())); } catch { /* closed */ }
  }));
}

export function hostOf(url: string): string {
  try { return new URL(url).host || url; } catch { return url; }
}

function isReopenable(url: string): boolean { return /^https?:\/\//i.test(url); }

function safeId(id: string): string { return id.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80); }

export function sanitizeFileName(name: string): string {
  // eslint-disable-next-line no-control-regex
  const replaced = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/^\.+/, '_');
  // Linux and macOS cap names at 255 BYTES. Trim by whole characters, keeping the extension.
  const MAX = 200;
  const byteLen = (t: string) => Buffer.byteLength(t);
  if (byteLen(replaced) <= MAX) return replaced || 'download';
  let ext = path.extname(replaced);
  if (byteLen(ext) > 20) ext = ''; // an absurdly long "extension" is really part of the name
  const trim = (t: string, limit: number) => {
    let out = '';
    let bytes = 0;
    for (const ch of t) {
      const n = byteLen(ch);
      if (bytes + n > limit) break;
      out += ch;
      bytes += n;
    }
    return out;
  };
  const cleaned = trim(replaced.slice(0, replaced.length - ext.length), MAX - byteLen(ext)) + ext;
  return cleaned || 'download';
}

// A download's file does not exist until saveAs finishes, so names handed out are held here.
const reservedDownloadPaths = new Set<string>();

export async function uniquePath(dir: string, name: string): Promise<string> {
  await fs.promises.mkdir(dir, { recursive: true });
  const ext = path.extname(name);
  const base = name.slice(0, name.length - ext.length);
  for (let i = 0; i < 1000; i++) {
    const candidate = path.join(dir, i === 0 ? name : `${base} (${i})${ext}`);
    if (reservedDownloadPaths.has(candidate)) continue;
    try { await fs.promises.access(candidate); } catch { // benign: access throwing means the name is free
      // WHY: re-check and reserve with no await in between, so a second caller can't take the same name.
      if (reservedDownloadPaths.has(candidate)) continue;
      reservedDownloadPaths.add(candidate);
      return candidate;
    }
  }
  const fallback = path.join(dir, `${base}-${Date.now()}${ext}`);
  reservedDownloadPaths.add(fallback);
  return fallback;
}

function delay(ms: number): Promise<void> { return new Promise((r) => setTimeout(r, ms)); }
