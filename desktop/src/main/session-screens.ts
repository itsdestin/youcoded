// Main keeps a headless xterm per Claude Code session, so a phone with no computer window gets the same
// readings: "may be stuck", question cards, and whether a pop-up holds the keyboard (which gates chat sends and
// automated writes). Results leave through SessionLiveFacts.
//
// The terminal lives from the session's first byte to its end: seeding mid-stream leaves stale rows, and
// a dialog cannot be guessed from bytes. Electron-free and injected for tests.
import { Terminal } from '@xterm/headless';
import { applyClaudeCodeWidths } from '../shared/terminal-widths';
import type { SessionRecords } from './session-record';
import type { SessionLiveFacts } from './session-live';
import { lineRuns, MAX_SCREEN_COLS, MAX_SCREEN_LINES, type LineLike, type WatchScreen } from '../shared/watch-screen';
import { screenTextOf, visibleScreenTextOf, type ScreenBuffer } from '../shared/terminal-screen-text';
import { StuckTracker, STUCK_TICK_MS, STUCK_TAIL_ROWS } from '../shared/stuck-tracker';
import { PromptCardReader } from '../shared/prompt-card-reader';
import { readBoxDraft, readInputFocus, inputIsBlocked, type InputBlock } from '../shared/cc-input-focus';
import { parseInkSelect, HELD_MESSAGE_TITLE, TRUST_PROMPT_TITLE } from '../shared/ink-select-parser';

/** The checks read at most 40 rows, so 60 is plenty (1,000 cost 4x the memory). */
const SCREEN_SCROLLBACK_ROWS = 60;
/** A menu is human-speed, so scan at most this often. */
const SCAN_MS = 100;
/** The size a terminal has until a window reports its real one. */
const DEFAULT_COLS = 80;
const DEFAULT_ROWS = 24;

/** The slice of an xterm terminal this uses (so a test can pass a fake). */
export interface ScreenTerminal {
  readonly rows: number;
  readonly buffer: { readonly active: ScreenBuffer };
  write(data: string, callback?: () => void): void;
  resize(cols: number, rows: number): void;
  dispose(): void;
}

export interface SessionScreensDeps {
  records: Pick<SessionRecords, 'screenNeed'>;
  live: Pick<SessionLiveFacts, 'attention' | 'showPrompt' | 'dismissPrompt' | 'inputBlock' | 'restatePrompts'>;
  /** A Claude Code session (not native, not a shell)? */
  isClaude(sessionId: string): boolean;
  /** The terminal's current size, when main knows it. */
  size?(sessionId: string): { cols: number; rows: number } | null;
  /** Told when the computer's reading of "stuck" changes (so the status relay and the tray follow). */
  onAttention?(sessionId: string, state: 'ok' | 'stuck'): void;
  /** Told when a pop-up starts or stops holding the session's keyboard (the session manager gates its own automated writes on it). */
  onInputBlocked?(sessionId: string, blocked: boolean): void;
  /** A message could be typed now, or the screen changed and it might: the receiver checks queueInputSafe itself. */
  onQueueInputReady?(sessionId: string): void;
  now?: () => number;
  /** Timers are injectable so a test does not wait seconds. */
  setTimer?(fn: () => void, ms: number): unknown;
  clearTimer?(handle: unknown): void;
  setRepeat?(fn: () => void, ms: number): unknown;
  clearRepeat?(handle: unknown): void;
  /** The terminal factory; the real one is @xterm/headless. */
  createTerminal?(cols: number, rows: number): ScreenTerminal;
  /** Your titles for Claude Code session codes, for the held-message card (main/peer-sessions.ts createPeerTitleCache). */
  peerTitles?: { get(code: string): string | undefined; warm(): void };
}

/** How often an open card is said again. */
const CARD_RESTATE_MS = 3000;

