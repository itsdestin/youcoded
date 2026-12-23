import { BrowserWindow, screen, type Display } from 'electron';
import type { WindowRegistry } from './window-registry';
import {
  BAR_SIZE, MASCOT_SIZE, CHAT_SIZE, CHAT_SIZE_LARGE, computeBarPosition, computeGroupLayout,
  mascotXRangeForChat, type GroupLayout,
} from './buddy-bar-geometry';
import { BarVisibilityTracker } from './buddy-bar-visibility';
import {
  dockReducer, detectSnapEdge, dockPosition, FREE_DOCK, SNAP_THRESHOLD_PX,
  type DockState, type DockEvent, type DockEdge,
} from './buddy-dock';
import { clampToWorkArea, computeTrayLayout, type Rect, type Point, type Size } from '../shared/buddy-geometry';
// Renaming is how buddy windows move on native-Wayland Linux (see buddy-caption.ts).
import { buildCaption, type BuddyRole } from '../shared/buddy-caption';
import type { BuddyTrayHandle, BuddyTrayHandlers } from './buddy-tray';

/** Mirrors BuddyStyle in shared/types.ts. */
type BuddyStyle = 'floating' | 'tray';

// This module deliberately doesn't import shared/types; values must match its IPC.*.
const IPC_BAR_STATE = 'buddy:bar-state';
const IPC_CHAT_STATE = 'buddy:chat-state';
const IPC_MASCOT_STATE = 'buddy:mascot-state';
const IPC_CHAT_SIZE = 'buddy:chat-size';
// How long the chat panel takes to fade out before its window changes size (buddy.css .buddy-chat-resize-out).
const CHAT_RESIZE_FADE_MS = 90;

// With the chat open, how close to an edge a drag must get to mean "put him away". Much smaller than
// SNAP_THRESHOLD_PX: the chat-open x-pin already parks the mascot ~17px off the left edge.
const PEEK_PAST_EDGE_PX = 6;

const POSITION_SAVE_DEBOUNCE_MS = 300;

// The constants the windows are built with, so rectOf() need not ask the OS. The chat's is its SMALL size;
// use sizeOf('chat') for the current one.
const ROLE_SIZE: Record<BuddyRole, Size> = {
  mascot: MASCOT_SIZE,
  chat: CHAT_SIZE,
  bar: BAR_SIZE,
};

export { clampToWorkArea } from '../shared/buddy-geometry';
export type { Rect, Point, Size } from '../shared/buddy-geometry';

/**
 * The usable part of a screen. Handed in because on native-Wayland Linux Electron reports the WHOLE screen,
 * taskbar included (buddy-work-area.ts asks the desktop instead).
 */
export interface BuddyWorkAreaSource {
  /** True once a lookup has finished — NOT "the answer is a real one". */
  readonly ready: boolean;
  /** Ask the desktop again. Never rejects: a failed lookup is a fallback rectangle. */
  refresh(): Promise<void>;
  areaFor(display: Display): { rect: Rect; resolved: boolean };
}

export interface BuddyWindowManagerDeps {
  createBuddyWindow(
    variant: 'mascot' | 'chat' | 'bar',
    opts: {
      x: number;
      y: number;
      /**
       * Native-Wayland Linux only. Must be set in the constructor: the compositor helper decides whether to
       * watch a window the instant it appears, and a nameless one can never be moved.
       */
      title?: string;
    },
  ): BrowserWindow;
  getPersistedPosition(key: 'mascot'): Point | null;
  setPersistedPosition(key: 'mascot', pos: Point): void;
  getPersistedDock(): DockEdge | null;
  setPersistedDock(edge: DockEdge | null): void;
  /** Optional: absent = always small. */
  getPersistedChatSize?(): 'small' | 'large' | null;
  setPersistedChatSize?(size: 'small' | 'large'): void;
  registry: WindowRegistry;
  mainWindow: () => BrowserWindow | null;
  /** The open chat started showing a session, so its owner window can clear the blue dot. */
  onWatchedSessionChanged?(): void;
  /** Broadcast { dismissed, visible } to all windows (buddy:status-changed). */
  onStatusChanged(status: { dismissed: boolean; visible: boolean; style: BuddyStyle }): void;
  /** Supplied ONLY on native-Wayland Linux; elsewhere (XWayland too) Electron's work area is used. */
  workArea?: BuddyWorkAreaSource;
  /** True when renaming a window is what moves it (KWin helper running). Asked on every drag frame, so it
   *  must answer from a cache. */
  captionChannelLive?: () => boolean;
  /** Build the taskbar icon for the 'tray' style. Absent = falls back to the floating mascot. */
  createTray?: (handlers: BuddyTrayHandlers) => BuddyTrayHandle;
}

/**
 * Owns the buddy windows, their positions, and the session-subscription handoff when the chat switches
 * sessions. A window crash hides the buddy; the user re-enables him in Settings.
 */
