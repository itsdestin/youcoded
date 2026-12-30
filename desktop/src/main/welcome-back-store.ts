// The chats open in this run, so that the chats open at quit open again at the next launch (reopen-open-chats.ts)
// (<userData>/welcome-back.json). Per-install and deliberately not synced. fs is injected for tests.
import type { SessionProvider } from '../shared/types';
import path from 'path';
import { isRecord, keepDamagedCopy, parseStoreText } from './store-file';
import { log } from './logger';

/** `shell` sessions have no conversation id. */
export type WelcomeBackProvider = Exclude<SessionProvider, 'shell'>;

interface WelcomeBackEntry {
  conversationId: string;
  // The chat's folder, to start it again in.
  cwd?: string;
  provider: WelcomeBackProvider;
  // Reopen with the same Skip permissions setting. Written only when true, so older files read "off".
  skipPermissions?: true;
  // WHY (Mesh: a chat closed on another device while this one was off): the token of the OPEN this entry came from, so "that open was closed" removes exactly it and never a newer open of the same chat.
  instance?: string;
  /** A tab that only SHOWS a chat another computer runs: its id in the window and the chat it shows. It comes back as a view; nothing is started for it. */
  view?: { tab: string; chat: string };
}

interface WelcomeBackState {
  version: 1;
  /** This run: desktopSessionId -> entry. */
  open: Record<string, WelcomeBackEntry>;
  /** Shown next launch. */
  offer: WelcomeBackEntry[];
}

function emptyState(): WelcomeBackState {
  return { version: 1, open: {}, offer: [] };
}

// Every provider the close dialog offers to resume must be listed, or its chats silently drop.
const VALID_PROVIDERS: readonly WelcomeBackProvider[] = ['claude', 'native', 'antigravity'];

function asEntry(value: unknown): WelcomeBackEntry | null {
  const e = value as Partial<WelcomeBackEntry> & { viewOf?: unknown; tab?: unknown } | null;
  if (!e || typeof e !== 'object') return null;
  if (!VALID_PROVIDERS.includes(e.provider as WelcomeBackProvider)) return null;
  const provider = e.provider as WelcomeBackProvider;
  if (typeof e.viewOf === 'string' && e.viewOf && typeof e.tab === 'string' && e.tab) return viewEntry(e.tab, e.viewOf, provider, typeof e.instance === 'string' ? e.instance : undefined);
  if (typeof e.conversationId !== 'string' || !e.conversationId) return null;
  return {
    conversationId: e.conversationId,
    provider,
    ...(typeof e.cwd === 'string' && e.cwd ? { cwd: e.cwd } : {}),
    ...(e.skipPermissions === true ? { skipPermissions: true as const } : {}),
    ...(typeof e.instance === 'string' && e.instance ? { instance: e.instance } : {}),
  };
}

const viewEntry = (tab: string, chat: string, provider: WelcomeBackProvider, instance?: string): WelcomeBackEntry =>
  ({ conversationId: chat.slice(chat.indexOf(':') + 1), provider, view: { tab, chat }, ...(instance ? { instance } : {}) });

// WHY a view is written without `conversationId`: an older version reads this file as chats to RESUME and drops an entry with none, so it never starts here a chat another computer runs.
const onDisk = (e: WelcomeBackEntry): object => (e.view ? { viewOf: e.view.chat, tab: e.view.tab, provider: e.provider, ...(e.instance ? { instance: e.instance } : {}) } : e);

// A bad entry drops alone. Whole-file damage is handled by the caller (store-file.ts).
function parseState(parsed: Partial<WelcomeBackState>): WelcomeBackState {
  const open: Record<string, WelcomeBackEntry> = {};
  if (parsed.open && typeof parsed.open === 'object') {
    for (const [id, value] of Object.entries(parsed.open)) {
      const entry = asEntry(value);
      if (entry) open[id] = entry;
    }
  }
  const offer: WelcomeBackEntry[] = [];
  if (Array.isArray(parsed.offer)) {
    for (const value of parsed.offer) {
      const entry = asEntry(value);
      if (entry) offer.push(entry);
    }
  }
  return { version: 1, open, offer };
}