interface PerSession {
  term: ScreenTerminal | null;
  /** Writes handed to THIS terminal that have not finished parsing (reset with each new terminal, so a late callback of a disposed one cannot touch it). */
  pending: number;
  scanTimer: unknown | null;
  /** The stuck check, while its gate is open. */
  tracker: StuckTracker | null;
  tickTimer: unknown | null;
  cardTimer: unknown | null;
  tickWhenReady: boolean;
  /** What the computer last said about "stuck" for this session. */
  stuckShown: boolean;
  /** Reads this terminal's menus into cards. */
  reader: PromptCardReader | null;
  /** The card whose menu was answered by navigation (an Enter went into the terminal while it was up). */
  answeredId: string | null;
  /** Live asks: when the last one closed (the post-permission cooldown) and whether one was open at the last look. */
  lastAskClearedAt: number;
  wasAsking: boolean;
  /** What the computer last said holds this session's keyboard (null = the message box), as a key so a redraw of the same pop-up says nothing. */
  inputKey: string;
  /** Bumped whenever the screen MAY have changed (a write handed over, a write parsed, a resize, a new terminal). */
  screenGen: number;
  /** The last visible-screen read, valid while `screenGen` still matches it. */
  screenCache: { gen: number; text: string } | null;
  /** The screen text the keyboard verdict was last worked out from (the same text gives the same verdict). */
  focusScreen: string | null;
  /** An ask or permission card held queue input at the last refresh (its closing edge wakes the queue). */
  queueHeldByRecord: boolean;
}

const fresh = (): PerSession => ({
  term: null, pending: 0, scanTimer: null, tracker: null, tickTimer: null, cardTimer: null, tickWhenReady: false,
  stuckShown: false, reader: null, answeredId: null, lastAskClearedAt: 0, wasAsking: false, inputKey: '',
  screenGen: 0, screenCache: null, focusScreen: null, queueHeldByRecord: false,
});

/** Why queue automation may not type into a session (SessionScreens.queueInputBlock). */
export type QueueInputBlock = 'no-terminal' | 'updating' | 'question' | 'screen';

/** What a key pressed now would reach (another device's key presses are judged by it). */
export type KeyTarget = 'no-screen' | 'question' | 'menu' | 'box' | 'other';

/** A menu that approves something, told by its shape: the screen can draw it before the hook that reports the question
 *  arrives, and some (a new MCP server, a message from another chat) never say yes or no. Measured: tests/approval-screens.test.ts. */
export function isApprovalMenu(screen: string): boolean {
  // Claude Code's own words under a dialog whose Escape refuses something; also covers the checklist, which parses as no menu.
  if (screen.split('\n').filter((l) => l.trim()).slice(-3).some((l) => /esc to reject/i.test(l))) return true;
  const menu = parseInkSelect(screen);
  // a question drawn behind a half-typed message, and a dialog still being drawn, parse as no menu
  if (screen.includes('Send or clear your message to answer')) return true;
  if (!menu) return screen.split('\n').filter((l) => l.trim()).slice(-8).some((l) => { const row = /^\s*(?:❯\s*(?:\d+\.\s*)?|\d+\.\s+)(.*)$/.exec(l); return !!row && CONSENT_OPTION.test(row[1].trim()); });
  if (menu.title === HELD_MESSAGE_TITLE || CONSENT_TITLES.has(menu.title)) return true;
  return menu.options.some((o) => CONSENT_OPTION.test(o));
}