export class BuddyWindowManager {
  private mascot: BrowserWindow | null = null;
  private chat: BrowserWindow | null = null;
  private bar: BrowserWindow | null = null;
  private viewedSessionId: string | null = null;
  // The bar window stays Electron-shown once created: reveals are CSS fades (buddy:bar-state), with
  // click-through toggled alongside so the invisible bar never eats clicks.
  private readonly barVisibility = new BarVisibilityTracker((visible) => this.applyBarVisible(visible));
  private barCssVisible = false;
  // "Hide until restart", cleared by any show(). The saved "enabled" preference is left alone.
  private dismissed = false;
  // Dock/peek state (reducer in buddy-dock.ts).
  private dockState: DockState = FREE_DOCK;
  private glideTimer: NodeJS.Timeout | null = null;
  private attentionNeeded = false;
  // 'tray' = no mascot window; a taskbar icon opens the chat. Only the anchoring differs.
  private style: BuddyStyle = 'floating';
  private tray: BuddyTrayHandle | null = null;
  /**
   * Where the app believes each buddy window is. On native-Wayland Linux the OS keeps reporting the position
   * a window was born at, so the app remembers instead.
   */
  private readonly pos: Record<BuddyRole, Point> = {
    mascot: { x: 0, y: 0 },
    chat: { x: 0, y: 0 },
    bar: { x: 0, y: 0 },
  };
  // A show() waiting on the work-area lookup. Cleared by hide(), so switching him off during the wait sticks.
  private pendingShow = false;
  // That wait happens at most once per run: a slightly misplaced buddy beats no buddy.
  private workAreaAwaited = false;
  // Lets the work area be re-asked once per drag, not once per frame.
  private dragging = false;
  /** The screen the group was last laid out on — see screenChanged. */
  private lastScreenKey: string | null = null;
  /** Switched by the size button, seeded by the persisted choice. */
  private chatLarge = false;
  private sizeOf(role: BuddyRole): Size {
    return role === 'chat' && this.chatLarge ? CHAT_SIZE_LARGE : ROLE_SIZE[role];
  }

  // Called from place(): the window 'move' event never fires for a move the Wayland compositor made.
  private readonly persistMascot = debounce(() => {
    this.deps.setPersistedPosition('mascot', { ...this.pos.mascot });
  }, POSITION_SAVE_DEBOUNCE_MS);

  constructor(private readonly deps: BuddyWindowManagerDeps) {
    this.chatLarge = deps.getPersistedChatSize?.() === 'large';
  }

  // "Where is the buddy" (rectOf), "move him" (place) and the work area each live in exactly one place.

  /**
   * True when moving a window means renaming it. MUST NOT flip true→false while buddy windows exist: rectOf
   * would return the frozen Wayland bounds. Removing the helper therefore turns the buddy off.
   */
  private captionLive(): boolean {
    return this.deps.captionChannelLive?.() === true;
  }

  /** Which of the three windows this is, or null when it isn't one of ours. */
  private roleOf(win: BrowserWindow): BuddyRole | null {
    if (win === this.mascot) return 'mascot';
    if (win === this.chat) return 'chat';
    if (win === this.bar) return 'bar';
    return null;
  }

  /** A buddy window's rectangle: the OS's answer, or on the rename channel (where the OS is wrong) what the
   *  app last asked for. */
  private rectOf(win: BrowserWindow): Rect {
    const role = this.roleOf(win);
    // Not one of our three windows, so there is nothing owned to report.
    if (!role) return win.getBounds();
    if (!this.captionLive()) {
      const b = win.getBounds();
      return { x: b.x, y: b.y, width: b.width, height: b.height };
    }
    return { ...this.pos[role], ...this.sizeOf(role) };
  }

  /** The usable rectangle of one screen — see BuddyWorkAreaSource. */
  private workAreaFor(display: Display): Rect {
    const source = this.deps.workArea;
    if (!source) return display.workArea; // sanctioned-raw-work-area
    return source.areaFor(display).rect;
  }

  /** The usable rectangle of the main screen. */
  private primaryWorkArea(): Rect {
    return this.workAreaFor(screen.getPrimaryDisplay());
  }

  /** Build a buddy window at a position. Wayland ignores x/y, so there the title positions it. */
  private create(role: BuddyRole, at: Point): BrowserWindow {
    const x = Math.round(at.x);
    const y = Math.round(at.y);
    this.pos[role] = { x, y };
    const title = this.captionLive() ? buildCaption(role, x, y) : undefined;
    return this.deps.createBuddyWindow(role, { x, y, title });
  }

  /** THE ONLY place a buddy window is ever moved. On native Wayland an OS move silently does nothing, so the
   *  window is renamed and the compositor helper moves it. */
  private place(role: BuddyRole, win: BrowserWindow | null, at: Point, force = false): void {
    if (!win || win.isDestroyed()) return;
    // Skip a non-finite coordinate, never substitute 0: it would corrupt this.pos for good.
    if (!Number.isFinite(at.x) || !Number.isFinite(at.y)) return;
    // Whole pixels only: a finger on a 150%-scaled display reports fractions,
    // and Electron throws on a fractional window coordinate.
    const x = Math.round(at.x);
    const y = Math.round(at.y);
    this.pos[role] = { x, y };
    if (this.captionLive()) {
      // The KDE helper moves a window only when its title CHANGES; `force` sends an off-by-one title first
      // (after a screen turn the desktop has moved windows without the title changing).
      if (force) win.setTitle(buildCaption(role, x, y + 1));
      win.setTitle(buildCaption(role, x, y));
    }
    // Send the size too: with setPosition, XWayland at 150% scale grows the chat on each move.
    else win.setBounds({ x, y, ...this.sizeOf(role) });
    // Only the mascot's position is saved; the chat and bar re-anchor to him.
    if (role === 'mascot') this.persistMascot();
  }

  /** Re-ask at the start of a gesture: a taskbar move or auto-hide fires no event. The drag itself runs on the
   *  cached rectangle, by design. */
  private refreshWorkArea(): void {
    const source = this.deps.workArea;
    if (!source) return;
    void source.refresh().catch(() => { /* never rejects; a failed lookup is a fallback rectangle */ });
  }

