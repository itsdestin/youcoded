// Moving a session between windows: detach, live tear-off, cross-window drag and claim-pending. All desktopOnly.
// Session traffic is routed by windowRegistry.getOwner(); these transfer ownership. main.ts hands over its window
// plumbing through bindDetach.
import { screen, type BrowserWindow } from 'electron';
import { IPC } from '../../shared/backend-contract';
import type { SessionOwnershipAcquired } from '../../shared/types';
import { validateHandoffDraft, type DetachedHandoffDraft } from '../../shared/handoff-draft';
import type { PendingAcquireQueue } from '../pending-acquire';
import { markRendererReady, sendToRenderer } from '../renderer-recovery';
import { bringForward } from '../live-window';
import type { AudienceFills } from '../audience-fill';
import type { WindowRegistry } from '../window-registry';
import type { SessionManager } from '../session-manager';
import { log } from '../logger';
import { defineChannel, type MainChannelDef } from './channel-def';

/** How long a source window gets to hand over its unsent message before the move goes on without it. */
const DRAFT_ASK_MS = 1_000;

/** The calling window's web contents, as an ipcMain event carries it. */
type Evt = { sender: { id: number } };

export interface DetachDeps {
  windowRegistry: WindowRegistry;
  sessionManager: Pick<SessionManager, 'getSession'>;
  pendingAcquire: PendingAcquireQueue<SessionOwnershipAcquired>;
  /** Holds an inheriting window's pushes until its fill (session:open) is answered. */
  fills?: AudienceFills;
  createAppWindow(opts: { x: number; y: number; width: number; height: number; inactive?: boolean }): BrowserWindow;
  windowFromWcId(id: number): BrowserWindow | null | undefined;
}

