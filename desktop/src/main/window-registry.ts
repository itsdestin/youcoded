// WindowRegistry tracks BrowserWindows and which sessions they own.
//
// Routes session-scoped events to the owning window (sessions move between windows). The oldest window is
// "leader", for work that must happen once.

import { EventEmitter } from 'events';
import type {
  SessionInfo,
  WindowDirectory,
  WindowDirectoryEntry,
  WindowInfo,
} from '../shared/types';

export type WindowKind = 'main' | 'buddy';

const MAX_SESSION_ID_LENGTH = 256;

interface WindowEntry {
  id: number;
  createdAt: number;
  label: string;
  // Buddy windows subscribe but never appear in the switcher directory or lead.
  kind: WindowKind;
}

export class WindowRegistry extends EventEmitter {
  // id (BrowserWindow webContentsId) -> window entry
  private readonly windows = new Map<number, WindowEntry>();
  // sessionId -> owning window id
  private readonly ownership = new Map<string, number>();
  // Never reused, so a label identifies one window. Main windows only.
  private labelCounter = 0;

  /** Register a window (no-op if known). Emits 'changed'. */
  registerWindow(id: number, createdAt: number, kind: WindowKind = 'main'): void {
    if (this.windows.has(id)) return;
    let label: string;
    if (kind === 'main') {
      this.labelCounter += 1;
      label = `window ${this.labelCounter}`;
    } else {
      label = 'buddy';
    }
    this.windows.set(id, { id, createdAt, label, kind });
    this.emit('changed');
  }

  /** Look up the kind of a registered window. Undefined if unknown. */
  getKind(id: number): WindowKind | undefined {
    return this.windows.get(id)?.kind;
  }

  /** Unregister a window and release its sessions, emitting exactly one 'changed'. */
  unregisterWindow(id: number): void {
    if (!this.windows.has(id)) return;
    this.windows.delete(id);
    // Release any sessions owned by this window WITHOUT emitting per-release,
    // so consumers only see one 'changed' for the whole unregister.
    for (const [sessionId, ownerId] of this.ownership) {
      if (ownerId === id) this.ownership.delete(sessionId);
    }
    // Release subscriptions too — buddy windows subscribe without owning.
    this.releaseAllSubscriptionsForWindow(id, /* silent */ true);
    // A closed window shows nothing: drop its selection and, if it was the last one
    // focused, fall back to the leader for the remote snapshot's focus.
    this.selected.delete(id);
    if (this.lastFocusedMain === id) this.lastFocusedMain = undefined;
    this.emit('changed');
  }

  /** Assign ownership of a session to a window. Throws if window unknown. */
  assignSession(sessionId: string, windowId: number): void {
    if (!this.windows.has(windowId)) {
      throw new Error(`WindowRegistry: unknown window ${windowId}`);
    }
    this.ownership.set(sessionId, windowId);
    this.emit('changed');
  }

  /**
   * Release ownership (always emits 'changed'). Phones' watches SURVIVE: a watch is a phone's only delivery
   * path. A truly ended session calls `endSession`.
   */
  releaseSession(sessionId: string): void {
    this.ownership.delete(sessionId);
    // Drop window subscribers (the buddy would otherwise leak one per session); keep phones.
    const set = this.subscriptions.get(sessionId);
    if (set) {
      for (const id of [...set]) if (!this.sockets.has(id)) set.delete(id);
      if (set.size === 0) this.subscriptions.delete(sessionId);
    }
    this.emit('changed');
  }

  /**
   * The session is over: forget all interest, phones included. A leftover watch would deliver a resumed
   * (same-id) session's events to a phone that never filled it.
   */
  endSession(sessionId: string): void {
    this.subscriptions.delete(sessionId);
    this.ptySubscriptions.delete(sessionId);
    this.releaseSession(sessionId);
  }

  // Separate from `ownership`: events go to owner plus subscribers (e.g. the buddy mirror).
  private readonly subscriptions = new Map<string, Set<number>>();

  /** Add a subscription. Idempotent. Emits 'changed' on mutation. Throws if window unknown. */
  subscribe(sessionId: string, windowId: number): void {
    // Phones subscribe too; their changes never emit 'changed' (that rebroadcasts the directory).
    const isSocket = this.sockets.has(windowId);
    if (!isSocket && !this.windows.has(windowId)) {
      throw new Error(`WindowRegistry: unknown window ${windowId}`);
    }
    let set = this.subscriptions.get(sessionId);
    if (!set) {
      set = new Set();
      this.subscriptions.set(sessionId, set);
    }
    const before = set.size;
    set.add(windowId);
    if (set.size !== before && !isSocket) this.emit('changed');
  }