  private dispatchDock(event: DockEvent): void {
    const next = dockReducer(this.dockState, event);
    if (next.mode === this.dockState.mode && next.edge === this.dockState.edge) return;
    this.dockState = next;
    this.deps.setPersistedDock(next.mode === 'free' ? null : next.edge);
    this.pushMascotState();
  }

  /** An open chat or pending attention keeps him out. Call this rather than dispatching engage/disengage, so
   *  the two reasons can't fight. */
  private syncEngagement(): void {
    const engaged = this.barVisibility.wantsVisible() || this.attentionNeeded;
    this.dispatchDock({ type: engaged ? 'engage' : 'disengage' });
    // Disengaging only changes the pose; if opening the chat pushed him off his edge, he would peek in mid-air.
    this.reconcilePeekPosition();
  }

  /** Glide a peeking mascot flush against his dock edge if he is off it. */
  private reconcilePeekPosition(): void {
    const { mode, edge } = this.dockState;
    if (mode !== 'peeking' || !edge) return;
    if (!this.mascot || this.mascot.isDestroyed()) return;
    const mb = this.rectOf(this.mascot);
    const display = screen.getDisplayMatching(mb) ?? screen.getPrimaryDisplay();
    const flush = dockPosition(edge, { x: mb.x, y: mb.y }, MASCOT_SIZE, this.workAreaFor(display));
    if (Math.round(mb.x) === Math.round(flush.x) && Math.round(mb.y) === Math.round(flush.y)) return;
    this.glideGroup(flush);
  }

  private pushMascotState(): void {
    if (this.mascot && !this.mascot.isDestroyed()) {
      this.mascot.webContents.send(IPC_MASCOT_STATE, this.dockState);
    }
  }

  /** Attention pops a peeking buddy out until it clears. */
  setAttentionNeeded(needed: boolean): void {
    if (needed === this.attentionNeeded) return;
    this.attentionNeeded = needed;
    // Taskbar style: the icon's red dot is the tray's version of popping out.
    this.tray?.setAttention(needed);
    this.syncEngagement();
  }

  /**
   * buddy:mascot-hit: clicks on the empty part of his window pass through, with moves still forwarded so the
   * renderer sees the pointer return. Windows and macOS only: Linux has no `forward` (X11 would go deaf).
   */
  setMascotHit(over: boolean): void {
    if (process.platform !== 'win32' && process.platform !== 'darwin') return;
    const win = this.mascot;
    if (!win || win.isDestroyed()) return;
    if (over) win.setIgnoreMouseEvents(false);
    else win.setIgnoreMouseEvents(true, { forward: true });
  }

  /** buddy:drag-ended — run snap detection against final window bounds, then
   *  settle the whole group. */
  dragEnded(): void {
    if (!this.mascot || this.mascot.isDestroyed()) return;
    this.dragging = false;
    const mb = this.rectOf(this.mascot);
    const display = screen.getDisplayMatching(mb) ?? screen.getPrimaryDisplay();
    // Peek is a chat-CLOSED state: the chat-open x-pin would false-snap. Putting him away goes through the
    // shove in moveMascot, which closes the chat first.
    const chatOpen = !!(this.chatOpenIntent && this.chat && !this.chat.isDestroyed());
    const edge = chatOpen ? null : detectSnapEdge({ x: mb.x, y: mb.y }, MASCOT_SIZE, this.workAreaFor(display));
    this.dispatchDock({ type: 'drag-release', snapEdge: edge });
    // Glide even when nothing snapped: a drag clamped at an edge leaves the chat out of position.
    const target = edge
      ? dockPosition(edge, { x: mb.x, y: mb.y }, MASCOT_SIZE, this.workAreaFor(display))
      : { x: mb.x, y: mb.y };
    this.glideGroup(target);
  }

  /**
   * The screen changed shape: regroup all three from the mascot, because the desktop moves each window on its
   * own and never says where. Every window is forced, hidden ones too (unchanged titles don't move).
   */
  screenChanged(): void {
    // Taskbar style has no mascot to regroup from: the icon is the anchor.
    if (this.tray) { this.placeByTray(true); return; }
    const win = this.mascot;
    if (!win || win.isDestroyed()) return;
    if (this.dragging) return; // the drag's own release settles the group
    const mb = this.rectOf(win);
    const display = screen.getDisplayMatching(mb) ?? screen.getPrimaryDisplay();
    const wa = this.workAreaFor(display);
    // KDE fires "screen changed" three times whenever any window appears; regrouping would cut a glide short.
    const key = JSON.stringify([display.bounds, wa]);
    if (key === this.lastScreenKey) return;
    this.lastScreenKey = key;
    if (this.glideTimer) { clearInterval(this.glideTimer); this.glideTimer = null; }
    const inside = clampToWorkArea({ x: mb.x, y: mb.y }, MASCOT_SIZE, wa);
    const { mode, edge } = this.dockState;
    // A docked or peeking buddy stays flush on his edge of the NEW screen.
    const target = mode !== 'free' && edge ? dockPosition(edge, inside, MASCOT_SIZE, wa) : inside;
    const chatOpen = !!(this.chatOpenIntent && this.chat && !this.chat.isDestroyed());
    const layout = this.layoutFor({ ...target, ...MASCOT_SIZE });
    const mascotAt = chatOpen ? layout.mascot : target;
    const chatWas = this.chat && !this.chat.isDestroyed() ? this.rectOf(this.chat) : null;
    this.place('mascot', win, mascotAt, true);
    this.place('chat', this.chat, layout.chat, true);
    this.place('bar', this.bar, this.currentBarPosition({ ...mascotAt, ...MASCOT_SIZE }), true);
    // Tell a moved chat which side he is on now: as a grow-in, not an open, so menus and drafts survive.
    const chatMoved = !chatWas || Math.round(chatWas.x) !== Math.round(layout.chat.x) || Math.round(chatWas.y) !== Math.round(layout.chat.y);
    if (chatOpen && chatMoved) this.chat?.webContents.send(IPC_CHAT_STATE, { visible: true, resize: 'in', mascot: mascotSide(layout) });
  }

