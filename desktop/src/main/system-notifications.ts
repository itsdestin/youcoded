// Computer alerts when a chat finishes replying or needs the person. Decides only; drawing and window focus are
// system-notifications-desktop.ts. Electron-free, with injected timers, so the rules are testable.
//
// WHY the alert holds the chat's name and fixed words only: a lock screen or a shared screen must never show
// message text, a command or a file name.
import type { AlertPrefs, AlertSettings, AlertTestResult } from '../shared/alert-types';
import type { SessionSummary } from '../shared/session-summary-types';

/** Alerts that land within this long are shown as ONE. Long enough for several chats stopping together, and for a
 *  card that is answered automatically to disappear before anything is shown. */
export const ALERT_BATCH_MS = 1_000;
/** How long "Send a test" waits to hear the system refuse it. */
const TEST_WAIT_MS = 1_500;
const NAMES_LISTED = 3;

/** 'card' = halted on the person (from the session record); the others come from reply-attention.ts. */
export type AlertKind = 'card' | 'question' | 'reply' | 'note';

export interface AlertSpec {
  title: string;
  body: string;
  onClick(): void;
  onShown(): void;
  onFailed(error: string): void;
}
export interface ShownAlert { close(): void }

export interface SystemNotificationsDeps {
  supported(): boolean;
  show(spec: AlertSpec): ShownAlert;
  /** The saved switches, or anything at all (missing and damaged files mean the defaults). */
  load(): Promise<unknown>;
  save(prefs: AlertPrefs): Promise<void>;
  /** null = not a chat of the person's (a helper, or one that has ended): never alerts. */
  nameOf(sessionId: string): string | null;
  summary(sessionId: string): Pick<SessionSummary, 'alerts' | 'awaitingCount' | 'attention'> | null;
  /** YouCoded is the focused app AND this chat is on screen. */
  onScreen(sessionId: string): boolean;
  /** Bring YouCoded forward showing this chat. */
  open(sessionId: string): void;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

const DEFAULTS: AlertPrefs = { replyFinished: true, waiting: true };

function readPrefs(v: unknown): AlertPrefs {
  const o = (v && typeof v === 'object' ? v : {}) as Partial<AlertPrefs>;
  return {
    replyFinished: typeof o.replyFinished === 'boolean' ? o.replyFinished : DEFAULTS.replyFinished,
    waiting: typeof o.waiting === 'boolean' ? o.waiting : DEFAULTS.waiting,
  };
}

const waitsOnPerson = (kind: AlertKind): boolean => kind === 'card' || kind === 'question';

/** The words of one alert covering these chats. */
export function alertText(items: ReadonlyArray<{ name: string; kind: AlertKind }>): { title: string; body: string } {
  if (items.length === 1) {
    const [{ name, kind }] = items;
    return { title: name, body: waitsOnPerson(kind) ? 'Waiting for you' : kind === 'note' ? 'Has an update for you' : 'Reply finished' };
  }
  const n = items.length;
  const title = items.every((i) => waitsOnPerson(i.kind)) ? `${n} chats are waiting for you`
    : items.every((i) => i.kind === 'reply') ? `${n} replies finished`
      : `${n} chats have news`;
  const names = items.slice(0, NAMES_LISTED).map((i) => i.name).join(', ');
  return { title, body: n > NAMES_LISTED ? `${names} and ${n - NAMES_LISTED} more` : names };
}

/** One alert on the desktop, and the chats it speaks for that have not been dealt with. */
interface Live { handle: ShownAlert; chats: Set<string> }

export class SystemNotifications {
  private prefs: AlertPrefs = { ...DEFAULTS };
  private readonly pending = new Map<string, AlertKind>();
  /** Also keeps the Notification objects alive, or their click handler is collected with them. */
  private readonly live = new Map<string, Live & { kind: AlertKind }>();
  /** How many cards each chat had raised when last looked at. */
  private readonly cards = new Map<string, number>();
  private timer: unknown;
  private failure: string | undefined;
  private loading: Promise<void> | null = null;
  private changed = false;
  private saving: Promise<void> = Promise.resolve();
  private testAlert: ShownAlert | null = null;

  constructor(private readonly deps: SystemNotificationsDeps) {}

  start(): Promise<void> {
    this.loading ??= this.deps.load().then(
      (saved) => { if (!this.changed) this.prefs = readPrefs(saved); },
      () => { /* benign: no saved file yet, or a damaged one: the defaults stand */ },
    );
    return this.loading;
  }

  async settings(): Promise<AlertSettings> {
    await this.start();
    return { ...this.prefs, supported: this.deps.supported(), ...(this.failure ? { failure: this.failure } : {}) };
  }

  async set(patch: Partial<AlertPrefs>): Promise<AlertSettings> {
    await this.start();
    const before = this.prefs;
    const next = readPrefs({ ...before, ...patch });
    this.prefs = next;
    this.changed = true;
    // Chained: two quick switches must not land on disk in the wrong order.
    const write = this.saving.then(() => this.deps.save(next));
    this.saving = write.catch(() => { /* benign: this caller gets the failure below; the next write must still run */ });
    try { await write; } catch (e) {
      if (this.prefs === next) this.prefs = before;
      throw e;
    }
    return this.settings();
  }