  /** Remove a subscription. Idempotent. Emits 'changed' on mutation. */
  unsubscribe(sessionId: string, windowId: number): void {
    const ptySet = this.ptySubscriptions.get(sessionId);
    if (ptySet) { ptySet.delete(windowId); if (ptySet.size === 0) this.ptySubscriptions.delete(sessionId); }
    const set = this.subscriptions.get(sessionId);
    if (!set) return;
    const removed = set.delete(windowId);
    if (set.size === 0) this.subscriptions.delete(sessionId);
    if (removed && !this.sockets.has(windowId)) this.emit('changed');
  }

  /** Read-only view of subscribers for a session. */
  getSubscribers(sessionId: string): Set<number> {
    // Windows only: callers treat every id as a webContents id (phones: getSocketWatchers).
    const set = this.subscriptions.get(sessionId);
    const out = new Set<number>();
    if (set) for (const id of set) if (!this.sockets.has(id)) out.add(id);
    return out;
  }

  /**
   * Phones wanting the TERMINAL only (`session:open` ptyOnly), so it need not wait for the chat fill.
   * Terminal frames carry their own offset; chat events do not, so this never widens `getSocketWatchers`.
   */
  private readonly ptySubscriptions = new Map<string, Set<number>>();

  subscribePty(sessionId: string, socketId: number): void {
    if (!this.sockets.has(socketId)) return;
    let set = this.ptySubscriptions.get(sessionId);
    if (!set) { set = new Set(); this.ptySubscriptions.set(sessionId, set); }
    set.add(socketId);
  }

  /** Phones to send a session's terminal frames to: those watching it, plus those that asked for the terminal alone. */
  getPtyWatchers(sessionId: string): number[] {
    const out = new Set<number>(this.getSocketWatchers(sessionId));
    const only = this.ptySubscriptions.get(sessionId);
    if (only) for (const id of only) if (this.sockets.has(id)) out.add(id);
    return [...out];
  }

  /** Phones watching: the delivery filter for session pushes and terminal output. */
  getSocketWatchers(sessionId: string): number[] {
    const set = this.subscriptions.get(sessionId);
    return set ? [...set].filter((id) => this.sockets.has(id)) : [];
  }

  /**
   * Remove a window from every subscription.
   * @param silent - if true, suppresses the 'changed' emission so callers
   *                 that want to bundle it into a larger mutation (e.g.
   *                 unregisterWindow) can emit exactly one event.
   */
  releaseAllSubscriptionsForWindow(windowId: number, silent = false): void {
    let mutated = false;
    for (const [sid, set] of this.subscriptions) {
      if (set.delete(windowId)) mutated = true;
      if (set.size === 0) this.subscriptions.delete(sid);
    }
    if (mutated && !silent) this.emit('changed');
  }

  getOwner(sessionId: string): number | undefined {
    return this.ownership.get(sessionId);
  }

  // Phones as audience members, with NEGATIVE ids so they never collide with webContents ids. Not in
  // `windows`: no directory, leader election or 'changed'.
  private readonly sockets = new Set<number>();

  registerSocket(id: number): void {
    if (!Number.isInteger(id) || id >= 0) throw new Error(`WindowRegistry: a socket id must be a negative integer, got ${id}`);
    this.sockets.add(id);
  }

  /** A phone left: drop it and every subscription it held (silently — it was never a window). */
  unregisterSocket(id: number): void {
    if (!this.sockets.delete(id)) return;
    for (const [sid, set] of this.subscriptions) {
      set.delete(id);
      if (set.size === 0) this.subscriptions.delete(sid);
    }
    for (const [sid, set] of this.ptySubscriptions) { set.delete(id); if (set.size === 0) this.ptySubscriptions.delete(sid); }
  }

  isSocket(id: number): boolean { return this.sockets.has(id); }
  getSocketIds(): number[] { return Array.from(this.sockets); }