  /**
   * The one sanctioned window-bounds animation. Mascot and satellites move on a SINGLE timer, aimed at where
   * the mascot is GOING, so they arrive together. Canceled by any new drag.
   */
  private glideGroup(mascotTarget: Point, ms = 200): void {
    if (this.glideTimer) { clearInterval(this.glideTimer); this.glideTimer = null; }
    const win = this.mascot;
    if (!win || win.isDestroyed()) return;

    // Gate on INTENT, not isVisible(): during the close fade the glide must move only the mascot.
    const chatVisible = !!(this.chatOpenIntent && this.chat && !this.chat.isDestroyed() && this.chat.isVisible());
    const layout = this.layoutFor({ ...mascotTarget, ...MASCOT_SIZE });
    // Only an OPEN chat constrains where he ends up.
    const mascotFinal = chatVisible ? layout.mascot : mascotTarget;
    const finalRect: Rect = { ...mascotFinal, ...MASCOT_SIZE };

    const legs: Array<{ role: BuddyRole; win: BrowserWindow; from: Point; to: Point }> = [];
    const addLeg = (role: BuddyRole, w: BrowserWindow | null, to: Point) => {
      if (!w || w.isDestroyed()) return;
      const { x, y } = this.rectOf(w);
      // A plain click must not start a timer that moves windows onto themselves.
      if (Math.round(x) === Math.round(to.x) && Math.round(y) === Math.round(to.y)) return;
      legs.push({ role, win: w, from: { x, y }, to });
    };
    addLeg('mascot', win, mascotFinal);
    if (chatVisible) addLeg('chat', this.chat, layout.chat);
    // Bar follows its CSS visibility, not Electron's — see moveMascot.
    if (this.bar && !this.bar.isDestroyed() && this.barCssVisible) {
      addLeg('bar', this.bar, this.currentBarPosition(finalRect));
    }
    if (legs.length === 0) return;

    const t0 = Date.now();
    this.glideTimer = setInterval(() => {
      const t = Math.min(1, (Date.now() - t0) / ms);
      const ease = 1 - Math.pow(1 - t, 3);
      let alive = false;
      for (const leg of legs) {
        if (leg.win.isDestroyed()) continue;
        alive = true;
        this.place(leg.role, leg.win, {
          x: leg.from.x + (leg.to.x - leg.from.x) * ease,
          y: leg.from.y + (leg.to.y - leg.from.y) * ease,
        });
      }
      if (t >= 1 || !alive) {
        if (this.glideTimer) clearInterval(this.glideTimer);
        this.glideTimer = null;
      }
    }, 16);
  }

  /**
   * All three share one always-on-top level, so chat.show() raises the chat over the others. Bar first, then
   * the mascot (the chat overlaps his headroom). moveTop() does not focus.
   */
  private raiseSatellites(): void {
    if (this.bar && !this.bar.isDestroyed() && this.bar.isVisible()) this.bar.moveTop();
    if (this.mascot && !this.mascot.isDestroyed() && this.mascot.isVisible()) this.mascot.moveTop();
  }

  private applyBarVisible(visible: boolean): void {
    this.barCssVisible = visible;
    if (visible) {
      // showBar repositions first: the mascot may have moved while the bar was hidden.
      this.showBar();
      const bar = this.bar;
      if (bar && !bar.isDestroyed()) {
        bar.setIgnoreMouseEvents(false);
        // `under`: in tray style the bar hangs below the chat, so it draws its row at the TOP of its window.
        bar.webContents.send(IPC_BAR_STATE, { visible: true, under: this.style === 'tray' });
      }
    } else {
      const bar = this.bar;
      if (bar && !bar.isDestroyed()) {
        bar.webContents.send(IPC_BAR_STATE, { visible: false, under: this.style === 'tray' });
        // Click-through only after the CSS fade finishes.
        setTimeout(() => {
          if (this.bar && !this.bar.isDestroyed() && !this.barCssVisible) {
            this.bar.setIgnoreMouseEvents(true);
          }
        }, 180);
      }
    }
  }

