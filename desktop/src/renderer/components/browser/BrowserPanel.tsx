// The Browser panel: the chat's right-side slot showing what the assistant's browser is doing. The person
// can browse here too; signing in is steered to a real window ("Show window"), where password managers,
// passkeys and 2FA work. A hidden browser lays pages out to the picture's size.
//
// Hidden means idle (performance rule 2): mounted only while open in the visible chat, asks for pictures
// only while the app window is shown, and writes each straight to the <img> (no React state per frame),
// then acknowledges it.
import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { BrowserInfo, BrowserInputEvent, BrowserPicker, BrowserSessionState } from '../../../shared/browser-types';
import { closeBrowserPane, toggleBrowserExpanded, useBrowserExpanded, useBrowserState } from '../../state/browser-store';
import { Button, Callout, Dialog, DocumentTabs, EmptyState, ErrorState, FieldError, LoadingState, TextInput, ZoomPill } from '../ui';
import { PanelIconButton } from '../panel-icon-button';
import { BackIcon, ForwardIcon, GlobeIcon, ReloadIcon, StopIcon } from '../Icons';
import BrailleSpinner from '../BrailleSpinner';
import { ScreenMark, useScreenOpen } from '../../shoot-mode';
import { useNarrowViewport } from '../../hooks/use-narrow-viewport';
import { plainMessage } from '../../utils/ipc-error';
import BrowserAskCard, { BrowserDownloadFailed, BrowserDownloadProgress } from './BrowserAskCard';
import { MenuIcon } from '../context-menu/menu-icons';
import { addPagePicture, askAboutPage } from './ask-about-page';
import { shortcutLetter } from '../../utils/shortcut-letter';
import { isRemoteMode } from '../../platform';
import { isAppleTouch } from '../../android-page';
import { prefersTouchInput } from '../../utils/touch-input';
import { REMOTE_RECONNECTED_EVENT } from '../../remote-events';
import { useOnRemoteReconnect } from '../../hooks/useOnRemoteReconnect';
import { TYPING_SEED, typingSteps } from './soft-typing';
import { revealFromChat } from '../../utils/chat-shell';

/** A phone or tablet using the computer's browser. Never the computer's own touchscreen. */
const onPhone = () => isRemoteMode() && prefersTouchInput();

/** The page ends above a keyboard that covers it. The chat's own keyboard (--vvp-offset) lifts the message box instead. */
const CLEAR_OF_KEYBOARD = { paddingBottom: 'calc(0.5rem + max(0px, var(--kb-offset, 0px) - var(--vvp-offset, 0px) - var(--bottom-chrome-height, 0px)))' };

const dismissedDownloads = new Set<number>();

/** The person's newest download: under way, saved (with where it is) or failed. */
function DownloadNotice({ sessionId, download: d }: { sessionId: string; download: NonNullable<BrowserSessionState['download']> }) {
  const [, redraw] = useState(0);
  if (dismissedDownloads.has(d.id)) return null;
  const file = d.status === 'done' ? d.path : undefined;
  return (
    <Callout tone={d.status === 'failed' ? 'danger' : 'info'} compact className="mx-3 my-2" role="status"
      actions={file && !isRemoteMode() ? <Button variant="secondary" size="sm" onClick={() => revealFromChat(sessionId, file)}>Show in folder</Button>
        : d.status === 'saving' ? <Button variant="secondary" size="sm" onClick={() => void bridge().open({ sessionId, cancelDownload: d.id }).catch((err) => announceFailed('cancel the download', err))}>Cancel</Button>
        : undefined}
      onDismiss={d.status === 'saving' ? undefined : () => { dismissedDownloads.add(d.id); redraw((n) => n + 1); }}>
      <span className="break-all">{d.status === 'saving' ? `Downloading ${d.name}…` : d.status === 'done' ? `Downloaded ${d.name}${isRemoteMode() ? ' to your computer' : ''}` : `Couldn't download ${d.name}.`}</span>
    </Callout>
  );
}

/** A website's pop-up, raised by the person's own click. Closing it means Cancel. */
function PageQuestion({ sessionId, question }: { sessionId: string; question: NonNullable<BrowserSessionState['dialog']> }) {
  const [text, setText] = useState(question.value ?? '');
  const asks = question.kind === 'prompt';
  const message = question.kind === 'alert';
  const leaving = question.kind === 'beforeunload';
  const answer = (ok: boolean) => void bridge().open({ sessionId, dialog: { id: question.id, ok, ...(asks && ok ? { text } : {}) } })
    .catch(() => undefined); // benign: unanswered, it is cancelled after a minute
  return (
    <Dialog open onClose={() => answer(false)} title={leaving ? 'Leave this page?' : message ? 'This page says' : 'This page asks'} size="prompt"
      noScreen="a website's own question inside the Browser panel; pinned by BrowserPanel.test.tsx">
      <p className="text-sm text-fg-2 whitespace-pre-wrap break-words">{question.message}</p>
      {asks && (
        <TextInput className="w-full mt-3" aria-label="Your answer" autoFocus value={text} onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => { if (e.key === 'Enter' && !e.nativeEvent.isComposing) { e.preventDefault(); answer(true); } }} />
      )}
      <div className="flex justify-end gap-2 mt-4">
        {question.repeated && (
          <Button variant="secondary" className="mr-auto" onClick={() => void bridge().open({ sessionId, dialog: { id: question.id, ok: false, closeTab: true } })
            .catch((err) => announceFailed('close the tab', err))}>Close tab</Button>
        )}
        {!message && <Button variant="secondary" onClick={() => answer(false)}>Cancel</Button>}
        <Button variant="primary" onClick={() => answer(true)}>{leaving ? 'Leave' : 'OK'}</Button>
      </div>
    </Dialog>
  );
}

// Not saved: hiding the notice lasts until the next launch, so "no extra protection" is never hidden for good.
let sandboxNoticeDismissedThisLaunch = false;

/** The "extra protection is off" notice: the shared Callout, explanation under Details, ✕ to hide. */
function SandboxNotice({ onDismiss }: { onDismiss: () => void }) {
  return (
    <Callout tone="warning" compact className="mx-3 my-2" onDismiss={onDismiss}
      details={'This computer doesn\'t allow the browser\'s built-in protection against harmful websites. Pages still load, but be careful which sites the assistant visits. To turn it back on, allow "unprivileged user namespaces" in your system settings.'}>
      Extra browser protection is off.
    </Callout>
  );
}
import { ContextMenu } from '../context-menu/ContextMenu';
import { copyText } from '../context-menu/clipboard';
import { announceFailed } from '../../utils/announce';

function bridge() { return window.claude.browser; }

function hostOf(url: string): string {
  try { return new URL(url).host; } catch { return ''; }
}

