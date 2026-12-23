// "Welcome back": sessions open this run, and conversations to offer at next launch
// (<userData>/welcome-back.json). Per-install and deliberately not synced. fs is injected for tests.
import type { ReopenEntry, SessionProvider } from '../shared/types';

/** `shell` sessions have no conversation id. */
export type WelcomeBackProvider = Exclude<SessionProvider, 'shell'>;

interface WelcomeBackEntry {
  conversationId: string;
  provider: WelcomeBackProvider;
  // Reopen with the same Skip permissions setting. Written only when true, so older files read "off".
  skipPermissions?: true;
  // WHY (Mesh: a chat closed on another device while this one was off): the token of the OPEN this entry came from, so "that open was closed" removes exactly it and never a newer open of the same chat.
  instance?: string;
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
  const e = value as Partial<WelcomeBackEntry> | null;
  if (!e || typeof e !== 'object') return null;
  if (typeof e.conversationId !== 'string' || !e.conversationId) return null;
  if (!VALID_PROVIDERS.includes(e.provider as WelcomeBackProvider)) return null;
  return {
    conversationId: e.conversationId,
    provider: e.provider as WelcomeBackProvider,
    ...(e.skipPermissions === true ? { skipPermissions: true as const } : {}),
    ...(typeof e.instance === 'string' && e.instance ? { instance: e.instance } : {}),
  };
}

// Never throws: a bad file reads as empty, and a bad entry drops alone.
function parseState(raw: string): WelcomeBackState {
  try {
    const parsed = JSON.parse(raw) as Partial<WelcomeBackState> | null;
    if (!parsed || typeof parsed !== 'object') return emptyState();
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
  } catch {
    return emptyState();
  }
}

// First entry per conversationId wins.
function dedupeByConversationId(entries: WelcomeBackEntry[]): WelcomeBackEntry[] {
  const seen = new Map<string, WelcomeBackEntry>();
  for (const entry of entries) if (!seen.has(entry.conversationId)) seen.set(entry.conversationId, entry);
  return [...seen.values()];
}

// Used both directly and to replay onto the just-loaded file (see `ready`), so keep each one a set or filter.
function applyTrack(s: WelcomeBackState, desktopId: string, conversationId: string, provider: WelcomeBackProvider, skipPermissions: boolean, instance?: string): void {
  s.open[desktopId] = { conversationId, provider, ...(skipPermissions ? { skipPermissions: true as const } : {}), ...(instance ? { instance } : {}) };
}
function applyRemap(s: WelcomeBackState, desktopId: string, conversationId: string): void {
  const existing = s.open[desktopId];
  if (!existing || existing.conversationId === conversationId) return;
  s.open[desktopId] = { ...existing, conversationId };
}
function applyUntrack(s: WelcomeBackState, desktopId: string): void {
  delete s.open[desktopId];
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
  /** A session started resuming or sent its first message. `skipPermissions`: it was started with Skip permissions on. */
  track(desktopId: string, conversationId: string, provider: WelcomeBackProvider, skipPermissions?: boolean, instance?: string): void;
  /** The conversation id changed (`/clear`, `/resume`); no-op if untracked. */
  remap(desktopId: string, conversationId: string): void;
  /** Only for a deliberate end (X, "don't resume", takeover), never a mere process exit. */
  untrack(desktopId: string): void;
  offerIds(): string[];
  offerEntries(): ReopenEntry[];
  /** The person closed this open of a chat on another device: drop the entries that came from it (this run's strip and the offer). */
  forgetInstance(instance: string): void;
  /** The screen was answered or left. */
  forget(ids: string[]): void;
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
  let pendingOps: Array<(s: WelcomeBackState) => void> = [];

  // `tail` orders writes and never rejects. flush() returns `pendingWrite`, which may, so
  // shutdown learns of a disk failure.
  let tail: Promise<void> = Promise.resolve();
  let pendingWrite: Promise<void> = Promise.resolve();

  async function persist(): Promise<void> {
    // Read `state` at execution time, so the latest state wins.
    const json = JSON.stringify(state);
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

  const ready: Promise<void> = (async () => {
    let loadedState: WelcomeBackState;
    try {
      const raw = await fs.readFile(filePath, 'utf8');
      loadedState = parseState(raw);
    } catch {
      // Missing or unreadable: nothing saved.
      loadedState = emptyState();
    }
    // Replay in call order.
    state = loadedState;
    for (const apply of pendingOps) apply(state);
    const hadPendingWrite = pendingOps.length > 0;
    pendingOps = [];
    loaded = true;
    // Only the merged result may reach disk.
    if (hadPendingWrite) await enqueueWrite();
  })();

  return {
    ready,

    async startup(): Promise<void> {
      await ready;
      state = {
        version: 1,
        offer: dedupeByConversationId([...state.offer, ...Object.values(state.open)]),
        open: {},
      };
      await enqueueWrite();
    },

    track(desktopId, conversationId, provider, skipPermissions = false, instance?: string): void {
      if (!loaded) { pendingOps.push((s) => applyTrack(s, desktopId, conversationId, provider, skipPermissions, instance)); return; }
      applyTrack(state, desktopId, conversationId, provider, skipPermissions, instance);
      // Safe unawaited: see enqueueWrite.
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

    offerEntries(): ReopenEntry[] {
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

    flush(): Promise<void> {
      return pendingWrite;
    },
  };
}