  /**
   * May return before the mascot exists: with an unsettled work area the build is deferred (up to ~700ms on a
   * slow KDE login). getStatus() says visible:false until then; onStatusChanged settles it.
   */
  show(style: BuddyStyle = this.style): void {
    if (style === 'tray' && !this.deps.createTray) style = 'floating';
    // Tear down first, so a switch never leaves both a mascot and an icon.
    if (style !== this.style) {
      if (this.mascot || this.tray || this.pendingShow) this.hide();
      this.style = style;
    }
    if (this.style === 'tray' && this.tray) return;
    if (this.mascot && !this.mascot.isDestroyed()) {
      this.mascot.showInactive();
      return;
    }
    // Wait for the work area before building the first window: on Wayland a buddy placed without it stands on
    // the taskbar, and nothing ever corrects it.
    const area = this.deps.workArea;
    if (area) {
      if (!area.ready && !this.workAreaAwaited) {
        if (this.pendingShow) return;
        this.pendingShow = true;
        void area
          .refresh()
          .catch(() => { /* never rejects; an unresolved area falls back, it does not fail */ })
          .then(() => {
            this.workAreaAwaited = true;
            // hide() during the wait: don't bring him back.
            if (!this.pendingShow) return;
            this.pendingShow = false;
            this.show();
          });
        return;
      }
      // The taskbar may have changed since, unannounced.
      this.refreshWorkArea();
    }
    this.pendingShow = false;
    // Deliberately after the work-area wait: the tray's chat is positioned against it.
    if (this.style === 'tray') {
      this.tray = this.deps.createTray!({
        onToggleChat: () => this.toggleChat(),
        onSwitchToFloating: () => this.show('floating'),
        onHide: () => this.dismiss(),
      });
      this.tray.setAttention(this.attentionNeeded);
      this.dismissed = false;
      this.deps.onStatusChanged(this.getStatus());
      return;
    }
    const saved = this.deps.getPersistedPosition('mascot');
    const primary = this.primaryWorkArea();
    const defaultPos = { x: primary.x + primary.width - MASCOT_SIZE.width - 24, y: primary.y + primary.height - MASCOT_SIZE.height - 24 };
    const raw = saved ?? defaultPos;
    const display = screen.getDisplayMatching({ ...raw, ...MASCOT_SIZE }) ?? screen.getPrimaryDisplay();
    const clamped = clampToWorkArea(raw, MASCOT_SIZE, this.workAreaFor(display));
    // The screen he is laid out on now, so screenChanged acts only on a real change.
    this.lastScreenKey = JSON.stringify([display.bounds, this.workAreaFor(display)]);
    this.mascot = this.create('mascot', clamped);
    this.wireMascotLifecycle(this.mascot);
    // Born click-through (setMascotHit).
    this.setMascotHit(false);
    this.mascot.showInactive();
    const savedEdge = this.deps.getPersistedDock();
    if (savedEdge) {
      const mb = this.rectOf(this.mascot);
      const d = screen.getDisplayMatching(mb) ?? screen.getPrimaryDisplay();
      const flush = dockPosition(savedEdge, { x: mb.x, y: mb.y }, MASCOT_SIZE, this.workAreaFor(d));
      this.place('mascot', this.mascot, flush);
      // A buddy put away on an edge comes back put away: peeking is the resting state there.
      this.dockState = { mode: 'peeking', edge: savedEdge };
      // Renderer may not have loaded yet — replay state when it has.
      this.mascot.webContents.once('did-finish-load', () => this.pushMascotState());
      this.pushMascotState();
    }
    this.dismissed = false;
    this.deps.onStatusChanged(this.getStatus());
  }

  getStatus(): { dismissed: boolean; visible: boolean; style: BuddyStyle } {
    return {
      dismissed: this.dismissed,
      visible: !!(this.mascot && !this.mascot.isDestroyed()) || !!this.tray,
      // The tray menu changes style from main; Settings saves the preference from this broadcast.
      style: this.style,
    };
  }

  /** Hide-for-this-run (bar hide button, or the buddy was lost). Preference untouched. */
  dismiss(): void {
    this.hide();
    this.dismissed = true;
    this.deps.onStatusChanged(this.getStatus());
  }

  hide(): void {
    // The PERSISTED dock edge stays, so he comes back on it.
    if (this.glideTimer) { clearInterval(this.glideTimer); this.glideTimer = null; }
    if (this.chatHideTimer) { clearTimeout(this.chatHideTimer); this.chatHideTimer = null; }
    this.chatOpenIntent = false;
    this.pendingShow = false;
    this.dragging = false;
    this.dockState = FREE_DOCK;
    this.barVisibility.reset();
    this.barCssVisible = false;
    if (this.bar && !this.bar.isDestroyed()) this.bar.destroy();
    if (this.chat && !this.chat.isDestroyed()) this.chat.destroy();
    if (this.mascot && !this.mascot.isDestroyed()) this.mascot.destroy();
    this.tray?.destroy();
    this.tray = null;
    this.bar = null;
    this.chat = null;
    this.mascot = null;
    // Else setViewedSession(sameId) would early-return and never re-subscribe.
    this.viewedSessionId = null;
    // A disabled buddy isn't "hidden until restart"; dismiss() re-sets this after calling hide().
    this.dismissed = false;
    this.deps.onStatusChanged(this.getStatus());
  }

  /**
   * Animated close. `chatOpenIntent` flips false at once, so drags treat the chat as gone and a re-open wins
   * over the delayed hide. Does NOT reconcile the dock; callers do.
   */
  private closeChat(): void {
    if (!this.chat || this.chat.isDestroyed() || !this.chat.isVisible()) return;
    this.chatOpenIntent = false;
    this.chat.webContents.send(IPC_CHAT_STATE, { visible: false });
    const chatRef = this.chat;
    if (this.chatHideTimer) clearTimeout(this.chatHideTimer);
    this.chatHideTimer = setTimeout(() => {
      this.chatHideTimer = null;
      if (chatRef && !chatRef.isDestroyed() && chatRef === this.chat && !this.chatOpenIntent) {
        chatRef.hide();
      }
    }, 140);
    this.barVisibility.setChatOpen(false);
  }