/** A tab's name in the strip and header: its title, else its site, else "New tab". */
function tabLabel(t: { title: string; url: string }): string {
  if (!t.url || t.url === 'about:blank') return 'New tab';
  return (t.title && t.title !== t.url ? t.title : '') || hostOf(t.url) || t.url;
}

/** A browser shortcut on the picture that the panel does itself, as in Chrome. */
export type PanelKey = 'new-tab' | 'close-tab' | 'next-tab' | 'prev-tab' | 'address' | 'back' | 'forward' | 'reload';

/** One word for what the browser is doing for this chat. */
export function browserStatusWord(s: BrowserSessionState | null): string {
  if (!s) return 'Idle';
  if (s.prompt) return 'Waiting for you';
  if (s.run === 'starting') return 'Starting';
  if (s.run === 'error') return 'Stopped';
  if (s.busy) return 'Working';
  return s.tabs.length ? 'Idle' : 'Not open';
}

const SPECIAL_KEY = /^(F\d{1,2}|Enter|Backspace|Tab|Escape|Delete|Arrow(Left|Right|Up|Down)|Home|End|PageUp|PageDown|Insert)$/;

/** A key pressed on the picture, as what the page should receive: text for a
 *  plain character, a named key (with modifiers) otherwise, 'paste' for
 *  Ctrl/Cmd+V (the page gets the clipboard's text), 'copy'/'cut' for Ctrl/Cmd+C/X
 *  (the page's highlight goes to the clipboard), null to ignore. */
export function keyEventFor(e: { key: string; code?: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean; getModifierState?: (k: 'AltGraph') => boolean }, mac = /mac/i.test(navigator.platform)): BrowserInputEvent | 'paste' | 'copy' | 'cut' | { panel: PanelKey } | null {
  const single = [...e.key].length === 1;
  // AltGr (Windows: Ctrl+Alt) and Option (Mac) are how many keyboards TYPE @ € {: send the character, not a shortcut.
  if (single && (e.getModifierState?.('AltGraph') || (e.ctrlKey && e.altKey && !/^[a-z0-9]$/i.test(e.key)) || (mac && e.altKey && !e.ctrlKey && !e.metaKey))) {
    return { type: 'text', text: e.key };
  }
  const cmd = e.ctrlKey || e.metaKey;
  // The app does copy/cut/paste: a hidden browser's clipboard is its own, not the computer's.
  if (cmd && !e.altKey) {
    const k = shortcutLetter(e);
    if (k === 'v') return 'paste';
    if (k === 'c') return 'copy';
    if (k === 'x') return 'cut';
    // A hidden browser has no tab strip or address bar, so the panel's do these shortcuts.
    if (k === 't' && !e.shiftKey) return { panel: 'new-tab' };
    if (k === 'w') return { panel: 'close-tab' };
    if (k === 'l') return { panel: 'address' };
    if (k === 'r') return { panel: 'reload' };
    if (e.key === 'Tab') return { panel: e.shiftKey ? 'prev-tab' : 'next-tab' };
    if (e.key === 'PageDown') return { panel: 'next-tab' };
    if (e.key === 'PageUp') return { panel: 'prev-tab' };
  }
  if (e.altKey && !cmd && e.key === 'ArrowLeft') return { panel: 'back' };
  if (e.altKey && !cmd && e.key === 'ArrowRight') return { panel: 'forward' };
  if (e.key === 'F5') return { panel: 'reload' };
  if (single && !cmd && !e.altKey) return { type: 'text', text: e.key };
  if (!single && !SPECIAL_KEY.test(e.key)) return null; // Shift alone, Dead, Process…
  const mods = [e.ctrlKey && 'Control', e.altKey && 'Alt', e.metaKey && 'Meta', e.shiftKey && !single && 'Shift'].filter(Boolean);
  // A shortcut goes by its letter: a page key is named in Latin (the computer refuses other names).
  return { type: 'key', key: [...mods, single ? shortcutLetter(e) : e.key].join('+') };
}

/** Where a point on the drawn picture is on the page (CSS px), or null outside it.
 *  The picture is drawn contained, centred across and pinned to the top. */
export function pagePoint(rect: { left: number; top: number; width: number; height: number }, frame: { w: number; h: number }, clientX: number, clientY: number): { x: number; y: number } | null {
  const scale = Math.min(rect.width / frame.w, rect.height / frame.h);
  if (!(scale > 0)) return null;
  const left = rect.left + (rect.width - frame.w * scale) / 2;
  const x = (clientX - left) / scale;
  const y = (clientY - rect.top) / scale;
  if (x < 0 || y < 0 || x > frame.w || y > frame.h) return null;
  return { x: Math.round(x), y: Math.round(y) };
}

/** Like pagePoint, but a point off the picture is pulled to its nearest edge —
 *  a highlight dragged past the picture keeps following the pointer. */
function pagePointClamped(rect: { left: number; top: number; width: number; height: number }, frame: { w: number; h: number }, clientX: number, clientY: number): { x: number; y: number } | null {
  const scale = Math.min(rect.width / frame.w, rect.height / frame.h);
  if (!(scale > 0)) return null;
  const left = rect.left + (rect.width - frame.w * scale) / 2;
  const x = Math.min(frame.w, Math.max(0, (clientX - left) / scale));
  const y = Math.min(frame.h, Math.max(0, (clientY - rect.top) / scale));
  return { x: Math.round(x), y: Math.round(y) };
}

/** The zoom steps (percent) of − / +. The zoom lives in the browser (browser-service setZoom), shared with
 *  the assistant; the default follows the panel's width. */
const ZOOM_STEPS = [25, 33, 50, 67, 75, 80, 90, 100];

/** The next step out from `percent` (null at the smallest). */
function zoomStepOut(percent: number): number | null {
  return [...ZOOM_STEPS].reverse().find((z) => z < percent) ?? null;
}
/** The next step in from `percent` (null at 100%). */
function zoomStepIn(percent: number): number | null {
  return ZOOM_STEPS.find((z) => z > percent) ?? null;
}

const dismissedPickers = new Set<number>();

/** The list of a drop-down pressed on the page: a hidden browser draws none of its own. */
function PagePickerMenu({ sessionId, picker, at, onClose }: { sessionId: string; picker: BrowserPicker; at: { x: number; y: number }; onClose: () => void }) {
  // Kept for one picker: every state push sends the same rows again, and a new array would scroll the list back.
  const entries = useMemo(() => picker.options.map((o, i) => ({
    type: 'item' as const,
    id: `option-${i}`,
    label: o.label || '\u00a0',
    icon: o.selected ? 'check' as const : 'none' as const,
    current: o.selected,
    disabled: o.disabled,
    run: () => void bridge().open({ sessionId, pick: { id: picker.id, index: o.index } })
      .catch(() => undefined), // benign: the picture shows whether the choice landed
  })), [picker.id, sessionId]); // eslint-disable-line react-hooks/exhaustive-deps
  return <ContextMenu x={at.x} y={at.y} entries={entries} onClose={onClose} />;
}