function makeOps(deps: DetachDeps) {
  const { windowRegistry, sessionManager, pendingAcquire, fills, createAppWindow, windowFromWcId } = deps;
  // Renderer PULLS what it inherited once mounted: Electron drops a send to a window with no listener yet.
  // Before the pull, transfers queue; after, they push, so each arrives exactly once.
  const claimPending = (evt: Evt) => {
    markRendererReady(evt.sender.id);
    return pendingAcquire.claim(evt.sender.id);
  };

  // The message box lives in the source window, so ask it. WHY here and not at each drag and menu: one place
  // covers every route, including a chat pulled over from another window.
  async function draftFrom(srcWindowId: number, sessionId: string): Promise<DetachedHandoffDraft | undefined> {
    const wc = windowFromWcId(srcWindowId)?.webContents;
    if (!wc || wc.isDestroyed()) return undefined;
    let timer: NodeJS.Timeout | undefined;
    try {
      const value = await Promise.race([
        wc.executeJavaScript(`window.__youcodedMovingDraft?.(${JSON.stringify(sessionId)})`),
        new Promise((r) => { timer = setTimeout(r, DRAFT_ASK_MS); }),
      ]);
      const draft = validateHandoffDraft(value);
      return draft && (draft.text || draft.attachments.length) ? draft : undefined;
    } catch (e) {
      log('WARN', 'Detach', 'Could not read the unsent message', { error: String(e) });
      return undefined;
    } finally { clearTimeout(timer); }
  }

  // Move a session between windows; refuses a stale source claim.
  async function transferOwnership(sessionId: string, srcWindowId: number, targetWindowId: number, freshWindow: boolean,
    given?: DetachedHandoffDraft): Promise<boolean> {
    const draft = given ?? await draftFrom(srcWindowId, sessionId);
    const info = sessionManager.getSession(sessionId);
    if (!info) return false;
    // A phone-started chat has no owner: the window the user acted in takes it first,
    // or the move is refused and the new window opens empty.
    if (windowRegistry.getOwner(sessionId) === undefined) windowRegistry.assignSession(sessionId, srcWindowId);
    if (!windowRegistry.transferSession(sessionId, srcWindowId, targetWindowId)) return false;
    // Hold pushes until the target's session:open is answered, or they apply to a session with no
    // history and overlap the answer (audience-fill.ts).
    fills?.begin(`w${targetWindowId}`, sessionId);
    const src = windowFromWcId(srcWindowId);
    const tgt = windowFromWcId(targetWindowId);
    // WHY draftMoved: the source forgets its copy only when the words really went along.
    sendToRenderer(src?.webContents, IPC.SESSION_OWNERSHIP_LOST, [{ sessionId, draftMoved: !!draft }]);
    // Copy: never mutate SessionManager's SessionInfo with the unsent draft.
    const payload = { sessionId, sessionInfo: draft
      ? { ...info, initialInput: draft.text, initialAttachments: draft.attachments } : info, freshWindow };
    // A window that has not pulled yet has no listener: queue for its pull.
    if (pendingAcquire.isReady(targetWindowId) && sendToRenderer(tgt?.webContents, IPC.SESSION_OWNERSHIP_ACQUIRED, [payload])) {
      // Delivered to the listening page; otherwise retain it for the next claim.
    } else {
      pendingAcquire.enqueue(targetWindowId, payload);
    }
    return true;
  }

  // A refused move would leave the new window empty forever.
  function closeIfRefused(moved: boolean, win: BrowserWindow) {
    if (!moved && !win.isDestroyed()) win.close();
  }

  // Close an emptied window, unless it is the last one.
  function maybeAutoCloseEmpty(windowId: number) {
    if (windowRegistry.sessionsForWindow(windowId).length > 0) return;
    if (windowRegistry.getWindowIds().length <= 1) return;
    windowFromWcId(windowId)?.close();
  }

  // Approximate position of the first pill in a new window (DIPs, tuned on Windows), so the cursor
  // lands over the pill.
  const DETACHED_FIRST_PILL_X = 96;
  const DETACHED_FIRST_PILL_Y = 12;

  const computeDetachedWindowPos = (screenX: number, screenY: number, offsetX: number, offsetY: number) => ({
    x: Math.round(screenX - DETACHED_FIRST_PILL_X - offsetX),
    y: Math.round(screenY - DETACHED_FIRST_PILL_Y - offsetY),
  });

  // Live tear-off state. The source window is closed only on release: closing it mid-drag
  // leaves the new window stuck click-through.
  let liveDragWindowId: number | null = null;
  let liveDragSourceId: number | null = null;
  let liveDragOffset: { x: number; y: number } = { x: 40, y: 12 };
  // The measured first-pill position, replacing the guess above.
  let measuredFirstPillX: number = DETACHED_FIRST_PILL_X;
  let measuredFirstPillY: number = DETACHED_FIRST_PILL_Y;

  // The OS delivers pointer events only to the active window, so broadcast the cursor
  // (~30Hz) while a pill is dragged.
  let cursorTicker: NodeJS.Timeout | null = null;
  function stopCursorTicker() {
    if (cursorTicker) { clearInterval(cursorTicker); cursorTicker = null; }
  }

  // An ended chat stays on screen with nothing behind it: a new window would open only to be closed at once.
  const ended = (sessionId: string) => !sessionManager.getSession(sessionId);

  // "Launch in new window", and drops outside any window.
  const openDetached = async (evt: Evt, { sessionId, draft }: { sessionId: string; draft?: unknown }): Promise<void> => {
    // A malformed optional draft must never be silently discarded by a move.
    const safeDraft = draft === undefined ? undefined : validateHandoffDraft(draft);
    if (draft !== undefined && !safeDraft) return;
    if (ended(sessionId)) return;
    const { x, y } = screen.getCursorScreenPoint();
    const newWin = createAppWindow({ x: x - 60, y: y - 40, width: 900, height: 700 });
    const moved = await transferOwnership(sessionId, evt.sender.id, newWin.webContents.id, /*freshWindow*/ true, safeDraft ?? undefined);
    closeIfRefused(moved, newWin);
    maybeAutoCloseEmpty(evt.sender.id);
  };

  // Cursor left the source window while dragging.
  const detachStart = async (evt: Evt, payload: { sessionId: string; screenX: number; screenY: number }): Promise<void> => {
    if (ended(payload.sessionId)) return;
    const newWin = createAppWindow({ x: payload.screenX - 60, y: payload.screenY - 40, width: 900, height: 700 });
    stopCursorTicker(); // before the wait below, so it never stops a later drag's ticker
    const moved = await transferOwnership(payload.sessionId, evt.sender.id, newWin.webContents.id, /*freshWindow*/ true);
    closeIfRefused(moved, newWin);
    maybeAutoCloseEmpty(evt.sender.id);
  };

  const detachLive = (evt: Evt, payload: { sessionId: string; offsetX?: number; offsetY?: number }): { windowId: number } => {
    if (ended(payload.sessionId)) return { windowId: -1 };
    // Cursor from main (DIPs): renderer screenX/Y can be physical pixels on scaled Windows.
    const cursor = screen.getCursorScreenPoint();
    liveDragOffset = { x: payload.offsetX ?? 40, y: payload.offsetY ?? 12 };
    const pos = computeDetachedWindowPos(cursor.x, cursor.y, liveDragOffset.x, liveDragOffset.y);
    // inactive: the source window must keep receiving pointer events.
    const newWin = createAppWindow({ x: pos.x, y: pos.y, width: 900, height: 700, inactive: true });
    // Click-through so the source keeps getting pointermove; SESSION_DRAG_ENDED undoes it.
    try { newWin.setIgnoreMouseEvents(true, { forward: true }); } catch { /* older electron */ }
    const newId = newWin.webContents.id;
    liveDragWindowId = newId;
    liveDragSourceId = evt.sender.id;
    // WHY not awaited: the move waits for the source's unsent message, and a release that beat this reply counted
    // as a plain drop and opened a second window.
    void transferOwnership(payload.sessionId, evt.sender.id, newId, /*freshWindow*/ true).then((moved) => {
      if (moved) return;
      // Nothing moved, so there is no drag to follow: drop the empty window and its drag bookkeeping.
      if (liveDragWindowId === newId) { liveDragWindowId = null; liveDragSourceId = null; }
      closeIfRefused(moved, newWin);
    }).catch((e) => log('ERROR', 'Detach', 'Could not move the chat', { error: String(e) }));
    // maybeAutoCloseEmpty(source) waits for SESSION_DRAG_ENDED: closing it now means no pointerup.

    // Once mounted, measure the real first pill and re-anchor the window under the cursor
    // (header layouts vary).
    newWin.webContents.once('did-finish-load', () => {
      // Small delay so React mounts and the pill paints before we measure.
      setTimeout(async () => {
        if (newWin.isDestroyed() || liveDragWindowId !== newWin.webContents.id) return;
        try {
          const pillRect = await newWin.webContents.executeJavaScript(
            `(() => { const el = document.querySelector('[data-session-idx]'); if (!el) return null; const r = el.getBoundingClientRect(); return { left: r.left, top: r.top, width: r.width, height: r.height }; })()`,
          );
          if (!pillRect) return;
          const cursor = screen.getCursorScreenPoint();
          const correctedX = Math.round(cursor.x - pillRect.left - liveDragOffset.x);
          const correctedY = Math.round(cursor.y - pillRect.top - liveDragOffset.y);
          measuredFirstPillX = pillRect.left;
          measuredFirstPillY = pillRect.top;
          newWin.setPosition(correctedX, correctedY);
        } catch { /* measurement is best-effort; constants fall back */ }
      }, 80);
    });

    return { windowId: newWin.webContents.id };
  };

  // Follow the cursor; the renderer only signals that a frame happened.
  const dragWindowMove = (): void => {
    if (liveDragWindowId === null) return;
    const win = windowFromWcId(liveDragWindowId);
    if (!win || win.isDestroyed()) return;
    const cursor = screen.getCursorScreenPoint();
    win.setPosition(
      Math.round(cursor.x - measuredFirstPillX - liveDragOffset.x),
      Math.round(cursor.y - measuredFirstPillY - liveDragOffset.y),
    );
  };

  // Drop landed on another window's SessionStrip — move ownership there.
  const dragDropped = async (evt: Evt, payload: { sessionId: string; targetWindowId: number; insertIndex: number }): Promise<void> => {
    // Without this a crashed tab dragged away closes its own window: it owns no live chat.
    if (ended(payload.sessionId)) { stopCursorTicker(); return; }
    stopCursorTicker();
    await transferOwnership(payload.sessionId, evt.sender.id, payload.targetWindowId, /*freshWindow*/ false);
    maybeAutoCloseEmpty(evt.sender.id);
  };

  // ── 'html-drag' tear-off (Linux/Wayland) ──────────────────────────────────
  //
  // On Wayland every screen coordinate above is zero, so the pill is a browser-native drag (no
  // webContents.startDrag: see session-drag-model.ts) and the TARGET window claims the session.
  // Security: the source comes from the registry, never the payload.
  const dragAdopt = async (evt: Evt, payload: { sessionId: string }): Promise<void> => {
    const from = windowRegistry.getOwner(payload.sessionId);
    if (from == null || from === evt.sender.id) return;
    await transferOwnership(payload.sessionId, from, evt.sender.id, /*freshWindow*/ false);
    maybeAutoCloseEmpty(from);
  };

  // Chromium ignores a window's mouse and keyboard while it believes a drag is running, and only the debugger
  // protocol can end one from here. The page then gets an ordinary dragend.
  const releaseStuckDrag = async (evt: Evt): Promise<void> => {
    const wc = windowFromWcId(evt.sender.id)?.webContents;
    if (!wc || wc.isDestroyed()) return;
    const attach = !wc.debugger.isAttached();
    try {
      if (attach) wc.debugger.attach('1.3');
      await wc.debugger.sendCommand('Input.dispatchDragEvent', { type: 'dragCancel', x: 0, y: 0, data: { items: [], dragOperationsMask: 0 } });
      log('WARN', 'Detach', 'Released a drag the desktop never started');
    } catch (e) {
      log('ERROR', 'Detach', 'Could not release a stuck drag', { error: String(e) });
    } finally {
      if (attach && !wc.isDestroyed() && wc.debugger.isAttached()) wc.debugger.detach();
    }
  };

  // Switcher picked a session in another window.
  const focusAndSwitch = ({ windowId, sessionId }: { windowId: number; sessionId: string }): void => {
    const info = sessionManager.getSession(sessionId);
    const win = windowFromWcId(windowId);
    if (!win || !info) return;
    bringForward(win);
    // refocusOnly tells the target its state already has this session — just switch active.
    win.webContents.send(IPC.SESSION_OWNERSHIP_ACQUIRED, { sessionId, sessionInfo: info, freshWindow: false, refocusOnly: true });
  };

  const dragStarted = (): void => {
    stopCursorTicker();
    cursorTicker = setInterval(() => {
      const { x, y } = screen.getCursorScreenPoint();
      for (const wid of windowRegistry.getWindowIds()) {
        windowFromWcId(wid)?.webContents.send(IPC.CROSS_WINDOW_CURSOR, { screenX: x, screenY: y });
      }
    }, 33);
  };

  const dragEnded = (): void => {
    stopCursorTicker();
    // Make the live-detached window clickable again.
    if (liveDragWindowId !== null) {
      const win = windowFromWcId(liveDragWindowId);
      if (win && !win.isDestroyed()) {
        try { win.setIgnoreMouseEvents(false); } catch { /* ignore */ }
        win.focus();
      }
      liveDragWindowId = null;
    }
    // Now safe to close an emptied source window.
    if (liveDragSourceId !== null) {
      maybeAutoCloseEmpty(liveDragSourceId);
      liveDragSourceId = null;
    }
    measuredFirstPillX = DETACHED_FIRST_PILL_X;
    measuredFirstPillY = DETACHED_FIRST_PILL_Y;
  };

  // Which window's strip contains the cursor: the source picks re-dock or detach from this.
  const dropResolve = async (): Promise<{ targetWindowId: number | null }> => {
    const { x, y } = screen.getCursorScreenPoint();
    for (const wid of windowRegistry.getWindowIds()) {
      const win = windowFromWcId(wid);
      if (!win || win.isDestroyed()) continue;
      try {
        const hit = await win.webContents.executeJavaScript(
          `(() => {
            const el = document.querySelector('[data-session-strip]');
            if (!el) return false;
            const r = el.getBoundingClientRect();
            const lx = ${x} - window.screenX;
            const ly = ${y} - window.screenY;
            return (lx >= r.left && lx <= r.right && ly >= r.top && ly <= r.bottom);
          })()`,
        );
        if (hit) return { targetWindowId: wid };
      } catch { /* window not ready — skip */ }
    }
    return { targetWindowId: null };
  };

  return { claimPending, openDetached, detachStart, detachLive, dragWindowMove, dragDropped, dragAdopt, releaseStuckDrag, focusAndSwitch, dragStarted, dragEnded, dropResolve };
}