  /** The bar's size button. The chat is re-laid out WITH the mascot: never clamp a buddy window alone. */
  toggleChatSize(): void {
    this.chatLarge = !this.chatLarge;
    this.deps.setPersistedChatSize?.(this.chatLarge ? 'large' : 'small');
    const chat = this.chat;
    if (chat && !chat.isDestroyed() && this.chatOpenIntent) {
      // Fade out, resize while invisible, grow back: the window system moves and resizes in two steps, which
      // shows as a sideways lurch.
      chat.webContents.send(IPC_CHAT_STATE, { visible: true, resize: 'out' });
      if (this.chatResizeTimer) clearTimeout(this.chatResizeTimer);
      this.chatResizeTimer = setTimeout(() => {
        this.chatResizeTimer = null;
        if (chat.isDestroyed() || chat !== this.chat || !this.chatOpenIntent) return;
        const layout = this.layoutFor();
        this.applyChatSize(chat, layout.chat);
        this.raiseSatellites();
        this.glideGroup(layout.mascot);
        this.placeByTray();
        chat.webContents.send(IPC_CHAT_STATE, { visible: true, resize: 'in', mascot: mascotSide(layout) });
      }, CHAT_RESIZE_FADE_MS);
    }
    this.pushChatSize();
  }

  /** Set the limits first: on Linux a non-resizable window pins its min/max to its size, so it could grow but
   *  not shrink. On native Wayland a window resizes itself (setSize). */
  private applyChatSize(win: BrowserWindow, at: Point): void {
    const { width, height } = this.sizeOf('chat');
    win.setMinimumSize(width, height);
    win.setMaximumSize(width, height);
    if (this.captionLive()) win.setSize(width, height);
    this.place('chat', win, at);
  }

  /** Tell the chat and the bar which size the chat is (the bar words its size button by it). */
  private pushChatSize(): void {
    const size = this.chatLarge ? 'large' : 'small';
    for (const w of [this.chat, this.bar]) if (w && !w.isDestroyed()) w.webContents.send(IPC_CHAT_SIZE, size);
  }

  toggleChat(): void {
    if (!this.chat || this.chat.isDestroyed()) {
      this.createChat();
      return;
    }
    // Intent, not visibility: a click during the exit fade means reopen.
    if (this.chatOpenIntent) {
      this.closeChat();
      this.syncEngagement(); // chat closed — sink back to peek unless attention holds him
    } else {
      if (this.chatHideTimer) { clearTimeout(this.chatHideTimer); this.chatHideTimer = null; }
      // Re-anchor first: he may have been dragged while the chat was hidden.
      this.chatOpenIntent = true;
      const layout = this.layoutFor();
      this.place('chat', this.chat, layout.chat);
      this.chat.show();
      this.chat.webContents.send(IPC_CHAT_STATE, { visible: true, mascot: mascotSide(layout) });
      this.barVisibility.setChatOpen(true);
      this.deps.onWatchedSessionChanged?.();
      this.syncEngagement();
      this.raiseSatellites();
      // The chat may need the space he was standing in.
      this.glideGroup(layout.mascot);
    }
  }

  /** `mascotRect` defaults to where he is; glideGroup passes where he will land. */
  private layoutFor(mascotRect?: Rect): GroupLayout {
    const mb = mascotRect ?? (this.mascot && !this.mascot.isDestroyed() ? this.rectOf(this.mascot) : null);
    if (!mb && this.tray) {
      // Taskbar style: no mascot to anchor to — the chat sits by the icon.
      const { chat } = this.trayLayout();
      return { mascot: chat, chat };
    }
    if (!mb) {
      const primary = this.primaryWorkArea();
      const chat = this.sizeOf('chat');
      const fallback = { x: primary.x + primary.width - chat.width - 24, y: primary.y + primary.height - chat.height - 24 };
      return { mascot: fallback, chat: fallback };
    }
    const display = screen.getDisplayMatching(mb) ?? screen.getPrimaryDisplay();
    return computeGroupLayout(mb, this.workAreaFor(display), this.sizeOf('chat'));
  }

  /** Taskbar style: placed on the icon's screen (primary where the OS won't say). */
  private trayLayout(): { chat: Point; bar: Point } {
    const icon = this.tray?.bounds() ?? null;
    const display = icon ? (screen.getDisplayMatching(icon) ?? screen.getPrimaryDisplay()) : screen.getPrimaryDisplay();
    return computeTrayLayout(icon, this.workAreaFor(display), this.sizeOf('chat'));
  }

  /** Taskbar style: put the chat and its button row by the icon. With no mascot nothing else moves the row. */
  private placeByTray(force = false): void {
    if (!this.tray) return;
    const { chat, bar } = this.trayLayout();
    this.place('chat', this.chat, chat, force);
    this.place('bar', this.bar, bar, force);
  }

  /** Move the chat's subscription from the previous session to the new one. */
  setViewedSession(sessionId: string): void {
    const prev = this.viewedSessionId;
    if (prev === sessionId) return;
    if (this.chat && !this.chat.isDestroyed()) {
      const wcId = this.chat.webContents.id;
      if (prev) this.deps.registry.unsubscribe(prev, wcId);
      this.deps.registry.subscribe(sessionId, wcId);
    }
    this.viewedSessionId = sessionId;
    this.deps.onWatchedSessionChanged?.();
  }

  getViewedSession(): string | null {
    return this.viewedSessionId;
  }

  /** The viewed session only while the chat is open: a reply finishing while it is shut must still turn blue. */
  watchedSession(): string | null {
    return this.chatOpenIntent && this.chat && !this.chat.isDestroyed() ? this.viewedSessionId : null;
  }

  /** Lets main.ts close the buddy with the last main window. */
  isBuddyWindow(win: BrowserWindow): boolean {
    return win === this.mascot || win === this.chat || win === this.bar;
  }

  getMascotWindow(): BrowserWindow | null { return this.mascot; }
  getChatWindow(): BrowserWindow | null { return this.chat; }
  getBarWindow(): BrowserWindow | null { return this.bar; }