/** The live picture of the chat's current tab — also the person's way to use it. */
const LivePicture = memo(function LivePicture({ sessionId, title, picker, onPanelKey, zoom, onZoom, onAsk, typing, field }: {
  sessionId: string; title: string; onPanelKey: (k: PanelKey) => void;
  /** A drop-down pressed on the page, whose list is drawn here. */
  picker: BrowserPicker | null;
  /** A phone's last press that landed in a box to type in (BrowserSessionState.typing). */
  typing: number | null;
  /** The hidden box that takes the typing. The panel's keyboard button focuses it. */
  field: React.RefObject<HTMLTextAreaElement | null>;
  /** "Ask about this"; absent on an empty tab, where there is nothing to ask about. */
  onAsk?: () => void;
  /** The page zoom to show in the pill; null hides it (pages can't be zoomed). */
  zoom: { percent: number; auto: boolean } | null;
  onZoom: (z: number | 'auto') => void;
}) {
  const img = useRef<HTMLImageElement>(null);
  const box = useRef<HTMLDivElement>(null);
  // `field` takes the typing: input methods (Chinese, Japanese, Korean) only compose into a text field.
  const phone = onPhone();
  const focusPage = () => field.current?.focus({ preventScroll: true });
  /** After a menu over the page: a finger's press must not raise the on-screen keyboard. */
  const backToPage = () => { if (phone) box.current?.focus({ preventScroll: true }); else focusPage(); };
  const [hasFrame, setHasFrame] = useState(false);
  /** The page size the current picture shows (CSS px) — clicks map onto it. */
  const frame = useRef({ w: 1280, h: 800 });

  const watchAgain = useRef<() => void>(() => {});
  useOnRemoteReconnect(() => watchAgain.current());
  useEffect(() => {
    const b = bridge();
    let watching = false;
    const start = () => { if (!watching && !document.hidden) { watching = true; void b.watch(sessionId).catch(() => { watching = false; }); } };
    // benign: a stopped watch that fails leaves only pictures nobody draws
    const stop = () => { if (watching) { watching = false; void b.unwatch(sessionId).catch(() => {}); } };
    // A minimized/hidden app window stops the stream (hidden means idle).
    const onVis = () => (document.hidden ? stop() : start());
    const off = b.onFrame((f: { sessionId: string; data: string; width: number; height: number }) => {
      if (f.sessionId !== sessionId || !img.current) return;
      frame.current = { w: f.width, h: f.height };
      const src = `data:image/jpeg;base64,${f.data}`;
      // Ack at once when unchanged: the same src fires no load event, which would stall the stream.
      if (img.current.src === src) b.ackFrame(sessionId);
      else img.current.src = src;
      setHasFrame(true); // a no-op after the first frame (same value)
    });
    watchAgain.current = () => { watching = false; start(); };
    start();
    document.addEventListener('visibilitychange', onVis);
    return () => { off(); stop(); document.removeEventListener('visibilitychange', onVis); };
  }, [sessionId]);

  // Tell the browser the picture area's size; it lays the page out at that
  // size divided by the zoom, so a zoomed-out page is wider than the panel and
  // its picture is shrunk to fit (clicks map through the picture's scale —
  // pagePoint). Debounced: dragging the panel edge relayouts once.
  useEffect(() => {
    const el = box.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let size = { w: 0, h: 0 };
    const report = () => { if (!size.w || (phone && document.hidden)) return; if (phone) bridge().viewSize(sessionId, size.w, size.h, true); else bridge().viewSize(sessionId, size.w, size.h); };
    window.addEventListener(REMOTE_RECONNECTED_EVENT, report);
    if (phone) document.addEventListener('visibilitychange', report);
    const ro = new ResizeObserver((entries) => {
      const r = entries[entries.length - 1]?.contentRect;
      if (!r || r.width <= 0 || r.height <= 0) return;
      size = { w: r.width, h: r.height };
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => { timer = null; report(); }, 200);
    });
    ro.observe(el);
    return () => { ro.disconnect(); window.removeEventListener(REMOTE_RECONNECTED_EVENT, report); document.removeEventListener('visibilitychange', report); if (timer) clearTimeout(timer); };
  }, [sessionId, phone]);

  const zoomOut = zoom ? zoomStepOut(zoom.percent) : null;
  const zoomIn = zoom ? zoomStepIn(zoom.percent) : null;

  // Ack after the picture is drawn, so a busy screen slows the stream instead of queueing.
  const onLoad = useCallback(() => { bridge().ackFrame(sessionId); }, [sessionId]);

  const point = (e: { clientX: number; clientY: number }) => (img.current ? pagePoint(img.current.getBoundingClientRect(), frame.current, e.clientX, e.clientY) : null);
  const send = useCallback((ev: BrowserInputEvent) => bridge().input(sessionId, ev), [sessionId]);

  // The page said the press landed in a box to type in, or outside one. iPhones raise the keyboard only inside the
  // press itself, so there the panel's keyboard button does it.
  const typed = useRef(TYPING_SEED);
  const restart = () => { typed.current = TYPING_SEED; if (field.current) field.current.value = TYPING_SEED; };
  const wasTyping = useRef(typing);
  useEffect(() => {
    if (!phone || typing === wasTyping.current) return;
    wasTyping.current = typing;
    if (typing === null) field.current?.blur();
    else if (!isAppleTouch()) field.current?.focus({ preventScroll: true });
  }, [typing, phone, field]);

  // A mouse sends press, drag and release as separate steps, so a drag
  // highlights text the way it does in any browser (a click is press + release).
  // The drag is followed on the window only while the button is down, so it
  // keeps going past the picture's edge; moves go at most once a frame.
  const endDrag = useRef<(() => void) | null>(null);
  useEffect(() => () => endDrag.current?.(), []);
  const onMouseDown = (e: React.MouseEvent) => {
    e.preventDefault(); // no image drag, no app text selection
    // A tap was already sent by onPointerUp; its follow-on mouse events are not a second one. (A finger focuses
    // the box only: focusing the field would raise the on-screen keyboard at every tap.)
    if (lastPointerWasTouch.current) { if (!phone) box.current?.focus({ preventScroll: true }); return; }
    focusPage();
    if (e.button !== 0) return;
    const p = point(e);
    if (!p) return;
    endDrag.current?.();
    const clickCount = Math.max(1, Math.min(3, e.detail || 1));
    send({ type: 'mouse', action: 'down', x: p.x, y: p.y, clickCount });
    let last = { x: e.clientX, y: e.clientY };
    let raf: number | null = null;
    const at = (cx: number, cy: number) => (img.current ? pagePointClamped(img.current.getBoundingClientRect(), frame.current, cx, cy) : null);
    const move = (m: MouseEvent) => {
      last = { x: m.clientX, y: m.clientY };
      if (raf !== null) return;
      raf = requestAnimationFrame(() => {
        raf = null;
        const q = at(last.x, last.y);
        if (q) send({ type: 'mouse', action: 'move', x: q.x, y: q.y, clickCount });
      });
    };
    const finish = () => {
      window.removeEventListener('mousemove', move);
      window.removeEventListener('mouseup', up);
      if (raf !== null) cancelAnimationFrame(raf);
      endDrag.current = null;
    };
    const up = (m: MouseEvent) => {
      finish();
      const q = at(m.clientX, m.clientY) ?? p;
      send({ type: 'mouse', action: 'up', x: q.x, y: q.y, clickCount });
    };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
    endDrag.current = finish;
  };

  // Hovering: the pointer's place goes to the page too (no button held), so
  // menus that open on hover open, and links and buttons light up. At most
  // once a frame; the browser keeps only the newest point while busy.
  const hover = useRef<{ x: number; y: number; raf: number | null }>({ x: 0, y: 0, raf: null });
  useEffect(() => () => { if (hover.current.raf !== null) cancelAnimationFrame(hover.current.raf); }, []);
  const onHover = (e: React.MouseEvent) => {
    if (endDrag.current) return; // a drag sends its own moves
    const h = hover.current;
    h.x = e.clientX; h.y = e.clientY;
    if (h.raf !== null) return;
    h.raf = requestAnimationFrame(() => {
      h.raf = null;
      const p = point({ clientX: h.x, clientY: h.y });
      if (p) send({ type: 'mouse', action: 'move', x: p.x, y: p.y, clickCount: 1 });
    });
  };

  // Copy, cut and paste between the page and the computer's clipboard.
  const copy = useCallback(async (): Promise<string> => {
    const text = await bridge().selection(sessionId).catch(() => '');
    // '' when nothing reached the clipboard, so Cut does not then delete the only copy.
    if (text && !(await copyText(text))) { announceFailed('copy'); return ''; }
    return text;
  }, [sessionId]);
  const paste = useCallback(() => {
    // benign: a refused clipboard leaves nothing to paste
    void navigator.clipboard?.readText().then((text) => { if (text) send({ type: 'text', text }); }).catch(() => {});
  }, [send]);

  // Closing the list only hides it: the browser forgets it on the person's next click or a new page.
  const [, redraw] = useState(0);
  const openPicker = picker && !dismissedPickers.has(picker.id) ? picker : null;
  /** Where a page point (CSS px) is on the screen: pagePoint backwards. */
  const screenPoint = (p: { x: number; y: number }) => {
    const r = img.current?.getBoundingClientRect();
    if (!r) return { x: 0, y: 0 };
    const scale = Math.min(r.width / frame.current.w, r.height / frame.current.h) || 1;
    return { x: r.left + (r.width - frame.current.w * scale) / 2 + p.x * scale, y: r.top + p.y * scale };
  };

  // Right-click opens the app's own small menu: a hidden browser shows no menu
  // of its own, and Copy/Paste are what a right-click is for on a page.
  const [menu, setMenu] = useState<{ x: number; y: number; text: string } | null>(null);
  const onContextMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    // A finger's hold is the menu; its lift must not also click the page.
    touch.current = null;
    const at = { x: e.clientX, y: e.clientY };
    void bridge().selection(sessionId).catch(() => '').then((text: string) => setMenu({ ...at, text }));
  };

  // Scrolling is gathered per frame: a trackpad sends dozens of tiny steps.
  const wheel = useRef<{ x: number; y: number; dx: number; dy: number; raf: number | null }>({ x: 0, y: 0, dx: 0, dy: 0, raf: null });
  useEffect(() => () => { if (wheel.current.raf !== null) cancelAnimationFrame(wheel.current.raf); }, []);
  /** Add a scroll (page px) to this frame's batch. */
  const queueWheel = (p: { x: number; y: number }, dx: number, dy: number) => {
    const w = wheel.current;
    w.x = p.x; w.y = p.y; w.dx += dx; w.dy += dy;
    if (w.raf === null) {
      w.raf = requestAnimationFrame(() => {
        w.raf = null;
        if (w.dx || w.dy) send({ type: 'wheel', x: w.x, y: w.y, dx: Math.round(w.dx), dy: Math.round(w.dy) });
        w.dx = 0; w.dy = 0;
      });
    }
  };
  const onWheel = (e: React.WheelEvent) => {
    const p = point(e);
    if (!p) return;
    const k = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 400 : 1;
    queueWheel(p, e.deltaX * k, e.deltaY * k);
  };

  // Touch (and pen): a drag scrolls the page, a tap clicks, a flick glides on
  // and slows down, like a phone. The page itself gets plain scrolls and
  // clicks, so this works on every site. (A mouse keeps onClick below.)
  const touch = useRef<{
    id: number; startX: number; startY: number; lastX: number; lastY: number;
    dragging: boolean; samples: Array<{ t: number; x: number; y: number }>;
  } | null>(null);
  const glide = useRef<number | null>(null);
  const lastPointerWasTouch = useRef(false);
  const stopGlide = () => { if (glide.current !== null) { cancelAnimationFrame(glide.current); glide.current = null; } };
  useEffect(() => stopGlide, []);
  /** Screen px → page px for the drawn picture. */
  const pageScale = () => {
    const r = img.current?.getBoundingClientRect();
    if (!r) return 1;
    const scale = Math.min(r.width / frame.current.w, r.height / frame.current.h);
    return scale > 0 ? 1 / scale : 1;
  };
  const onPointerDown = (e: React.PointerEvent) => {
    lastPointerWasTouch.current = e.pointerType !== 'mouse';
    if (e.pointerType === 'mouse') return;
    stopGlide();
    if (!phone) box.current?.focus({ preventScroll: true }); // it would take the keyboard away mid-scroll
    e.currentTarget.setPointerCapture?.(e.pointerId);
    touch.current = { id: e.pointerId, startX: e.clientX, startY: e.clientY, lastX: e.clientX, lastY: e.clientY, dragging: false, samples: [{ t: e.timeStamp, x: e.clientX, y: e.clientY }] };
  };
  const onPointerMove = (e: React.PointerEvent) => {
    if (e.pointerType === 'mouse') { onHover(e); return; }
    const t = touch.current;
    if (!t || t.id !== e.pointerId) return;
    // A finger wobbles: under 8 px of travel it is still a tap.
    if (!t.dragging && Math.hypot(e.clientX - t.startX, e.clientY - t.startY) < 8) return;
    t.dragging = true;
    const k = pageScale();
    const p = point({ clientX: t.startX, clientY: t.startY }) ?? { x: 0, y: 0 };
    // Finger moves up → page scrolls down.
    queueWheel(p, (t.lastX - e.clientX) * k, (t.lastY - e.clientY) * k);
    t.lastX = e.clientX; t.lastY = e.clientY;
    t.samples = [...t.samples.filter((s) => e.timeStamp - s.t < 100), { t: e.timeStamp, x: e.clientX, y: e.clientY }];
  };
  const onPointerUp = (e: React.PointerEvent) => {
    const t = touch.current;
    if (!t || t.id !== e.pointerId) return;
    touch.current = null;
    if (!t.dragging) {
      const p = point(e);
      restart(); // another place on the page: what was typed before is not before this caret
      if (p) send({ type: 'click', x: p.x, y: p.y, clickCount: 1, button: 'left' });
      return;
    }
    // Flick: keep going at the finger's last speed, slowing each frame.
    const first = t.samples[0];
    const dt = e.timeStamp - first.t;
    if (dt <= 0) return;
    const k = pageScale();
    let vx = ((first.x - e.clientX) / dt) * k; // page px per ms
    let vy = ((first.y - e.clientY) / dt) * k;
    const p = point({ clientX: t.startX, clientY: t.startY }) ?? { x: 0, y: 0 };
    let last = performance.now();
    const step = (now: number) => {
      const ms = Math.min(50, now - last);
      last = now;
      queueWheel(p, vx * ms, vy * ms);
      const decay = Math.pow(0.995, ms); // ~half speed every 140 ms
      vx *= decay; vy *= decay;
      glide.current = Math.hypot(vx, vy) > 0.05 ? requestAnimationFrame(step) : null;
    };
    if (Math.hypot(vx, vy) > 0.3) glide.current = requestAnimationFrame(step);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    // The input method's own keys: left alone, and kept from the app's shortcuts.
    if (e.nativeEvent.isComposing || e.keyCode === 229) { e.stopPropagation(); return; }
    const ev = keyEventFor(e);
    if (!ev) return;
    // Every key belongs to the page while the picture has focus — none may
    // reach the app's shortcuts (Escape would stop the assistant).
    e.preventDefault();
    e.stopPropagation();
    if (typeof ev === 'object' && 'panel' in ev) { onPanelKey(ev.panel); return; }
    if (ev === 'paste') { paste(); return; }
    if (ev === 'copy') { void copy(); return; }
    if (ev === 'cut') {
      // The highlight is removed only once it is safely on the clipboard.
      // A highlight at the copy's size limit was shortened: deleting it would lose the rest.
      void copy().then((text) => { if (text && text.length < 200_000) send({ type: 'key', key: 'Delete' }); });
      return;
    }
    send(ev);
  };

  return (
    <>
    <div
      ref={box}
      tabIndex={0}
      role="application"
      aria-label="The page. Click to use it; while it's selected, typing goes to the page."
      data-keyboard-owner
      onKeyDown={onKeyDown}
      // No focus ring: it framed the page in accent on every click; the page's caret shows where typing goes.
      className="relative flex-1 min-h-0 flex items-start justify-center overflow-hidden focus:outline-none"
    >
      <textarea
        ref={field}
        aria-label="Typing into the page"
        autoComplete="off"
        // It may be a password: the keyboard must send exactly what is pressed.
        autoCapitalize="off"
        autoCorrect="off"
        spellCheck={false}
        className="absolute left-0 top-0 w-px h-px opacity-0 resize-none pointer-events-none"
        onFocus={phone ? restart : undefined}
        onCompositionEnd={(e) => {
          if (phone) return;
          const text = e.currentTarget.value || e.data;
          e.currentTarget.value = '';
          if (text) send({ type: 'text', text });
        }}
        // Text that arrives without keys (the system's emoji picker, dictation). Typed keys never get here.
        onInput={(e) => {
          if (phone) {
            const now = e.currentTarget.value;
            for (const step of typingSteps(typed.current, now)) send(step);
            typed.current = now;
            // Mid-word the keyboard still holds the text; putting the seed back then would type the word twice.
            if (!now.startsWith(TYPING_SEED) && !(e.nativeEvent as InputEvent).isComposing) restart();
            return;
          }
          if ((e.nativeEvent as InputEvent).isComposing || !e.currentTarget.value) return;
          send({ type: 'text', text: e.currentTarget.value });
          e.currentTarget.value = '';
        }}
      />
      <img
        ref={img}
        onLoad={onLoad}
        onError={onLoad}
        // Focus the picture on press so typing goes to the page.
        onMouseDown={onMouseDown}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={() => { touch.current = null; }}
        onContextMenu={onContextMenu}
        onWheel={onWheel}
        alt={title ? `What the assistant's browser shows: ${title}` : "What the assistant's browser shows"}
        className={`w-full h-auto max-h-full object-contain object-top cursor-default touch-none ${hasFrame ? '' : 'hidden'}`}
        draggable={false}
      />
      {!hasFrame && <div className="my-6"><LoadingState what="the picture" verb="Waiting for" variant="inline" /></div>}
      {/* Photo-only build: the panel counts as showing once a picture is drawn. */}
      {hasFrame && <ScreenMark name="chat/browser" />}
      {/* The page's zoom, as in any browser. Clicking the % returns to the
          default (desktop-width page fitted to the panel). */}
      {hasFrame && zoom && (
        <ZoomPill
          className="absolute bottom-2 right-2"
          percent={zoom.percent}
          canZoomOut={zoomOut !== null}
          canZoomIn={zoomIn !== null}
          zoomInDisabledReason="Already at actual size"
          onZoomOut={() => { if (zoomOut !== null) onZoom(zoomOut); }}
          onZoomIn={() => { if (zoomIn !== null) onZoom(zoomIn); }}
          onReset={() => onZoom('auto')}
        />
      )}
    </div>
      {/* Outside the picture's box: React passes a portal's keys up its parents,
          and the box would send the menu's arrow keys on to the page. */}
      {openPicker && (
        <PagePickerMenu key={openPicker.id} sessionId={sessionId} picker={openPicker} at={screenPoint(openPicker)}
          onClose={() => { dismissedPickers.add(openPicker.id); redraw((n) => n + 1); backToPage(); }} />
      )}
      {menu && (
        <ContextMenu
          x={menu.x}
          y={menu.y}
          onClose={() => { setMenu(null); backToPage(); }}
          entries={[
            ...(onAsk ? [{ type: 'item' as const, id: 'ask', label: 'Ask about this', icon: 'ask' as const, primary: true, run: onAsk }] : []),
            { type: 'item', id: 'copy', label: 'Copy', icon: 'copy', disabled: !menu.text, run: () => { void copyText(menu.text).then((ok) => { if (!ok) announceFailed('copy'); }); } },
            // A phone's page may not read the clipboard over this connection; its keyboard pastes instead.
            ...(phone && !navigator.clipboard?.readText ? [] : [{ type: 'item' as const, id: 'paste', label: 'Paste', icon: 'paste' as const, run: paste }]),
            { type: 'item', id: 'select-all', label: 'Select all', icon: 'select-all', run: () => send({ type: 'key', key: 'ControlOrMeta+a' }) },
          ]}
        />
      )}
    </>
  );
});