  /**
   * Windows: owner plus subscribers, else the primary window. Sockets: only phones that opened the session
   * (a push before the fill would apply without history, then overlap it).
   */
  resolveAudience(sessionId: string): { windowIds: number[]; socketIds: number[]; fallbackToPrimary: boolean } {
    const windowIds = new Set<number>();
    const ownerId = this.ownership.get(sessionId);
    if (ownerId != null) windowIds.add(ownerId);
    for (const subId of this.getSubscribers(sessionId)) windowIds.add(subId);
    return { windowIds: [...windowIds], socketIds: this.getSocketWatchers(sessionId), fallbackToPrimary: windowIds.size === 0 };
  }

  /**
   * Moves a session between windows; false when `fromWindowId` is not the owner (transferOwnership's race
   * guard). No "inherited" mark needed: every screen fills through `session:open`, which reads to the end.
   */
  transferSession(sessionId: string, fromWindowId: number, toWindowId: number): boolean {
    if (this.ownership.get(sessionId) !== fromWindowId) return false;
    this.assignSession(sessionId, toWindowId);
    return true;
  }

  // Each main window's shown session and the LAST focused window (none has focus while a phone is in use),
  // so a connecting phone opens what the desktop shows. Selection changes do not emit 'changed'.
  private readonly selected = new Map<number, string>();
  private lastFocusedMain: number | undefined;

  setSelectedSession(windowId: number, sessionId: string | null): void {
    if (this.windows.get(windowId)?.kind !== 'main') return;
    // Bounded: a renderer can send anything, and this value is forwarded to phones.
    if (sessionId && sessionId.length > MAX_SESSION_ID_LENGTH) return;
    if (sessionId) this.selected.set(windowId, sessionId);
    else this.selected.delete(windowId);
  }

  /** The session a main window reports as the one it shows (null: none reported). */
  getSelectedSessionOf(windowId: number): string | null { return this.selected.get(windowId) ?? null; }

  noteFocused(windowId: number): void {
    if (this.windows.get(windowId)?.kind === 'main') this.lastFocusedMain = windowId;
  }

  /** Last-used main window, else leader: the ONE window that plays computer-wide sounds. */
  getLastFocusedMainId(): number | undefined { return this.lastFocusedMain ?? this.getLeaderId(); }

  /** The last-focused main window's selection, else the leader's, else null. */
  getFocusSessionId(): string | null {
    if (this.lastFocusedMain !== undefined) {
      const sel = this.selected.get(this.lastFocusedMain);
      if (sel) return sel;
    }
    const leader = this.getLeaderId();
    return leader !== undefined ? this.selected.get(leader) ?? null : null;
  }

  /** Main (non-buddy) window ids, oldest first — the windows that hold chat copies. */
  getMainWindowIds(): number[] {
    return Array.from(this.windows.values())
      .filter((e) => e.kind === 'main')
      .sort((a, b) => a.createdAt - b.createdAt)
      .map((e) => e.id);
  }

  /** Oldest MAIN window; buddies never lead. */
  getLeaderId(): number | undefined {
    let leader: WindowEntry | undefined;
    for (const entry of this.windows.values()) {
      if (entry.kind !== 'main') continue;
      if (!leader || entry.createdAt < leader.createdAt) leader = entry;
    }
    return leader?.id;
  }

  getWindowIds(): number[] {
    return Array.from(this.windows.keys());
  }

  sessionsForWindow(windowId: number): string[] {
    const out: string[] = [];
    for (const [sessionId, ownerId] of this.ownership) {
      if (ownerId === windowId) out.push(sessionId);
    }
    return out;
  }

  /** Main windows oldest first with their sessions (unresolved ones drop); buddies excluded. */
  getDirectory(
    resolver: (sessionId: string) => SessionInfo | undefined,
  ): WindowDirectory {
    const sortedEntries = Array.from(this.windows.values())
      .filter((e) => e.kind === 'main')
      .sort((a, b) => a.createdAt - b.createdAt);
    const windows: WindowDirectoryEntry[] = sortedEntries.map((entry) => {
      const info: WindowInfo = {
        id: entry.id,
        label: entry.label,
        createdAt: entry.createdAt,
      };
      const sessions: SessionInfo[] = [];
      for (const sessionId of this.sessionsForWindow(entry.id)) {
        const resolved = resolver(sessionId);
        if (resolved) sessions.push(resolved);
      }
      return { window: info, sessions };
    });
    return {
      leaderWindowId: this.getLeaderId() ?? -1,
      windows,
    };
  }
}