  /** A session's summary changed: a new card means somebody is wanted. */
  summaryChanged(sessionId: string): void {
    const s = this.deps.summary(sessionId);
    if (!s) return;
    const alerts = s.alerts ?? 0;
    const was = this.cards.get(sessionId) ?? 0;
    this.cards.set(sessionId, alerts);
    const waiting = s.awaitingCount > 0 || s.attention === 'stalled';
    if (!waiting) {
      // Answered: take its alert down.
      if (this.pending.get(sessionId) === 'card') this.pending.delete(sessionId);
      if (this.live.get(sessionId)?.kind === 'card') this.drop(sessionId);
      return;
    }
    if (alerts > was) this.queue(sessionId, 'card');
  }

  /** reply-attention.ts: a reply finished, or the assistant said something of its own. */
  chatEvent(sessionId: string, kind: 'reply' | 'note' | 'question'): void {
    // A card already queued says more than "finished".
    if (this.pending.get(sessionId) === 'card') return;
    this.queue(sessionId, kind);
  }

  /** The person may be looking now (a window was focused, or shows another chat). */
  recheck(): void {
    for (const id of [...this.live.keys()]) if (this.deps.onScreen(id)) this.drop(id);
  }

  forget(sessionId: string): void {
    this.pending.delete(sessionId);
    this.cards.delete(sessionId);
    this.drop(sessionId);
  }

  async test(): Promise<AlertTestResult> {
    if (!this.deps.supported()) return { ok: false, error: 'This computer cannot show alerts.' };
    return new Promise((resolve) => {
      let done = false;
      const finish = (result: AlertTestResult) => {
        if (done) return;
        done = true;
        this.failure = result.error;
        resolve(result);
      };
      try {
        this.testAlert?.close();
        this.testAlert = this.deps.show({
          title: 'YouCoded', body: 'This is a test alert', onClick: () => {},
          onShown: () => finish({ ok: true }),
          onFailed: (error) => finish({ ok: false, error }),
        });
      } catch (e) { finish({ ok: false, error: String((e as Error)?.message ?? e) }); }
      // Linux reports neither: silence is taken as sent.
      (this.deps.setTimer ?? setTimeout)(() => finish({ ok: true }), TEST_WAIT_MS);
    });
  }

  stop(): void {
    this.cancelTimer();
    this.pending.clear();
    for (const id of [...this.live.keys()]) this.drop(id);
    this.testAlert?.close();
  }

  // ── internals ──────────────────────────────────────────────────────────────

  private wanted(kind: AlertKind): boolean { return waitsOnPerson(kind) ? this.prefs.waiting : this.prefs.replyFinished; }

  private queue(sessionId: string, kind: AlertKind): void {
    if (!this.wanted(kind) || this.deps.onScreen(sessionId)) return;
    this.pending.set(sessionId, kind);
    // Never re-armed, so a steady stream of chats cannot postpone the alert for ever.
    this.timer ??= (this.deps.setTimer ?? ((fn: () => void, ms: number) => { const t = setTimeout(fn, ms); t.unref?.(); return t; }))(() => this.flush(), ALERT_BATCH_MS);
  }

  private cancelTimer(): void {
    if (this.timer !== undefined) (this.deps.clearTimer ?? ((h: unknown) => clearTimeout(h as NodeJS.Timeout)))(this.timer);
    this.timer = undefined;
  }

  private flush(): void {
    this.timer = undefined;
    const items: { id: string; name: string; kind: AlertKind }[] = [];
    for (const [id, kind] of this.pending) {
      // Asked again: the switch, the chat and the person may all have moved while it waited.
      const name = this.deps.nameOf(id);
      if (name !== null && this.wanted(kind) && !this.deps.onScreen(id)) items.push({ id, name, kind });
    }
    this.pending.clear();
    if (!items.length || !this.deps.supported()) return;
    // One click, one chat: the first that waits on the person, else the first.
    const target = (items.find((i) => waitsOnPerson(i.kind)) ?? items[0]).id;
    for (const i of items) this.drop(i.id); // a chat's newer alert replaces its older one
    let handle: ShownAlert;
    try {
      handle = this.deps.show({
        ...alertText(items),
        onClick: () => { this.deps.open(target); },
        onShown: () => { this.failure = undefined; },
        onFailed: (error) => { this.failure = error; },
      });
    } catch (e) { this.failure = String((e as Error)?.message ?? e); return; }
    const chats = new Set(items.map((i) => i.id));
    for (const i of items) this.live.set(i.id, { handle, chats, kind: i.kind });
  }

  /** This chat is dealt with; the alert goes once no chat is left in it. */
  private drop(sessionId: string): void {
    const entry = this.live.get(sessionId);
    if (!entry) return;
    this.live.delete(sessionId);
    entry.chats.delete(sessionId);
    if (entry.chats.size === 0) { try { entry.handle.close(); } catch { /* benign: the system already took it down */ } }
  }
}