  // For screen capture, which hides every buddy window first.
  captureWindows(): BrowserWindow[] {
    return [this.mascot, this.chat, this.bar].filter((w): w is BrowserWindow => !!w && !w.isDestroyed());
  }
  chatWebContents(): Electron.WebContents | null {
    return this.chat && !this.chat.isDestroyed() ? this.chat.webContents : null;
  }

  /**
   * The renderer's drag entry point. `localDx/Dy` is how far the cursor strayed from the grab pixel, measured
   * INSIDE the mascot window. Never use renderer screen coordinates: on Wayland the window origin stays 0,0
   * and the buddy bounces between two points.
   */
  moveMascotFromPointer(localDx: number, localDy: number): void {
    if (!this.mascot || this.mascot.isDestroyed()) return;
    if (!Number.isFinite(localDx) || !Number.isFinite(localDy)) return;
    const here = this.rectOf(this.mascot);
    this.moveMascot(here.x + localDx, here.y + localDy);
  }

  /** Move him to an absolute position, clamped. (CSS app-region drag would swallow clicks on Windows.) */
  moveMascot(targetX: number, targetY: number): void {
    if (!this.mascot || this.mascot.isDestroyed()) return;
    // A live drag cancels any in-flight snap glide.
    if (this.glideTimer) { clearInterval(this.glideTimer); this.glideTimer = null; }
    // Once per gesture, never once per frame.
    if (!this.dragging) {
      this.dragging = true;
      this.refreshWorkArea();
    }
    const { x: oldX, y: oldY } = this.rectOf(this.mascot);
    const raw = { x: targetX, y: targetY };
    const display = screen.getDisplayMatching({ ...raw, ...MASCOT_SIZE }) ?? screen.getPrimaryDisplay();
    const wa = this.workAreaFor(display);
    // Intent, not isVisible(): a closing chat is already gone to a drag.
    const chatOpen = !!(this.chatOpenIntent && this.chat && !this.chat.isDestroyed());
    let clamped = clampToWorkArea(raw, MASCOT_SIZE, wa);

    if (chatOpen) {
      // Shoving him all the way to an edge means "put him away": close the chat and peek.
      const shove = detectSnapEdge(clamped, MASCOT_SIZE, wa, PEEK_PAST_EDGE_PX);
      if (shove) {
        this.closeChat(); // fades chat + bar out; chatOpenIntent flips false now
        this.dispatchDock({ type: 'drag-peek', edge: shove });
        const pos = dockPosition(shove, clamped, MASCOT_SIZE, wa);
        this.place('mascot', this.mascot, pos);
        return;
      }
      if (this.dockState.mode !== 'free') this.dispatchDock({ type: 'drag-start' });
      // Horizontal pin only: pinning Y would leave a sliver to drag in. Release reconciles vertical.
      const range = mascotXRangeForChat({ ...clamped, ...MASCOT_SIZE }, wa);
      clamped = { x: Math.max(range.min, Math.min(clamped.x, range.max)), y: clamped.y };
    } else {
      // Chat closed: live edge-peek, with 2.5× hysteresis so he can't flutter at the boundary.
      const peeking = this.dockState.mode === 'peeking';
      const threshold = peeking ? SNAP_THRESHOLD_PX * 2.5 : SNAP_THRESHOLD_PX;
      const edge = detectSnapEdge(clamped, MASCOT_SIZE, wa, threshold);
      if (edge) {
        this.dispatchDock({ type: 'drag-peek', edge });
        const pos = dockPosition(edge, clamped, MASCOT_SIZE, wa);
        this.place('mascot', this.mascot, pos);
        return; // flush against the edge; chat closed → no satellites to follow
      }
      this.dispatchDock({ type: 'drag-start' }); // in open space → free/idle
    }
    // Rounded so the delta below is the one he actually moved (HiDPI pointers are fractional).
    const newX = Math.round(clamped.x);
    const newY = Math.round(clamped.y);
    this.place('mascot', this.mascot, { x: newX, y: newY });
    // The chat follows by the delta he actually moved. A hidden chat is not moved (it re-anchors on show):
    // each extra window move per pointermove adds drag latency on Windows.
    const actualDx = newX - oldX;
    const actualDy = newY - oldY;
    if ((actualDx !== 0 || actualDy !== 0) && this.chat && !this.chat.isDestroyed() && chatOpen) {
      const cb = this.rectOf(this.chat);
      const chatRaw = { x: cb.x + actualDx, y: cb.y + actualDy };
      const chatSize = this.sizeOf('chat');
      const chatDisplay = screen.getDisplayMatching({ ...chatRaw, ...chatSize }) ?? screen.getPrimaryDisplay();
      const chatClamped = clampToWorkArea(chatRaw, chatSize, this.workAreaFor(chatDisplay));
      this.place('chat', this.chat, chatClamped);
    }
    // CSS visibility, not isVisible(). Recomputed so the bar can flip above at a bottom edge.
    if (this.bar && !this.bar.isDestroyed() && this.barCssVisible) {
      const pos = this.currentBarPosition();
      this.place('bar', this.bar, pos);
    }
  }

  /** Always reposition before showing: he may have moved while the chat was closed. */
  private showBar(): void {
    const pos = this.currentBarPosition();
    if (!this.bar || this.bar.isDestroyed()) {
      this.bar = this.create('bar', pos);
      this.wireBarLifecycle(this.bar);
      // The first reveal races page load: re-push once the page is listening.
      this.bar.webContents.once('did-finish-load', () => {
        if (this.bar && !this.bar.isDestroyed()) {
          this.bar.webContents.send(IPC_BAR_STATE, { visible: this.barCssVisible, under: this.style === 'tray' });
          this.pushChatSize();
        }
      });
    } else {
      this.place('bar', this.bar, pos);
    }
    if (!this.bar.isVisible()) this.bar.showInactive();
  }