let ops: ReturnType<typeof makeOps> | null = null;
export function bindDetach(deps: DetachDeps): void { ops = makeOps(deps); }
const need = () => { if (!ops) throw new Error('window detach is not ready'); return ops; };
const evtOf = (ctx: { sender?: { id: number } }): Evt => ({ sender: ctx.sender ?? { id: -1 } });

export const detachChannels: MainChannelDef[] = [
  defineChannel({ name: IPC.DETACH_CLAIM_PENDING, kind: 'handle', desktopOnly: true, handler: (_p, ctx) => need().claimPending(evtOf(ctx)) }),
  defineChannel({ name: IPC.WINDOW_OPEN_DETACHED, kind: 'on', desktopOnly: true, handler: (p, ctx) => need().openDetached(evtOf(ctx), p) }),
  defineChannel({ name: IPC.SESSION_DETACH_START, kind: 'on', desktopOnly: true, handler: (p, ctx) => need().detachStart(evtOf(ctx), p) }),
  defineChannel({ name: IPC.SESSION_DETACH_LIVE, kind: 'handle', desktopOnly: true, handler: (p, ctx) => need().detachLive(evtOf(ctx), p) }),
  defineChannel({ name: IPC.SESSION_DRAG_WINDOW_MOVE, kind: 'on', desktopOnly: true, handler: () => need().dragWindowMove() }),
  defineChannel({ name: IPC.SESSION_DRAG_DROPPED, kind: 'on', desktopOnly: true, handler: (p, ctx) => need().dragDropped(evtOf(ctx), p) }),
  defineChannel({ name: IPC.SESSION_DRAG_ADOPT, kind: 'on', desktopOnly: true, handler: (p, ctx) => need().dragAdopt(evtOf(ctx), p) }),
  defineChannel({ name: IPC.SESSION_DRAG_RELEASE_STUCK, kind: 'on', desktopOnly: true, handler: (_p, ctx) => need().releaseStuckDrag(evtOf(ctx)) }),
  defineChannel({ name: IPC.WINDOW_FOCUS_AND_SWITCH, kind: 'on', desktopOnly: true, handler: (p) => need().focusAndSwitch(p) }),
  defineChannel({ name: IPC.SESSION_DRAG_STARTED, kind: 'on', desktopOnly: true, handler: () => need().dragStarted() }),
  defineChannel({ name: IPC.SESSION_DRAG_ENDED, kind: 'on', desktopOnly: true, handler: () => need().dragEnded() }),
  defineChannel({ name: IPC.SESSION_DROP_RESOLVE, kind: 'handle', desktopOnly: true, handler: () => need().dropResolve() }),
];