/** Waits between tries at a file that is there but cannot be read (a scanner or backup holding it). */
const READ_RETRY_MS = [50, 250];

// The newest (last) entry per conversationId wins: an older leftover must not turn Skip permissions back on.
function dedupeByConversationId(entries: WelcomeBackEntry[]): WelcomeBackEntry[] {
  const seen = new Map<string, WelcomeBackEntry>();
  for (const entry of entries) seen.set(entry.conversationId, entry);
  return [...seen.values()];
}

// Used both directly and to replay onto the just-loaded file (see `ready`), so keep each one a set or filter.
function applyTrack(s: WelcomeBackState, desktopId: string, conversationId: string, provider: WelcomeBackProvider, skipPermissions: boolean, instance?: string, cwd?: string): void {
  s.open[desktopId] = { conversationId, provider, ...(cwd ? { cwd } : {}), ...(skipPermissions ? { skipPermissions: true as const } : {}), ...(instance ? { instance } : {}) };
}
function applyRemap(s: WelcomeBackState, desktopId: string, conversationId: string): void {
  const existing = s.open[desktopId];
  if (!existing || existing.conversationId === conversationId) return;
  s.open[desktopId] = { ...existing, conversationId };
}
function applyUntrack(s: WelcomeBackState, desktopId: string): void {
  delete s.open[desktopId];
}
function applyTrackView(s: WelcomeBackState, tab: string, chat: string, provider: WelcomeBackProvider, instance?: string): void {
  if (s.open[tab] && !s.open[tab].view) return;   // a chat this computer runs has this id: that entry says more
  s.open[tab] = viewEntry(tab, chat, provider, instance);
}
function applyUntrackView(s: WelcomeBackState, tab: string): void {
  if (s.open[tab]?.view) delete s.open[tab];
}
function applyForgetInstance(s: WelcomeBackState, instance: string): boolean {
  const offerBefore = s.offer.length;
  s.offer = s.offer.filter((entry) => entry.instance !== instance);
  let changed = s.offer.length !== offerBefore;
  for (const [id, entry] of Object.entries(s.open)) if (entry.instance === instance) { delete s.open[id]; changed = true; }
  return changed;
}
function applyForget(s: WelcomeBackState, ids: string[]): void {
  if (!ids.length) return;
  const remove = new Set(ids);
  s.offer = s.offer.filter((entry) => !remove.has(entry.conversationId));
}

/** The subset of `fs.promises` this store needs. */
export interface WelcomeBackFs {
  readFile(path: string, encoding: 'utf8'): Promise<string>;
  writeFile(path: string, data: string, encoding: 'utf8'): Promise<void>;
  rename(oldPath: string, newPath: string): Promise<void>;
}

export interface WelcomeBackStore {
  /** Resolves once the file is loaded; every handler awaits it. */
  ready: Promise<void>;
  /** Once, before the first window: folds `open` into `offer` (union, so an unanswered offer
   *  survives a second crash). Resolves once durable. */
  startup(): Promise<void>;
  /** What was open when the app last stopped, once `startup` has folded it in. Each stays listed until `forget`. */
  atLaunch(): Promise<WelcomeBackEntry[]>;
  /** A session started resuming or sent its first message. `skipPermissions`: it was started with Skip permissions on. */
  track(desktopId: string, conversationId: string, provider: WelcomeBackProvider, skipPermissions?: boolean, instance?: string, cwd?: string): void;
  /** A tab now shows a chat another computer runs. */
  trackView(tab: string, chat: string, provider: WelcomeBackProvider, instance?: string): void;
  /** That view ended (closed, deleted, or the chat moved). Never removes a chat this computer runs. */
  untrackView(tab: string): void;
  /** The conversation id changed (`/clear`, `/resume`); no-op if untracked. */
  remap(desktopId: string, conversationId: string): void;
  /** Only for a deliberate end (X, "don't resume", takeover), never a mere process exit. */
  untrack(desktopId: string): void;
  offerIds(): string[];
  offerEntries(): Array<{ id: string; skipPermissions: boolean }>;
  /** The person closed this open of a chat on another device: drop the entries that came from it (this run's strip and the offer). */
  forgetInstance(instance: string): void;
  /** These chats are open again, or the person closed them: they are no longer waiting to reopen. */
  forget(ids: string[]): void;
  /** The person closed this tab: its chat must not come back from an earlier launch's list. */
  closed(desktopId: string): void;
  /** Resolves once queued writes have landed. */
  flush(): Promise<void>;
}