/** One panel per chat: the typed address, its error and the live picture are that chat's, and one shared
 *  panel carried them into the next. */
export default function BrowserPanel(props: Parameters<typeof ChatBrowserPanel>[0]) {
  return <ChatBrowserPanel key={props.sessionId} {...props} />;
}

function ChatBrowserPanel({ sessionId, chatHidden, canAsk = true }: {
  sessionId: string;
  /** Terminal view: no chat beside the panel to carry the browser's question. */
  chatHidden?: boolean;
  /** False in a plain terminal chat: it has no message box for anything to go into. */
  canAsk?: boolean;
}) {
  const state = useBrowserState(sessionId);
  const expanded = useBrowserExpanded(sessionId);
  const [info, setInfo] = useState<BrowserInfo | null>(null);
  const [copied, setCopied] = useState(false);
  // Narrow, expanded or in terminal view the chat is not there, so the browser's question is asked here.
  const narrow = useNarrowViewport();

  // Numbered loads: a load begun before a change must not land after it and restore the old settings.
  const infoSeq = useRef(0);
  useEffect(() => {
    let live = true;
    const load = () => {
      const n = ++infoSeq.current;
      void bridge().info().then((i: BrowserInfo) => { if (live && n === infoSeq.current) setInfo(i); }).catch(() => {});
    };
    load();
    const off = bridge().onInfoChanged(load);
    return () => { live = false; off(); };
  }, []);

  const active = state?.tabs.find((t) => t.active) ?? null;
  const status = browserStatusWord(state);
  // A running browser says what it IS; a stopped one is whatever the settings say it will start as.
  const running = state?.run === 'running';
  const myChrome = (running ? state?.myChrome : info?.settings.useMyChrome) ?? false;

  // Gone the moment it's pressed; the saved setting follows. A failed save
  // only means it shows again next time.
  const [explainerDismissed, setExplainerDismissed] = useState(false);
  const [sandboxNoticeHidden, setSandboxNoticeHidden] = useState(sandboxNoticeDismissedThisLaunch);
  const dismissExplainer = useCallback(async () => {
    setExplainerDismissed(true);
    const n = ++infoSeq.current;
    try {
      const i = await bridge().updateSettings({ explainerSeen: true });
      if (n === infoSeq.current) setInfo(i);
    } catch { /* hidden for now; shows again next time */ }
  }, []);

  // The header's buttons match Session Files'. Window and per-chat controls are in Settings → Browser.
  const copyLink = useCallback(() => {
    if (!active) return;
    void copyText(active.url).then((ok) => {
      if (!ok) { announceFailed('copy'); return; }
      setCopied(true);
      // Cleared on unmount: a late timer fails tests after teardown and sets state on a closed panel.
      if (copiedTimer.current) window.clearTimeout(copiedTimer.current);
      copiedTimer.current = window.setTimeout(() => setCopied(false), 1500);
    });
  }, [active]);
  const copiedTimer = useRef<number | undefined>(undefined);
  useEffect(() => () => { if (copiedTimer.current) window.clearTimeout(copiedTimer.current); }, []);
  // Open shows the assistant's OWN browser as a window: the person's default browser would lack its
  // sign-ins, tabs and typing. Showing/hiding restarts the browser, so pages reload: ask first.
  const windowShown = (running ? state?.windowShown : info?.settings.showWindow) ?? false;
  const [confirmWindow, setConfirmWindow] = useState<null | boolean>(null);
  const [switching, setSwitching] = useState(false);
  // WHY (screen coverage): photo-only build, `shoot` raises the confirm by name — the state the window button sets.
  useScreenOpen('chat/browser/window-confirm', () => setConfirmWindow(true));
  const applyWindow = useCallback(async (show: boolean) => {
    setConfirmWindow(null);
    setSwitching(true);
    try { setInfo(await bridge().setShowWindow(show)); } catch { /* the state push says what happened */ }
    setSwitching(false);
  }, []);
  const onWindowButton = useCallback(() => {
    if (switching) return;
    const show = !windowShown;
    if ((state?.tabs.length ?? 0) > 0 || (info?.sessionsWithTabs ?? 0) > 0) setConfirmWindow(show);
    else void applyWindow(show);
  }, [switching, windowShown, state, info, applyWindow]);
  const otherChats = Math.max(0, (info?.sessionsWithTabs ?? 0) - ((state?.tabs.length ?? 0) > 0 ? 1 : 0));

  // The address box: the page's address until the person edits it. Its text
  // lives here, in the panel — not in any shared store (performance rule 5).
  const [draft, setDraft] = useState<string | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);
  // An address that failed stays in the box, to be fixed rather than typed again.
  const [failedAddress, setFailedAddress] = useState<string | null>(null);
  // A page that loads afterwards (a click, the assistant, another chat shown) makes the line old news.
  // chrome-error:// is Chrome's page for the failure itself.
  const loadedUrl = /^https?:/i.test(active?.url ?? '') ? active!.url : null;
  useEffect(() => {
    if (!loadedUrl) return;
    setOpenError(null);
    setFailedAddress(null);
  }, [loadedUrl, sessionId]);
  const addressBox = useRef<HTMLInputElement>(null);
  // What Try again repeats after a start failure: the last thing asked for that would open a page.
  const lastAsked = useRef<{ sessionId: string; req: { address: string } | { tab: 'new' } } | null>(null);
  const typingField = useRef<HTMLTextAreaElement>(null);
  const go = useCallback(async (req: { address: string } | { nav: 'back' | 'forward' | 'reload' | 'stop' } | { tab: 'new' | 'select' | 'close'; index?: number } | { zoom: number | 'auto' }) => {
    setOpenError(null);
    if (!('zoom' in req)) setFailedAddress(null);
    if ('address' in req) lastAsked.current = { sessionId, req };
    else if ('tab' in req && req.tab === 'new') lastAsked.current = { sessionId, req: { tab: 'new' } };
    try {
      const r = await bridge().open({ sessionId, ...req });
      if (r?.ok) return;
      setOpenError(r?.error ?? "That page couldn't be opened.");
    } catch (err) {
      setOpenError(plainMessage(err, "That page couldn't be opened."));
    }
    if ('address' in req) setFailedAddress(req.address);
  }, [sessionId]);
  // Asking again is what starts the browser (no stop(): it would close other chats' pages if one has started it
  // since). A browser that died with pages open keeps their addresses in its state: those come back.
  const retry = useCallback(async () => {
    const lost = (state?.tabs ?? []).filter((t) => /^https?:/i.test(t.url));
    if (!lost.length) {
      const last = lastAsked.current;
      await go(last?.sessionId === sessionId ? last.req : { tab: 'new' });
      return;
    }
    for (const [i, t] of lost.entries()) {
      if (i) await go({ tab: 'new' });
      await go({ address: t.url });
    }
    const was = lost.findIndex((t) => t.active);
    if (lost.length > 1 && was >= 0) await go({ tab: 'select', index: was });
  }, [go, sessionId, state?.tabs]);
  const onZoom = useCallback((z: number | 'auto') => { void go({ zoom: z }); }, [go]);
  // Primitive parts, so the memo'd picture redraws only when the zoom changes.
  const zoomPercent = state?.zoom?.percent;
  const zoomAuto = state?.zoom?.auto;
  const zoom = useMemo(() => (zoomPercent === undefined ? null : { percent: zoomPercent, auto: !!zoomAuto }), [zoomPercent, zoomAuto]);
  // With no browser on the computer: when its download finishes, open what was asked for.
  const noBrowser = state?.run === 'error' && state.errorCode === 'no-browser';
  // The assistant is waiting on "no browser": that card carries Download AND Not now, so it replaces the panel's own offer.
  const offering = state?.prompt?.kind === 'no-browser';
  const panelAsks = narrow || expanded || !!chatHidden;
  const installPhase = info?.install.phase;
  const phaseBefore = useRef(installPhase);
  useEffect(() => {
    const before = phaseBefore.current;
    phaseBefore.current = installPhase;
    if (before !== 'downloading' || installPhase !== 'done' || !noBrowser) return;
    const last = lastAsked.current;
    void go(last?.sessionId === sessionId ? last.req : { tab: 'new' });
  }, [installPhase, noBrowser, go, sessionId]);
  const download = useCallback(async () => {
    const n = ++infoSeq.current;
    try {
      const i = await bridge().download();
      if (n === infoSeq.current) setInfo(i);
    } catch (err) { setOpenError(plainMessage(err, "The download couldn't start.")); }
  }, []);
  // A new tab is empty: the address box takes the typing straight away, as in Chrome.
  const newTab = useCallback(async () => {
    await go({ tab: 'new' });
    addressBox.current?.focus();
  }, [go]);

  // Chrome's shortcuts pressed on the page. Through a ref, so the picture's
  // handler stays one stable function (it is a memo'd component).
  const tabsNow = useRef({ tabs: state?.tabs ?? [], active });
  tabsNow.current = { tabs: state?.tabs ?? [], active };
  const onPanelKey = useCallback((k: PanelKey) => {
    const { tabs, active: cur } = tabsNow.current;
    switch (k) {
      case 'new-tab': void newTab(); return;
      case 'close-tab': if (cur) void go({ tab: 'close', index: cur.index }); return;
      case 'next-tab':
      case 'prev-tab':
        if (cur && tabs.length > 1) void go({ tab: 'select', index: (cur.index + (k === 'next-tab' ? 1 : -1) + tabs.length) % tabs.length });
        return;
      case 'address': addressBox.current?.focus(); return;
      default: void go({ nav: k });
    }
  }, [go, newTab]);
  const onAddressKey = (e: React.KeyboardEvent<HTMLInputElement>) => {
    // Enter and Escape that confirm Chinese or Japanese input belong to the input method.
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter' && draft?.trim()) {
      e.preventDefault();
      void go({ address: draft });
      setDraft(null);
      e.currentTarget.blur();
    } else if (e.key === 'Escape') {
      // Escape here only leaves the box — it must not stop the assistant.
      e.preventDefault();
      e.stopPropagation();
      setDraft(null);
      e.currentTarget.blur();
    }
  };
  const hasTabs = state?.run === 'running' && (state?.tabs.length ?? 0) > 0;
  const blank = !active || active.url === 'about:blank';
  const ask = useCallback(() => { void askAboutPage(sessionId); }, [sessionId]);

  let body: React.ReactNode;
  let showingPicture = false;
  if (noBrowser && panelAsks && offering) {
    body = null;
  } else if (noBrowser) {
    body = (
      <div className="m-3">
        {state!.downloadPercent != null ? <BrowserDownloadProgress percent={state!.downloadPercent} />
          : state!.installError ? <BrowserDownloadFailed error={state!.installError} />
          : (
            <Callout title="Browser needed" actionsPlacement="below"
              actions={<Button variant="primary" size="sm" onClick={() => void download()}>Download</Button>}>
              <p>YouCoded can download one for the assistant (about 150 MB, kept inside YouCoded).</p>
            </Callout>
          )}
      </div>
    );
  } else if (state?.run === 'error' && state.error) {
    body = <ErrorState className="m-3" message={state.error} onRetry={() => { void retry(); }} />;
  } else if (state?.run === 'starting' || switching) {
    body = <LoadingState what="the browser" verb="Starting" />;
  } else if (!state || state.tabs.length === 0 || state.run !== 'running') {
    body = <EmptyState message="Nothing is open. Type an address or a search above to browse, or ask the assistant to use the browser." />;
  } else {
    showingPicture = true;
    body = (
      // An outlined, rounded window inset from the edges reads as the page, apart from the panel's controls.
      <div className="flex-1 min-h-0 flex flex-col px-2 pb-2" style={onPhone() ? CLEAR_OF_KEYBOARD : undefined}>
        {myChrome && <p className="text-2xs text-fg-muted px-1 pb-1.5">Working in your Chrome. You can watch it there too.</p>}
        {/* A new tab is a white page: say what to do instead (the picture is
            still drawn underneath it, so the stream stays warm). */}
        <div className="relative flex-1 min-h-0 flex flex-col rounded-lg border border-edge bg-panel overflow-hidden shadow-sm">
          {active?.crashed
            ? <ErrorState className="m-3" message="This page crashed." onRetry={() => { void go({ nav: 'reload' }); }} />
            : <LivePicture sessionId={sessionId} title={active?.title ?? ''} picker={state?.picker ?? null} onPanelKey={onPanelKey} zoom={zoom} onZoom={onZoom} onAsk={blank || !canAsk ? undefined : ask} typing={state?.typing ?? null} field={typingField} />}
          {blank && !active?.loading && (
            <div className="absolute inset-0 flex items-center justify-center bg-panel pointer-events-none">
              <EmptyState message="Type an address or a search above." />
            </div>
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="relative h-full flex flex-col overflow-hidden bg-panel select-none">
      {!showingPicture && <ScreenMark name="chat/browser" />}
      {/* One top row: tabs beside the panel's buttons, as in Chrome. */}
      <div className="flex items-center gap-1 px-2 pt-1.5 pb-1 shrink-0">
        {hasTabs ? (
          <>
            <DocumentTabs
              label="Tabs"
              className="flex-1"
              shrink
              boxed
              activeId={String(active?.index ?? -1)}
              tabs={state!.tabs.map((t) => ({
                id: String(t.index),
                label: tabLabel(t),
                icon: t.loading ? <BrailleSpinner /> : <GlobeIcon className="w-3.5 h-3.5 text-fg-muted" />,
              }))}
              onSelect={(id) => void go({ tab: 'select', index: Number(id) })}
              onClose={(id) => void go({ tab: 'close', index: Number(id) })}
            />
            <PanelIconButton name="plus" title="New tab" onClick={() => void newTab()} />
            <div className="w-px h-4 bg-edge shrink-0 mx-1" aria-hidden="true" />
          </>
        ) : (
          <>
            <GlobeIcon className="w-4 h-4 text-fg-muted shrink-0 mx-1" />
            <div className="min-w-0 flex-1 text-sm-tight font-semibold text-fg truncate">Browser</div>
          </>
        )}
        <span className="text-2xs text-fg-muted shrink-0 mx-1" aria-live="polite">{status}</span>
        {/* My Chrome's window is the person's own Chrome: nothing separate to open. */}
        {hasTabs && !myChrome && !isRemoteMode() && (
          <PanelIconButton name="external" title={windowShown ? 'Hide the browser window' : 'Open the browser in its own window'} active={windowShown} onClick={onWindowButton} />
        )}
        {active && <PanelIconButton name={copied ? 'check' : 'link'} title={copied ? 'Copied' : 'Copy link'} onClick={copyLink} />}
        {/* Expand is a no-op at phone width — the panel is already the whole screen. */}
        {!narrow && (
          <PanelIconButton name={expanded ? 'shrink' : 'expand'} title={expanded ? 'Shrink panel' : 'Expand panel'} active={expanded} onClick={() => toggleBrowserExpanded(sessionId)} />
        )}
        <PanelIconButton name="close" title="Close" onClick={() => closeBrowserPane(sessionId)} />
      </div>
      <div className="flex items-center gap-1 px-2 pb-2 shrink-0">
        {/* Greyed out with nowhere to go, like any browser. */}
        <Button variant="ghost" size="icon-sm" aria-label="Back" disabled={!hasTabs || !active?.canGoBack} onClick={() => void go({ nav: 'back' })}><BackIcon /></Button>
        <Button variant="ghost" size="icon-sm" aria-label="Forward" disabled={!hasTabs || !active?.canGoForward} onClick={() => void go({ nav: 'forward' })}><ForwardIcon /></Button>
        {active?.loading
          ? <Button variant="ghost" size="icon-sm" aria-label="Stop loading" onClick={() => void go({ nav: 'stop' })}><StopIcon /></Button>
          : <Button variant="ghost" size="icon-sm" aria-label="Reload" disabled={!hasTabs || blank} onClick={() => void go({ nav: 'reload' })}><ReloadIcon /></Button>}
        <TextInput
          ref={addressBox}
          size="sm"
          className="min-w-0 flex-1"
          aria-label="Address or search"
          placeholder="Type an address or search"
          spellCheck={false}
          value={draft ?? failedAddress ?? (blank ? '' : active?.url ?? '')}
          onFocus={(e) => { setDraft(e.currentTarget.value); e.currentTarget.select(); }}
          onChange={(e) => setDraft(e.target.value)}
          onBlur={() => setDraft(null)}
          onKeyDown={onAddressKey}
        />
        {showingPicture && !blank && onPhone() && (
          <PanelIconButton name="keyboard" title="Keyboard" onClick={() => { typingField.current?.blur(); typingField.current?.focus({ preventScroll: true }); }} />
        )}
        {hasTabs && !blank && canAsk && (
          <>
            <PanelIconButton title="Ask about this" glyph={<MenuIcon name="ask" />} onClick={ask} />
            <PanelIconButton name="camera" title="Add a picture of this page" onClick={() => void addPagePicture(sessionId)} />
          </>
        )}
      </div>
      {/* The short error line (FieldError), never grey text that reads as a hint. */}
      {(state?.blocked || (openError && openError !== state?.error)) && <div className="px-3 py-1.5"><FieldError as="p">{state?.blocked || openError}</FieldError></div>}
      {state?.download && <DownloadNotice sessionId={sessionId} download={state.download} />}
      {info && !info.settings.explainerSeen && !explainerDismissed && (
        // The notice's button goes inside it through the shared box's actions.
        <Callout className="mx-3 my-2" title="The assistant's own browser" actionsPlacement="below"
          actions={<Button variant="secondary" size="sm" onClick={dismissExplainer}>Got it</Button>}>
          <p>Private: separate from your own browser and sign-ins. Sites you sign into here stay signed in until you sign out. You can click, scroll and type in the page yourself.</p>
        </Callout>
      )}
      {/* On some Linux computers the browser can only start without its protective sandbox; say so. */}
      {state?.sandboxOff && state.run === 'running' && !myChrome && !sandboxNoticeHidden && (
        <SandboxNotice onDismiss={() => { sandboxNoticeDismissedThisLaunch = true; setSandboxNoticeHidden(true); }} />
      )}
      {panelAsks && (!noBrowser || offering) && <BrowserAskCard sessionId={sessionId} inPanel />}
      {body}
      {state?.dialog && <PageQuestion key={state.dialog.id} sessionId={sessionId} question={state.dialog} />}
      <Dialog
        open={confirmWindow !== null}
        onClose={() => setConfirmWindow(null)}
        title={confirmWindow ? 'Open the browser window?' : 'Hide the browser window?'}
        size="prompt"
        // WHY: marks the confirm for `shoot` (photo build only draws it); invisible.
        screen="chat/browser/window-confirm"
      >
        <p className="text-sm text-fg-2">
          {confirmWindow ? 'Opening' : 'Hiding'} the window restarts the browser. Pages reopen where they were, but anything typed and not yet sent is lost.
          {otherChats > 0 ? ` This also affects ${otherChats} other chat${otherChats === 1 ? '' : 's'} using the browser.` : ''}
        </p>
        <div className="flex justify-end gap-2 mt-4">
          <Button variant="secondary" onClick={() => setConfirmWindow(null)}>Cancel</Button>
          <Button variant="primary" onClick={() => void applyWindow(!!confirmWindow)}>{confirmWindow ? 'Open window' : 'Hide window'}</Button>
        </div>
      </Dialog>
    </div>
  );
}