/** WHY "no" needs a comma or the end: the rewind menu lists "No code changes". */
const CONSENT_OPTION = /^(yes\b|no(,|$)|i accept\b|use this\b|allow\b|trust\b|accept\b|approve\b|deny\b|deliver\b|reject\b|continue without\b|don['’]t (allow|trust|use)\b)/i;
const CONSENT_TITLES: ReadonlySet<string> = new Set([TRUST_PROMPT_TITLE, 'Security notes', 'Allow External Imports?', 'New MCP Server Found', 'Skip Permissions Warning', 'Enable auto mode?']);

export class SessionScreens {
  private readonly per = new Map<string, PerSession>();
  private readonly now: () => number;
  private readonly sizes = new Map<string, { cols: number; rows: number }>();
  private readonly queueWaiters = new Map<string, Set<() => void>>();
  waitForQueueInputSafe(sessionId: string, deadline: number): Promise<boolean> {
    if (this.queueInputSafe(sessionId)) return Promise.resolve(true);
    if (!this.per.get(sessionId)?.term || Date.now() >= deadline) return Promise.resolve(false);
    const set = this.queueWaiters.get(sessionId) ?? new Set<() => void>();
    if (set.size >= 8) return Promise.resolve(false); this.queueWaiters.set(sessionId,set);
    return new Promise(resolve => {
      const finish = (safe: boolean) => { clearTimeout(timer); set.delete(check); if(!set.size)this.queueWaiters.delete(sessionId); resolve(safe); };
      const check = () => { if(!this.per.get(sessionId)?.term)finish(false); else if(this.queueInputSafe(sessionId))finish(true); };
      const timer = setTimeout(()=>finish(false),Math.max(1,Math.min(15000,deadline-Date.now()))); set.add(check);
    });
  }

  constructor(private readonly deps: SessionScreensDeps) {
    this.now = deps.now ?? Date.now;
  }

  private setTimer(fn: () => void, ms: number): unknown {
    if (this.deps.setTimer) return this.deps.setTimer(fn, ms);
    const t = setTimeout(fn, ms);
    t.unref?.();
    return t;
  }
  private clearTimer(h: unknown): void {
    if (h === null || h === undefined) return;
    if (this.deps.clearTimer) this.deps.clearTimer(h); else clearTimeout(h as NodeJS.Timeout);
  }
  private setRepeat(fn: () => void, ms: number): unknown {
    if (this.deps.setRepeat) return this.deps.setRepeat(fn, ms);
    const t = setInterval(fn, ms);
    t.unref?.();
    return t;
  }
  private clearRepeat(h: unknown): void {
    if (h === null || h === undefined) return;
    if (this.deps.clearRepeat) this.deps.clearRepeat(h); else clearInterval(h as NodeJS.Timeout);
  }

  private state(sessionId: string): PerSession {
    let s = this.per.get(sessionId);
    if (!s) { s = fresh(); this.per.set(sessionId, s); }
    return s;
  }

  /** How many terminals exist right now (the idle test and the memory number read this). */
  terminalCount(): number {
    let n = 0;
    for (const s of this.per.values()) if (s.term) n++;
    return n;
  }
  hasTerminal(sessionId: string): boolean { return !!this.per.get(sessionId)?.term; }
  /** Destin, watching deck W-13: full parity. The visible screen as text, for the menu drivers a peer's answer runs HERE (mesh-prompt-answer.ts): the same text the card reader works from. */
  visibleScreen(sessionId: string): string | null { const s = this.per.get(sessionId); return s ? this.readScreen(s) : null; }
  private readonly updateWaiters = new Map<string, Set<() => void>>();
  /** The terminal as drawn, history included, for the look-only view on another device. null = no terminal here. */
  styledScreen(sessionId: string): (WatchScreen & { gen: number }) | null {
    const s = this.per.get(sessionId);
    const term = s?.term as unknown as { cols?: number; buffer: { active: { length: number; getLine(y: number): LineLike | undefined } } } | null | undefined;
    if (!s || !term?.cols) return null;
    const buffer = term.buffer.active; const cols = Math.min(term.cols, MAX_SCREEN_COLS);
    const lines = [];
    for (let y = Math.max(0, buffer.length - MAX_SCREEN_LINES); y < buffer.length; y++) lines.push(lineRuns(buffer.getLine(y), cols));
    // blank rows under the last written one are not part of the picture
    while (lines.length && lines[lines.length - 1].length === 0) lines.pop();
    return { gen: s.screenGen, cols, lines };
  }
  /** Resolves on the next change to this session's screen, or after `ms`, whichever comes first (what the window's own driver waits on between keystrokes). */
  nextUpdate(sessionId: string, ms: number): Promise<void> {
    return new Promise((resolve) => {
      const set = this.updateWaiters.get(sessionId) ?? new Set<() => void>(); this.updateWaiters.set(sessionId, set);
      const done = (): void => { clearTimeout(timer); set.delete(done); if (!set.size) this.updateWaiters.delete(sessionId); resolve(); };
      const timer = setTimeout(done, ms); set.add(done);
    });
  }
  /** What is typed in the message box right now ('' = nothing, null = unreadable): a command typed for another device must not be appended to it (watching deck W-13). */
  boxDraft(sessionId: string): string | null { const s = this.per.get(sessionId); return s ? readBoxDraft(this.readScreen(s)) : null; }

  /** The session's visible screen as the computer reads it (the workflow Stop driver checks every key against it). */
  screenText(sessionId: string): string | null {
    const s = this.per.get(sessionId);
    return s ? this.readScreen(s) : null;
  }
  /** Resolves once everything this session has printed so far is on the screen read. */
  flush(sessionId: string): Promise<void> {
    const term = this.per.get(sessionId)?.term;
    return term ? new Promise((resolve) => term.write('', resolve)) : Promise.resolve();
  }
  /** Output handed to the screen that it has not read yet. */
  unread(sessionId: string): boolean { return (this.per.get(sessionId)?.pending ?? 0) > 0; }
  keyTarget(sessionId: string): KeyTarget {
    const s = this.per.get(sessionId); const need = this.deps.records.screenNeed(sessionId);
    if (!s?.term || !need) return 'no-screen';
    // every open question, whoever asked and whether or not its hook is still waiting: it is answered on its card
    if (need.permissionCard || need.holdsMessageBox) return 'question';
    const screen = this.readScreen(s);
    if (!screen) return 'no-screen';
    const focus = readInputFocus(screen).kind;
    if (focus === 'popup') return isApprovalMenu(screen) ? 'question' : 'menu';
    return focus === 'message-box' ? 'box' : focus === 'unknown' ? 'no-screen' : 'other';
  }
  /** Queue automation needs positive parsed ownership; a missing/unknown reading is NEVER safe. */
  queueInputSafe(sessionId: string): boolean { return this.queueInputBlock(sessionId) === null; }

  /**
   * Why queue automation may not type into this session right now, or null. The reason only explains why a
   * message waits (Send now); every non-null one refuses alike.
   *  - 'no-terminal' / 'updating': no reading yet, or bytes still being parsed (both pass on their own);
   *  - 'question': the conversation's own question, a password ask, or a card for a terminal menu;
   *  - 'screen': something other than the message box (pop-up, history search, agents view).
   * A helper agent's question is NOT a reason (record `holdsMessageBox`): it never takes the box, and the
   * screen reading still refuses if Claude Code drew it over the box.
   */
  queueInputBlock(sessionId: string): QueueInputBlock | null {
    const s = this.per.get(sessionId); const need = this.deps.records.screenNeed(sessionId);
    if (!s?.term || !need) return 'no-terminal';
    if (s.pending > 0) return 'updating';
    if (need.holdsMessageBox || s.reader?.shownCardId) return 'question';
    // Read the current screen now: a cached verdict can predate a newly parsed pop-up.
    return readInputFocus(this.readScreen(s)).kind === 'message-box' ? null : 'screen';
  }

  // ------------------------------------------------------------------------------------------------------------------------------------
  // Feeding
  // ------------------------------------------------------------------------------------------------------------------------------------

  /** One chunk of a session's terminal output, fed to the session's terminal (made here if the session has none yet). */
  noteOutput(sessionId: string, data: string): void {
    if (!data || !this.deps.isClaude(sessionId)) return;
    let s = this.per.get(sessionId);
    if (!s?.term) {
      if (!this.deps.records.screenNeed(sessionId)) return; // no record: the session is over
      s = this.state(sessionId);
      this.ensure(sessionId, s);
    }
    this.write(sessionId, s, data);
  }

  private write(sessionId: string, s: PerSession, data: string): void {
    const term = s.term;
    if (!term) return;
    s.pending++;
    s.screenGen++;
    term.write(data, () => {
      // A callback from a terminal that has since been disposed (the session record was recreated) must not touch the one that replaced it.
      if (s.term !== term) return;
      s.screenGen++;
      s.pending--;
      if (s.pending > 0) return;
      if (s.tickWhenReady) { s.tickWhenReady = false; this.tick(sessionId); }
      for (const notify of [...(this.queueWaiters.get(sessionId) ?? [])]) notify();
      for (const wake of [...(this.updateWaiters.get(sessionId) ?? [])]) wake();
      // No safety check here: the receiver makes it, and only when a message could move (reading the screen per chunk is not free).
      this.deps.onQueueInputReady?.(sessionId);
    });
    this.scheduleScan(sessionId, s);
  }

  /** A window changed the terminal's size: the headless copy follows (it lays text out at the same width). */
  noteResize(sessionId: string, cols: number, rows: number): void {
    if (!Number.isInteger(cols) || !Number.isInteger(rows) || cols < 2 || rows < 1 || cols > 1000 || rows > 1000) return;
    this.sizes.set(sessionId, { cols, rows });
    const s = this.per.get(sessionId);
    if (s?.term) { s.screenGen++; try { s.term.resize(cols, rows); } catch { /* disposed */ } }
  }

  /** Something was typed into the session's terminal. An Enter while a navigated card is up is its answer (see the reissue rule). */
  noteInput(sessionId: string, text: string): void {
    const s = this.per.get(sessionId);
    if (!s?.reader?.shownNavigatedCard) return;
    if (typeof text === 'string' && text.includes('\r')) s.answeredId = s.reader.shownCardId;
  }

  // ------------------------------------------------------------------------------------------------------------------------------------
  // Lifetime
  // ------------------------------------------------------------------------------------------------------------------------------------

  /** Make this session's terminal if it has none. It lives until the session ends. */
  private ensure(sessionId: string, s: PerSession): void {
    if (s.term) return;
    const size = this.deps.size?.(sessionId) ?? this.sizes.get(sessionId) ?? { cols: DEFAULT_COLS, rows: DEFAULT_ROWS };
    s.term = this.deps.createTerminal ? this.deps.createTerminal(size.cols, size.rows) : realTerminal(size.cols, size.rows);
    s.pending = 0;
    s.screenGen++; s.screenCache = null; s.focusScreen = null;
    s.reader = new PromptCardReader({
      readScreen: () => this.readScreen(s),
      need: () => { const n = this.deps.records.screenNeed(sessionId); return n ? { asking: n.asking, started: n.started, permissionCard: n.permissionCard } : null; },
      askClearedAt: () => s.lastAskClearedAt,
      isAnswered: (id) => s.answeredId === id,
      show: (card) => this.deps.live.showPrompt(sessionId, card),
      dismiss: (id) => { s.answeredId = null; this.deps.live.dismissPrompt(sessionId, id); },
      now: this.now,
      setTimer: (fn, ms) => this.setTimer(fn, ms),
      clearTimer: (h) => this.clearTimer(h),
      ...(this.deps.peerTitles ? { peerTitle: (code: string) => this.deps.peerTitles!.get(code), warmPeerTitles: () => this.deps.peerTitles!.warm() } : {}),
    });
  }

  private dispose(sessionId: string, s: PerSession): void {
    this.clearTimer(s.scanTimer); s.scanTimer = null;
    s.reader?.dispose(); s.reader = null; s.answeredId = null;
    this.stopTicks(sessionId, s);
    this.clearRepeat(s.cardTimer); s.cardTimer = null;
    const t = s.term;
    s.term = null; s.tracker = null; s.pending = 0; s.tickWhenReady = false;
    s.screenGen++; s.screenCache = null; s.focusScreen = null;
    try { t?.dispose(); } catch { /* already gone */ }
  }

  /** The session is over (or the app is closing): its terminal goes. */
  forget(sessionId: string): void {
    const s = this.per.get(sessionId);
    if (s) { this.dispose(sessionId, s); this.per.delete(sessionId); }
    this.sizes.delete(sessionId);
    for(const notify of [...(this.queueWaiters.get(sessionId) ?? [])])notify();
    // WHY: a menu driver waiting on this chat's next screen change must not sit out its timer after the chat ended; waking it also removes its entry (each waiter deletes itself)
    for (const wake of [...(this.updateWaiters.get(sessionId) ?? [])]) wake();
  }

  /** Quit teardown. */
  stop(): void { for (const id of [...this.per.keys()]) this.forget(id); }

  /**
   * What the record says a session needs has changed (SessionRecords.onScreenNeedChange): a session began, a turn began or ended, a tool started or
   * finished, an ask opened or closed, Claude Code started, a card opened or closed. Makes sure the session has its terminal and decides whether the
   * stuck check runs.
   */
  refresh(sessionId: string): void {
    const need = this.deps.records.screenNeed(sessionId);
    if (!need || !this.deps.isClaude(sessionId)) { this.forget(sessionId); return; }
    const s = this.state(sessionId);
    this.ensure(sessionId, s);

    // The post-permission cooldown: remember when the last live ask closed.
    if (s.wasAsking && !need.asking) s.lastAskClearedAt = this.now();
    s.wasAsking = need.asking;
    this.scheduleScan(sessionId, s);

    // The stuck check runs only while the turn is "thinking": nothing running, nothing waiting on the person (the window's gate, unchanged).
    const gate = need.working && !need.toolRunning && !need.asking;
    if (gate && s.tickTimer === null) this.startTicks(sessionId, s);
    else if (!gate && s.tickTimer !== null) this.stopTicks(sessionId, s);
    else if (!gate && s.stuckShown) this.clearStuck(sessionId, s);
    // WHY repeated: a card stands for a question that is still open. A screen that missed its one event (a chat moving, a reload) must still get it.
    if (need.cards > 0 && s.cardTimer === null) s.cardTimer = this.setRepeat(() => this.deps.live.restatePrompts(sessionId), CARD_RESTATE_MS);
    else if (need.cards === 0 && s.cardTimer !== null) { this.clearRepeat(s.cardTimer); s.cardTimer = null; }
    // A card closing can make input safe with no new output, so wake the queue on that edge.
    const held = need.holdsMessageBox;
    if (s.queueHeldByRecord && !held && this.queueInputSafe(sessionId)) this.deps.onQueueInputReady?.(sessionId);
    s.queueHeldByRecord = held;
  }

  // ------------------------------------------------------------------------------------------------------------------------------------
  // The stuck check
  // ------------------------------------------------------------------------------------------------------------------------------------

  private startTicks(sessionId: string, s: PerSession): void {
    s.tracker = new StuckTracker(this.now());
    s.tickTimer = this.setRepeat(() => this.tick(sessionId), STUCK_TICK_MS);
    // Once immediately, so a short-lived stuck state surfaces inside a second (after the seed has been parsed).
    if (s.pending > 0) s.tickWhenReady = true; else this.tick(sessionId);
  }

  private stopTicks(sessionId: string, s: PerSession): void {
    this.clearRepeat(s.tickTimer); s.tickTimer = null; s.tracker = null; s.tickWhenReady = false;
    if (s.stuckShown) this.clearStuck(sessionId, s);
  }

  /** The turn ended or something explains the quiet: take back "stuck" so no screen keeps a stale banner. */
  private clearStuck(sessionId: string, s: PerSession): void {
    s.stuckShown = false;
    this.deps.live.attention(sessionId, 'ok');
    this.deps.onAttention?.(sessionId, 'ok');
  }

  private tick(sessionId: string): void {
    const s = this.per.get(sessionId);
    if (!s?.term || !s.tracker) return;
    let text: string;
    try { text = screenTextOf(s.term.buffer.active, STUCK_TAIL_ROWS); } catch { return; }
    const { state, show } = s.tracker.tick(text.split('\n'), this.now());
    const stuck = state === 'stuck';
    if (show && stuck !== s.stuckShown) {
      s.stuckShown = stuck;
      this.deps.live.attention(sessionId, state);
      this.deps.onAttention?.(sessionId, state);
    }
  }

  // ------------------------------------------------------------------------------------------------------------------------------------
  // Cards
  // ------------------------------------------------------------------------------------------------------------------------------------

  private scheduleScan(sessionId: string, s: PerSession): void {
    if (s.scanTimer !== null) return;
    s.scanTimer = this.setTimer(() => { s.scanTimer = null; this.scan(sessionId); }, SCAN_MS);
  }

  private scan(sessionId: string): void {
    const s = this.per.get(sessionId);
    if (!s) return;
    s.reader?.scan();
    this.scanInputFocus(sessionId, s);
  }

  /**
   * Visible screen text, read once per `screenGen`. While a write is still parsing the buffer can advance
   * unnoticed, so that read is kept only until the current task ends.
   */
  private readScreen(s: PerSession): string | null {
    if (!s.term) return null;
    const gen = s.screenGen;
    if (s.screenCache && s.screenCache.gen === gen) return s.screenCache.text;
    let text: string;
    try { text = visibleScreenTextOf(s.term.buffer.active, s.term.rows); } catch { return null; }
    const entry = { gen, text };
    s.screenCache = entry;
    if (s.pending > 0) queueMicrotask(() => { if (s.screenCache === entry) s.screenCache = null; });
    return text;
  }

  /** Does something else hold the keyboard? Published on change; no readable screen is no verdict (assume the box). */
  private scanInputFocus(sessionId: string, s: PerSession): void {
    if (!s.term) return;
    const screen = this.readScreen(s);
    if (screen === null) return;
    // The verdict depends on the text alone, so skip identical text.
    if (screen === s.focusScreen) return;
    s.focusScreen = screen;
    const focus = readInputFocus(screen);
    const block: InputBlock | null = inputIsBlocked(focus) ? (focus as InputBlock) : null;
    const key = block ? (block.kind === 'other-view' ? `other-view:${block.view}` : 'popup') : '';
    if (key === s.inputKey) return;
    s.inputKey = key;
    this.deps.live.inputBlock(sessionId, block);
    this.deps.onInputBlocked?.(sessionId, block !== null);
  }
}

/** @xterm/headless with the window's width table: with Unicode 11 alone a joined emoji garbles the copy and
 *  the queue holds every message. */
function realTerminal(cols: number, rows: number): ScreenTerminal {
  const term = new Terminal({ cols, rows, scrollback: SCREEN_SCROLLBACK_ROWS, allowProposedApi: true });
  applyClaudeCodeWidths(term);
  return term as unknown as ScreenTerminal;
}