export function createWelcomeBackStore(filePath: string, fs: WelcomeBackFs): WelcomeBackStore {
  let state: WelcomeBackState = emptyState();
  // Per-process name: two processes may share this userData path.
  const tmpPath = `${filePath}.${process.pid}.tmp`;

  // Until the load lands it would overwrite `state`, so earlier calls are recorded (the call,
  // not a snapshot) and replayed on top of the loaded state.
  let loaded = false;
  // The file is there but could not be read: nothing this run may write over it.
  let keepFile = false;
  // The list's order at launch. The chats are tracked again as each gets ready, and must not be saved in that order.
  let launchOrder = new Map<string, number>();
  const rank = (e: WelcomeBackEntry): number => launchOrder.get(e.conversationId) ?? launchOrder.size;
  let pendingOps: Array<(s: WelcomeBackState) => void> = [];

  // `tail` orders writes and never rejects. flush() returns `pendingWrite`, which may, so
  // shutdown learns of a disk failure.
  let tail: Promise<void> = Promise.resolve();
  let pendingWrite: Promise<void> = Promise.resolve();

  async function persist(): Promise<void> {
    if (keepFile) return;
    // Read `state` at execution time, so the latest state wins.
    const json = JSON.stringify({ version: state.version, open: Object.fromEntries(Object.entries(state.open).sort(([, a], [, b]) => rank(a) - rank(b)).map(([id, e]) => [id, onDisk(e)])), offer: state.offer.map(onDisk) });
    // Temp + rename: a crash must not leave half a file.
    await fs.writeFile(tmpPath, json, 'utf8');
    await fs.rename(tmpPath, filePath);
  }

  function enqueueWrite(): Promise<void> {
    const attempt = tail.then(persist);
    pendingWrite = attempt;
    tail = attempt.catch(() => { /* logged nowhere on purpose — see comment above */ });
    return attempt;
  }

  async function load(): Promise<WelcomeBackState> {
    for (let attempt = 0; ; attempt++) {
      try {
        const text = await fs.readFile(filePath, 'utf8');
        // Undefined: empty, or damaged and copied aside (the app's "a file was damaged" notice names it).
        const parsed = parseStoreText<unknown>(filePath, text, () => true);
        if (parsed === undefined) return emptyState();
        if (isRecord(parsed)) return parseState(parsed);
        // WHY not left alone like a settings file: the app only writes an object here, and leaving anything else
        // would keep the reopen offer off for good.
        keepDamagedCopy(filePath, text, path.dirname(filePath));
        return emptyState();
      } catch (e) {
        if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return emptyState();
        if (attempt >= READ_RETRY_MS.length) {
          keepFile = true;
          log('WARN', 'welcome-back', 'the list of chats to reopen could not be read, so it was left unchanged', { error: String(e) });
          return emptyState();
        }
        await new Promise((r) => setTimeout(r, READ_RETRY_MS[attempt]));
      }
    }
  }

  const ready: Promise<void> = (async () => {
    const loadedState = await load();
    // Replay in call order.
    state = loadedState;
    for (const apply of pendingOps) apply(state);
    const hadPendingWrite = pendingOps.length > 0;
    pendingOps = [];
    loaded = true;
    // Only the merged result may reach disk.
    if (hadPendingWrite) await enqueueWrite();
  })();

  let startedUp: Promise<unknown> = ready;
  const foldOpenIntoOffer = async (): Promise<void> => {
      await ready;
      state = {
        version: 1,
        offer: dedupeByConversationId([...state.offer, ...Object.values(state.open)]),
        open: {},
      };
      await enqueueWrite();
  };

  return {
    ready,

    startup(): Promise<void> {
      const done = foldOpenIntoOffer();
      startedUp = done.catch(() => { /* benign: the list in memory is still right; only the write failed */ });
      return done;
    },

    async atLaunch(): Promise<WelcomeBackEntry[]> {
      await startedUp;
      launchOrder = new Map(state.offer.map((e, i) => [e.conversationId, i]));
      return state.offer.slice();
    },

    track(desktopId, conversationId, provider, skipPermissions = false, instance?: string, cwd?: string): void {
      if (!loaded) { pendingOps.push((s) => applyTrack(s, desktopId, conversationId, provider, skipPermissions, instance, cwd)); return; }
      applyTrack(state, desktopId, conversationId, provider, skipPermissions, instance, cwd);
      // Safe unawaited: see enqueueWrite.
      void enqueueWrite();
    },

    trackView(tab, chat, provider, instance?: string): void {
      if (!loaded) { pendingOps.push((s) => applyTrackView(s, tab, chat, provider, instance)); return; }
      // WHY only on a change: a view is filled again each time the other computer comes back
      const before = JSON.stringify(state.open[tab]);
      applyTrackView(state, tab, chat, provider, instance);
      if (JSON.stringify(state.open[tab]) !== before) void enqueueWrite();
    },

    untrackView(tab): void {
      if (!loaded) { pendingOps.push((s) => applyUntrackView(s, tab)); return; }
      if (!state.open[tab]?.view) return;
      applyUntrackView(state, tab);
      void enqueueWrite();
    },

    remap(desktopId, conversationId): void {
      if (!loaded) { pendingOps.push((s) => applyRemap(s, desktopId, conversationId)); return; }
      const existing = state.open[desktopId];
      if (!existing) return;
      if (existing.conversationId === conversationId) return;
      applyRemap(state, desktopId, conversationId);
      void enqueueWrite();
    },

    untrack(desktopId): void {
      if (!loaded) { pendingOps.push((s) => applyUntrack(s, desktopId)); return; }
      if (!(desktopId in state.open)) return;
      applyUntrack(state, desktopId);
      void enqueueWrite();
    },

    offerIds(): string[] {
      return state.offer.map((entry) => entry.conversationId);
    },

    offerEntries(): Array<{ id: string; skipPermissions: boolean }> {
      return state.offer.map((entry) => ({ id: entry.conversationId, skipPermissions: entry.skipPermissions === true }));
    },


    forgetInstance(instance): void {
      if (!instance) return;
      if (!loaded) { pendingOps.push((s) => applyForgetInstance(s, instance)); return; }
      // WHY only on a change: a close mark is looked at on every control change; the file is rewritten only when this open was really in it
      if (applyForgetInstance(state, instance)) void enqueueWrite();
    },

    forget(ids): void {
      if (!ids.length) return;
      if (!loaded) { pendingOps.push((s) => applyForget(s, ids)); return; }
      if (!state.offer.length) return;
      const before = state.offer.length;
      applyForget(state, ids);
      if (state.offer.length === before) return;
      void enqueueWrite();
    },

    closed(desktopId): void {
      const conversation = state.open[desktopId]?.conversationId;
      if (conversation) this.forget([conversation]);
    },

    flush(): Promise<void> {
      return pendingWrite;
    },
  };
}