  /** `mascotRect` defaults to where he is; with no mascot, bottom-right of the primary display. */
  private currentBarPosition(mascotRect?: Rect): Point {
    const mb = mascotRect ?? (this.mascot && !this.mascot.isDestroyed() ? this.rectOf(this.mascot) : null);
    if (!mb && this.tray) return this.trayLayout().bar;
    if (!mb) {
      const primary = this.primaryWorkArea();
      return {
        x: primary.x + primary.width - BAR_SIZE.width - 24,
        y: primary.y + primary.height - BAR_SIZE.height - 24,
      };
    }
    const display = screen.getDisplayMatching(mb) ?? screen.getPrimaryDisplay();
    return computeBarPosition(mb, this.workAreaFor(display));
  }

  // A crash dismisses (not just hides) in all three: Settings then says "Hidden until restart" with Show now,
  // where hide() alone left it saying "on" with no buddy.
  private wireBarLifecycle(win: BrowserWindow): void {
    win.webContents.on('render-process-gone', (_evt, details) => {
      if (details.reason !== 'clean-exit') this.dismiss();
    });
    win.on('closed', () => { this.bar = null; });
  }

  // True while the user intends the chat visible (it lags during the exit animation).
  private chatOpenIntent = false;
  private chatHideTimer: ReturnType<typeof setTimeout> | null = null;
  /** The size button's pause while the panel is faded out (toggleChatSize). */
  private chatResizeTimer: ReturnType<typeof setTimeout> | null = null;

  private createChat(): void {
    this.chatOpenIntent = true;
    // Always anchored to the mascot; no chat position is saved.
    const layout = this.layoutFor();
    this.chat = this.create('chat', layout.chat);
    this.wireChatLifecycle(this.chat);
    // The window is built at the small size.
    if (this.chatLarge) this.applyChatSize(this.chat, layout.chat);
    // A send before the page listens is dropped, so the first open's cue waits for the load.
    const chatWin = this.chat;
    chatWin.webContents.once('did-finish-load', () => {
      if (chatWin.isDestroyed() || chatWin !== this.chat) return;
      chatWin.webContents.send(IPC_CHAT_STATE, { visible: true, mascot: mascotSide(this.layoutFor()) });
      this.pushChatSize();
    });
    // A session chosen before this window existed: subscribe now, or the chat draws empty.
    if (this.viewedSessionId) {
      this.deps.registry.subscribe(this.viewedSessionId, this.chat.webContents.id);
    }
    this.chat.show();
    this.chat.focus();
    this.barVisibility.setChatOpen(true);
    this.deps.onWatchedSessionChanged?.();
    this.syncEngagement();
    // chat.focus() may have raised the chat over the bar.
    this.raiseSatellites();
    this.glideGroup(layout.mascot);
  }

  private wireMascotLifecycle(win: BrowserWindow): void {
    // place() only knows what the app asked for. Off the caption path 'move' also reports moves it didn't make
    // (Meta+drag on KDE X11) and positions the OS adjusted.
    if (!this.captionLive()) {
      win.on('move', () => {
        if (win.isDestroyed()) return;
        const b = win.getBounds(); // sanctioned-real-bounds
        this.pos.mascot = { x: b.x, y: b.y };
        this.persistMascot();
      });
    }
    // Replay dock state on every page load: a renderer reload (crash
    // recovery, dev hot reload) resets the component's local state and there
    // is no pull-side getter — without this a docked/peeking mascot renders
    // free until the next dock transition.
    win.webContents.on('did-finish-load', () => {
      if (!win.isDestroyed()) win.webContents.send(IPC_MASCOT_STATE, this.dockState);
    });
    // Catch non-clean teardowns (crashes, OOM, force-kill). Clean renderer
    // reloads during `npm run dev` fire with reason === 'clean-exit' — those
    // should NOT trigger hide(), otherwise the buddy vanishes on every hot
    // reload in dev mode.
    win.webContents.on('render-process-gone', (_evt, details) => {
      if (details.reason !== 'clean-exit') this.dismiss();
    });
    // OS-level close (force-quit via Task Manager or app exit). Clear our
    // ref so show() doesn't try to operate on a destroyed BrowserWindow and
    // hide() doesn't double-destroy.
    win.on('closed', () => { this.mascot = null; });
  }

  private wireChatLifecycle(win: BrowserWindow): void {
    // WHY no move-persistence here: chat position was written but never
    // read — the chat is always re-anchored to the mascot on show. Dead
    // code removed; persistence keys narrowed to 'mascot' in the deps.
    win.webContents.on('render-process-gone', (_evt, details) => {
      if (details.reason !== 'clean-exit') this.dismiss();
    });
    win.on('closed', () => {
      this.chat = null;
      // An OS-closed chat (not a toggle) must tell the tracker, or the action bar is stranded with no chat.
      this.barVisibility.setChatOpen(false);
      this.syncEngagement();
    });
  }
}

function debounce<T extends (...a: any[]) => void>(fn: T, ms: number): T {
  let t: NodeJS.Timeout | null = null;
  return ((...args: any[]) => {
    if (t) clearTimeout(t);
    t = setTimeout(() => fn(...args), ms);
  }) as T;
}

/** Which side of the chat the mascot is on, so the chat window grows out of him. */
function mascotSide(layout: GroupLayout): 'above' | 'below' {
  return layout.chat.y >= layout.mascot.y ? 'above' : 'below';
}
