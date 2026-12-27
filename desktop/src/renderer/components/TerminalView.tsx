import React, { useEffect, useLayoutEffect, useRef } from 'react';
import { hiddenTerminalSize, savedTerminalBottomInset, saveTerminalBottomInset, saveProgramSize } from './terminal-hidden-size';
import { keepProgramSize, gridOverflow, type SizeBasis } from './terminal-size-lock';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { applyClaudeCodeWidths } from '../../shared/terminal-widths';
import { WebglAddon } from '@xterm/addon-webgl';
import {
  releaseWebgl, claimWebglSlot, releaseWebglSlot, noteWebglShown, webglSlotFree, type WebglHolder,
  webglContextOf, loseWebglContext, trimWebglPool,
  noteWebglWorks, webglWorksHere, rememberWebglCell, webglCellFor,
} from './terminal-webgl';
import '@xterm/xterm/css/xterm.css';
import { usePtyOutput } from '../hooks/useIpc';
import { usePtyReset } from '../hooks/usePtyReset';
import { createTerminalFeeder, type TerminalFeeder } from '../hooks/terminal-feeder';
import { noteTerminalShown } from '../state/switch-marks';
import { registerTerminal, unregisterTerminal, notifyBufferReady, noteAtlasClear } from '../hooks/terminal-registry';
import { useTerminalLooked } from '../hooks/useTerminalLooked';
import { createTerminalKeyHandler } from './terminal-key-handler';
import { useTerminalMenu } from './use-terminal-menu';
import { terminalFileDrop } from './terminal-file-drop';
import { attachTerminalLinks } from './terminal-links';
import { attachRenderPause, type RenderPause } from './xterm-render-pause';
import { useTheme } from '../state/theme-context';
import { getCapabilities } from '../platform';
import { phoneTerminalLayout } from '../device';
import { isWorkbenchMode, workbenchTerminalBacking, TERMINAL_BACKING_STYLE } from '../workbench-mode';
import { computeTerminalSurface } from '../themes/theme-engine';
import { ScreenMark } from '../shoot-mode';
import { swipeAction } from './terminal-swipe';

// Photo-only build flag (vite.config.ts `define`); see shoot-mode.tsx.
declare const __SHOOT__: boolean;

// Fixed font: the user's chat font may be proportional, which breaks xterm's grid.
const TERMINAL_FONT = "'Cascadia Code', 'Cascadia Mono', Consolas, monospace";

/** xterm theme from the CSS variables. `background` picks the token painted OPAQUE (decided by
 *  computeTerminalSurface). Must be a resolved `#…`/`rgb(…)`: xterm throws on keywords such as
 *  'transparent' and falls back to black. */
function getXtermTheme(background: 'canvas' | 'panel'): { background: string; foreground: string; cursor: string; selectionBackground: string } {
  const s = getComputedStyle(document.documentElement);
  const fg = s.getPropertyValue('--fg').trim() || '#E0E0E0';
  const accent = s.getPropertyValue('--accent').trim() || '#264f78';
  const bg = background === 'panel'
    ? (s.getPropertyValue('--panel').trim() || '#191919')
    : (s.getPropertyValue('--canvas').trim() || '#0A0A0A');
  return { background: bg, foreground: fg, cursor: fg, selectionBackground: accent + '4D' };
}

interface Props {
  sessionId: string;
  visible: boolean;
}

// ONE window 'resize' listener for every mounted terminal (listeners must not grow with tab count).
// Hidden terminals re-fit too, so showing one never makes ConPTY reflow.
// Guard: tests/busy-app-render-budget.test.tsx ("of every other kind").
const windowResizeHandlers = new Set<() => void>();
function runWindowResizeHandlers(): void {
  for (const handler of windowResizeHandlers) handler();
}
function onWindowResize(handler: () => void): () => void {
  if (windowResizeHandlers.size === 0) window.addEventListener('resize', runWindowResizeHandlers);
  windowResizeHandlers.add(handler);
  return () => {
    windowResizeHandlers.delete(handler);
    if (windowResizeHandlers.size === 0) window.removeEventListener('resize', runWindowResizeHandlers);
  };
}

// Memoised at the bottom of the file — see the WHY there.
function TerminalView({ sessionId, visible }: Props) {
  const containerRef = useRef<HTMLDivElement>(null);
  // Overlay scrollbar thumb, so a native gutter doesn't eat the rightmost column.
  const thumbRef = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const webglRef = useRef<WebglAddon | null>(null);
  // Lets the theme effect rebuild WebGL with the mount effect's loss handler and retry cap.
  const attachWebglRef = useRef<((mayTakeHiddenLayer: boolean) => boolean) | null>(null);
  // WebGL layers stay within the browser's limit of 16 (terminal-webgl.ts). showWebgl lives in the
  // mount effect to share the retry counter.
  const showWebglRef = useRef<(() => boolean) | null>(null);
  // Did THIS show build a brand-new WebGL layer? The glyph-atlas heal skips it then.
  const freshLayerOnShowRef = useRef(false);
  // Pauses DRAWING (never the buffer) while hidden. Null when this xterm lacks the hook.
  const renderPauseRef = useRef<RenderPause | null>(null);
  // The one way PTY text enters xterm: flow control (terminal-feeder.ts). Rebuilt per session id.
  const feederRef = useRef<{ id: string; feeder: TerminalFeeder } | null>(null);
  const updateThumbRef = useRef<(() => void) | null>(null);
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  // Previous `visible`, updated only in the visibility effect, so the atlas heal can skip mount.
  const wasVisibleRef = useRef<boolean | null>(null);
  const { activeTheme, reducedEffects } = useTheme();
  // UI Workbench only (`?mode=workbench&termBacking=`); always 'today' in Electron/Android.
  const [workbenchBacking] = React.useState(workbenchTerminalBacking);
  const backingStyle = workbenchBacking === 'today' ? null : TERMINAL_BACKING_STYLE[workbenchBacking];

  // Detect if the theme has a visual background (wallpaper image, gradient, or glassmorphism)
  const bg = activeTheme?.background;
  // The theme engine's choice of opaque backing; the workbench overrides it for comparisons.
  const shippedBacking = computeTerminalSurface(bg).backing;
  const xtermBackground = backingStyle?.xtermBackground ?? shippedBacking;
  // Read through a ref so a theme switch recolours terminals instead of rebuilding them
  // (a rebuild loses scrollback).
  const xtermBackgroundRef = useRef(xtermBackground);
  xtermBackgroundRef.current = xtermBackground;
  const hasWallpaper = bg?.type === 'image' && !!bg.value;
  const hasGradient = bg?.type === 'gradient' && !!bg.value;
  const hasBlur = !!(bg?.['panels-blur'] && bg['panels-blur'] > 0 && !reducedEffects);
  // Terminal needs to be see-through when any visual background is active
  const seeThrough = hasWallpaper || hasGradient || hasBlur;
  // Readability layer for image themes: the theme's pre-blurred `terminal-value` asset, else the
  // wallpaper with a CSS filter (static image, so cheap). Reduced effects skips the fallback.
  const terminalBgAsset = hasWallpaper ? bg?.['terminal-value'] : undefined;
  const terminalBgFallback = hasWallpaper && !terminalBgAsset && !reducedEffects ? bg?.value : undefined;
  const terminalBg = terminalBgAsset ?? terminalBgFallback;
  const needsRuntimeBlur = !!terminalBgFallback;

  // Sync xterm theme when app theme changes. Always keep WebGL for performance.
  useEffect(() => {
    if (!terminalRef.current) return;
    requestAnimationFrame(() => {
      const terminal = terminalRef.current;
      if (!terminal) return;
      // Always opaque (WebGL requires it); see-through comes from the container's opacity.
      terminal.options.theme = getXtermTheme(xtermBackground);

      // Re-attach WebGL if lost. Only a shown terminal may take a hidden one's layer at the limit.
      if (!webglRef.current) {
        attachWebglRef.current?.(visibleRef.current);
      }
    });
  }, [activeTheme, xtermBackground]);

  useEffect(() => {
    if (!containerRef.current) return;

    // Touch screens are display-only: typing goes through the InputBar textarea, since xterm's
    // hidden one summons the keyboard and has mobile IME bugs.
    const touch = phoneTerminalLayout();
    const terminal = new Terminal({
      allowProposedApi: true,
      cursorBlink: true,
      // No cursor when unfocused: Claude's redraws make it bounce while in chat view.
      cursorInactiveStyle: 'none',
      fontSize: touch ? 12 : 14,
      fontFamily: TERMINAL_FONT,
      theme: getXtermTheme(xtermBackgroundRef.current),
      disableStdin: touch,
    });

    const fitAddon = new FitAddon();
    terminal.loadAddon(fitAddon);
    // Claude Code's emoji widths (as in session-screens.ts); Unicode 11 alone garbles joined emoji.
    applyClaudeCodeWidths(terminal);
    terminal.open(containerRef.current);
    attachTerminalLinks(terminal);

    // Start paused if mounted hidden; done before WebGL so no first frame is drawn.
    const renderPause = attachRenderPause(terminal);
    renderPauseRef.current = renderPause;
    if (!visibleRef.current) renderPause?.setHidden(true);

    // Overlay scrollbar, sized from the buffer. Display only (not draggable).
    const updateThumb = () => {
      const thumb = thumbRef.current;
      const term = terminalRef.current ?? terminal;
      if (!thumb || !term) return;
      const buf = term.buffer.active;
      const rows = term.rows;
      const total = buf.length;
      // Nothing to scroll: hide.
      if (total <= rows) {
        thumb.style.opacity = '0';
        return;
      }
      // 4px inset top and bottom.
      const containerH = containerRef.current?.clientHeight ?? 0;
      const trackH = Math.max(0, containerH - 8);
      const thumbH = Math.max(24, (rows / total) * trackH);
      const maxTop = trackH - thumbH;
      const scrollFraction = buf.viewportY / (total - rows);
      // Start at the content's top (inset below the header), not the wrapper's.
      const contentTop = containerRef.current?.offsetTop ?? 0;
      const top = contentTop + 4 + scrollFraction * maxTop;
      thumb.style.height = `${thumbH}px`;
      thumb.style.top = `${top}px`;
      thumb.style.opacity = '0.55';
    };
    // One update per frame: xterm scrolls on every line, and each update forces a layout.
    // A hidden terminal skips it; the visibility effect redraws on show.
    let thumbRaf: number | null = null;
    const scheduleThumb = () => {
      if (thumbRaf !== null || !visibleRef.current) return;
      thumbRaf = requestAnimationFrame(() => { thumbRaf = null; updateThumb(); });
    };
    updateThumbRef.current = updateThumb;
    terminal.onScroll(scheduleThumb);
    // Initial paint after layout settles.
    const thumbInitTimer = setTimeout(updateThumb, 120);

    // WebGL context loss (GPU reset, driver crash) leaves stale glyphs over an intact buffer,
    // so dispose, re-attach and repaint. After 3 losses stay on the DOM renderer; the count
    // resets after 30 minutes without one.
    const RETRY_RESET_MS = 30 * 60 * 1000;
    let webglContextLossRetries = 0;
    let lastContextLossAt = 0;
    // This terminal's place in the window's WebGL pool (terminal-webgl.ts).
    const holder: WebglHolder = {
      isVisible: () => visibleRef.current,
      evict: () => releaseLayer(),
    };
    /** Give this terminal's layer back now. */
    const releaseLayer = () => {
      const webgl = webglRef.current;
      releaseWebglSlot(holder);
      if (!webgl) return;
      webglRef.current = null;   // first, so a late loss event for this layer is ignored
      releaseWebgl(webgl);
    };
    /** True when this call built a WebGL layer. `mayTakeHiddenLayer`: at the limit, take the least
     *  recently shown hidden terminal's (shown terminals only). */
    const attachWebgl = (mayTakeHiddenLayer: boolean): boolean => {
      const term = terminalRef.current ?? terminal;
      if (!term || webglRef.current) return false;   // one layer at a time
      if (!mayTakeHiddenLayer && !webglSlotFree()) return false;
      claimWebglSlot(holder);
      try {
        const webgl = new WebglAddon();
        webgl.onContextLoss(() => {
          // Already released (releaseLayer): not a loss.
          if (webglRef.current !== webgl) return;
          webgl.dispose();
          webglRef.current = null;
          releaseWebglSlot(holder);   // a lost context no longer counts against the limit
          const now = Date.now();
          if (now - lastContextLossAt > RETRY_RESET_MS) {
            webglContextLossRetries = 0;
          }
          lastContextLossAt = now;
          if (webglContextLossRetries >= 3) {
            // Give up: DOM renderer for the rest of this session.
            term.refresh(0, term.rows - 1);
            return;
          }
          webglContextLossRetries += 1;
          // Hidden terminals rebuild only into a free slot.
          attachWebgl(visibleRef.current);
          // Repaint now to replace the corrupted glyphs.
          term.refresh(0, term.rows - 1);
        });
        term.loadAddon(webgl);
        webglRef.current = webgl;
        noteWebglWorks();   // lets layerless terminals expect one when shown (sizingCell)
        return true;
      } catch {
        // DOM renderer fallback.
        releaseWebglSlot(holder);
        return false;
      }
    };
    // Past 16 contexts the browser kills the oldest, so at the limit a hidden terminal mounts
    // without one and takes one when shown. Only the drawing layer moves, never the buffer
    // (the prompt detector and menu drivers read it).
    attachWebgl(visibleRef.current);
    attachWebglRef.current = attachWebgl;
    // Three losses in a row: stay on DOM drawing.
    const gaveUpWebgl = () => webglContextLossRetries >= 3 && Date.now() - lastContextLossAt <= RETRY_RESET_MS;
    showWebglRef.current = () => {
      noteWebglShown(holder);
      if (webglRef.current) return false;   // kept its layer: the usual case
      // No fourth attempt inside the retry window.
      if (gaveUpWebgl()) return false;
      const built = attachWebgl(true);
      if (built) noteWebglShown(holder);
      return built;
    };

    // Copy/paste keys. Ctrl+V must preventDefault or xterm's paste listener pastes twice.
    terminal.attachCustomKeyEventHandler(createTerminalKeyHandler(terminal));

    terminalRef.current = terminal;
    fitAddonRef.current = fitAddon;
    registerTerminal(sessionId, terminal);

    // Ready for output: main flushes what it buffered before mount.
    window.claude.session.signalReady(sessionId);

    // Fit and sync the PTY size. Skip a 0x0 (hidden) box, or text bunches into one column.
    // Windows ConPTY re-emits its buffer on every resize, duplicating it in scrollback, so:
    // (1) skip the IPC if cols/rows are unchanged; (2) send real changes 120ms after they settle
    // (xterm itself fits at once).
    let lastCols = 0;
    let lastRows = 0;
    // Workbench only (no PTY): write a fixture screen after the first fit that ran; earlier the
    // box is 0x0 and the text lays out at 80 columns. The literal DEV/__SHOOT__ check must sit at
    // the import so production builds drop the fixture.
    let wroteWorkbenchScreen = false;
    let disposed = false;
    const writeWorkbenchScreenOnce = () => {
      // @ts-ignore TS1343 — import.meta is intercepted by Vite at build time
      if (wroteWorkbenchScreen || !((import.meta.env.DEV || (typeof __SHOOT__ !== 'undefined' && __SHOOT__)) && isWorkbenchMode())) return;
      wroteWorkbenchScreen = true;
      import('../dev/workbench/fixtures/terminal-screen').then(({ renderTerminalScreen }) => {
        // Disposed while the import was loading.
        if (disposed) return;
        terminal.write(renderTerminalScreen(terminal.cols, terminal.rows));
      }).catch((err) => console.warn('[workbench] terminal fixture failed to load', err));
    };
    let pendingCols = 0;
    let pendingRows = 0;
    let debounceTimer: ReturnType<typeof setTimeout> | null = null;
    // The first flush is the mount fit, not a user resize.
    let hasFlushedResize = false;
    const flushResize = () => {
      debounceTimer = null;
      if (pendingCols === lastCols && pendingRows === lastRows) return;
      lastCols = pendingCols;
      lastRows = pendingRows;
      window.claude.session.resize(sessionId, pendingCols, pendingRows);
      // The next new session starts at this size. Phone layout only.
      if (holdRowsOnTouch) saveProgramSize(pendingCols, pendingRows);
      // A resize clears a corrupt glyph atlas (users try resizing first; a repaint alone keeps the
      // bad GPU texture). Debounced call only, and not the first flush: the atlas is shared, so
      // clearing re-rasterizes every open terminal.
      if (hasFlushedResize) {
        (terminalRef.current ?? terminal).clearTextureAtlas();
        // Test-rig counter: each clear re-rasterizes every terminal.
        noteAtlasClear();
      }
      hasFlushedResize = true;
    };
    // A hidden terminal (0x0) still sends the size it WILL have (terminal-hidden-size.ts), else a new
    // session draws at 80x24 and redraws, printing twice on a phone.
    // Touch screens: the program's size follows the WINDOW, not the chrome over the terminal
    // (terminal-size-lock.ts). Electron always fits.
    const holdRowsOnTouch = phoneTerminalLayout();   // device.ts; keyboard.css's [data-term-lift] rule must agree
    let basis: SizeBasis | null = null;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- FitAddon reads the same private field
    const cellSize = (): { width: number; height: number } | undefined => (terminal as any)._core?._renderService?.dimensions?.css?.cell;
    /** Key for the remembered WebGL cell size: character measure and zoom. */
    const cellKey = (): string | null => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- xterm's private char measure (kept in its minified build)
      const ch = (terminal as any)._core?._charSizeService;
      return ch?.width > 0 && ch?.height > 0 ? `${ch.width}x${ch.height}@${window.devicePixelRatio || 1}` : null;
    };
    /**
     * Cell size for sizing a HIDDEN phone terminal. It may have no WebGL layer (webgl pool), and the DOM
     * cell is slightly wider than WebGL's, so use the live or remembered WebGL cell, else nothing.
     * The DOM cell is right only when DOM is what it will show with.
     */
    const sizingCell = (): { width: number; height: number } | undefined => {
      const cell = cellSize();
      if (webglRef.current) {
        const key = cellKey();
        if (key && cell) rememberWebglCell(key, cell);
        return cell;
      }
      if (!webglWorksHere() || gaveUpWebgl()) return cell;
      const key = cellKey();
      return key ? webglCellFor(key) : undefined;
    };
    const basisFor = (cols: number, cell = cellSize()): SizeBasis => {
      return { winW: window.innerWidth, winH: window.innerHeight, cellW: cell?.width ?? 0, cellH: cell?.height ?? 0, cols };
    };
    /** Slide the grid up by its overhang; keyboard.css adds this to the lift. */
    let liftPx = -1;
    const setGridLift = (el: HTMLElement) => {
      if (!holdRowsOnTouch) return;
      const xs = terminal.element ? getComputedStyle(terminal.element) : null;
      const padY = xs ? (parseFloat(xs.paddingTop) || 0) + (parseFloat(xs.paddingBottom) || 0) : 0;
      const px = gridOverflow(terminal.rows, cellSize()?.height ?? 0, padY, el.clientHeight);
      if (px === liftPx) return;   // performance rule 6: skip an unchanged write
      liftPx = px;
      el.style.setProperty('--term-grid-lift', `${px}px`);
    };
    const proposeHidden = (el: HTMLElement) => {
      const host = el.parentElement?.parentElement;
      const cell = sizingCell();
      if (!host || !terminal.element || !cell) return;
      const cs = getComputedStyle(el);
      const xs = getComputedStyle(terminal.element);
      const px = (v: string) => parseFloat(v) || 0;
      const size = hiddenTerminalSize({
        hostWidth: host.clientWidth, hostHeight: host.clientHeight,
        top: px(cs.top), bottom: savedTerminalBottomInset() ?? px(cs.bottom), left: px(cs.left), right: px(cs.right),
        padTop: px(xs.paddingTop), padBottom: px(xs.paddingBottom), padLeft: px(xs.paddingLeft), padRight: px(xs.paddingRight),
        scrollbarWidth: terminal.options.scrollback === 0 ? 0 : (terminal.options.overviewRuler?.width || 14),
        cellWidth: cell.width, cellHeight: cell.height,
      });
      if (!size) return;
      // Same window and columns: keep it. The guess can be a row off, not worth a redraw.
      if (keepProgramSize(basis, basisFor(size.cols, cell))) return;
      if (terminal.cols !== size.cols || terminal.rows !== size.rows) terminal.resize(size.cols, size.rows);
      basis = basisFor(size.cols, cell);
      queueSize(size.cols, size.rows);
    };
    const queueSize = (cols: number, rows: number) => {
        // Compare with the queued size if any, else the last sent: otherwise A→B→A inside the debounce
        // flushes the stale B.
        const targetCols = debounceTimer !== null ? pendingCols : lastCols;
        const targetRows = debounceTimer !== null ? pendingRows : lastRows;
        if (cols === targetCols && rows === targetRows) return;
        pendingCols = cols;
        pendingRows = rows;
        if (debounceTimer !== null) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(flushResize, 120);
    };
    const fitAndSync = () => {
      try {
        const el = containerRef.current;
        if (!el) return;
        // Hidden sizing is phone-only: on desktop it could resize a session another window or phone shows.
        if (el.clientWidth === 0 || el.clientHeight === 0) { if (holdRowsOnTouch) proposeHidden(el); return; }
        if (holdRowsOnTouch && visibleRef.current) saveTerminalBottomInset(parseFloat(getComputedStyle(el).bottom) || 0);
        // Touch, same window and columns: only chrome moved. Keep the size (a resize makes Claude Code
        // print lines twice) and slide the grid (terminal-size-lock.ts).
        // A shown terminal also records the WebGL cell for hidden ones.
        if (holdRowsOnTouch) sizingCell();
        const proposed = holdRowsOnTouch ? fitAddon.proposeDimensions() : undefined;
        if (proposed?.cols && keepProgramSize(basis, basisFor(proposed.cols))) {
          // Here too: a phone terminal sized while hidden takes this early exit on first show.
          writeWorkbenchScreenOnce();
          setGridLift(el);
          updateThumb();
          return;
        }
        fitAddon.fit();
        writeWorkbenchScreenOnce();
        // Height changed: resize the thumb.
        updateThumb();
        const dims = fitAddon.proposeDimensions();
        if (!dims || !dims.cols || !dims.rows) return;
        basis = basisFor(dims.cols);
        setGridLift(el);
        queueSize(dims.cols, dims.rows);
      } catch {
        // Ignore fit errors during teardown
      }
    };

    // Delay so the container is laid out.
    const timer = setTimeout(fitAndSync, 100);

    // Keyboard input to the PTY, only while terminal view is active: xterm's paste listener fires even
    // when hidden, so pasting into chat would also reach the PTY.
    // Not wired on touch: disableStdin doesn't cover that paste listener.
    if (!touch) {
      terminal.onData((data) => {
        if (!visibleRef.current) return;
        window.claude.session.sendInput(sessionId, data);
      });
    }

    // Touch: one-finger drag scrolls scrollback. Captured before xterm, which would select text
    // instead; touch selection is the trade-off.
    let touchScrollCleanup: (() => void) | null = null;
    if (touch) {
      const container = containerRef.current;
      let lastY = 0;
      let active = false;
      // Finger pixels per line (about the 12px font's cell height).
      const PX_PER_LINE = 16;
      // Carry the remainder so slow drags still scroll.
      let remainder = 0;

      const onTouchStart = (e: TouchEvent) => {
        if (e.touches.length !== 1) {
          active = false;
          return;
        }
        active = true;
        lastY = e.touches[0].clientY;
        remainder = 0;
      };
      const onTouchMove = (e: TouchEvent) => {
        if (!active || e.touches.length !== 1) return;
        // Block xterm's selection and pull-to-refresh.
        e.preventDefault();
        e.stopPropagation();
        const currentY = e.touches[0].clientY;
        // delta > 0: finger moved up, scroll down (and vice versa).
        const deltaPx = lastY - currentY + remainder;
        const lines = (deltaPx / PX_PER_LINE) | 0; // truncate toward zero
        if (lines !== 0) {
          // In Claude Code fullscreen mode the swipe becomes wheel reports (terminal-swipe.ts).
          const action = swipeAction(lines, {
            alternate: terminal.buffer.active.type === 'alternate',
            mouseTracking: terminal.modes.mouseTrackingMode !== 'none',
            cols: terminal.cols, rows: terminal.rows,
          });
          if (action.kind === 'send') window.claude.session.sendInput(sessionId, action.data);
          else terminal.scrollLines(action.lines);
          remainder = deltaPx - lines * PX_PER_LINE;
        } else {
          remainder = deltaPx;
        }
        lastY = currentY;
      };
      const onTouchEnd = () => {
        active = false;
        remainder = 0;
      };

      // Capture to run before xterm; passive:false on touchmove for preventDefault.
      container.addEventListener('touchstart', onTouchStart, { capture: true, passive: true });
      container.addEventListener('touchmove', onTouchMove, { capture: true, passive: false });
      container.addEventListener('touchend', onTouchEnd, { capture: true, passive: true });
      container.addEventListener('touchcancel', onTouchEnd, { capture: true, passive: true });

      touchScrollCleanup = () => {
        container.removeEventListener('touchstart', onTouchStart, { capture: true } as any);
        container.removeEventListener('touchmove', onTouchMove, { capture: true } as any);
        container.removeEventListener('touchend', onTouchEnd, { capture: true } as any);
        container.removeEventListener('touchcancel', onTouchEnd, { capture: true } as any);
      };
    }

    // Shared window listener (onWindowResize).
    const offWindowResize = onWindowResize(fitAndSync);

    // One fitAndSync per frame on container resize.
    let resizeRafId: number | null = null;
    const resizeObserver = new ResizeObserver(() => {
      if (resizeRafId !== null) return;
      resizeRafId = requestAnimationFrame(() => {
        resizeRafId = null;
        fitAndSync();
      });
    });
    resizeObserver.observe(containerRef.current);

    return () => {
      // Release what is still owed so the program isn't left braked.
      feederRef.current?.feeder.dispose();
      feederRef.current = null;
      clearTimeout(timer);
      clearTimeout(thumbInitTimer);
      if (thumbRaf !== null) cancelAnimationFrame(thumbRaf);
      updateThumbRef.current = null;
      if (debounceTimer !== null) clearTimeout(debounceTimer);
      if (resizeRafId !== null) cancelAnimationFrame(resizeRafId);
      offWindowResize();
      resizeObserver.disconnect();
      touchScrollCleanup?.();
      unregisterTerminal(sessionId);
      // The theme effect must not reach a disposed terminal.
      attachWebglRef.current = null;
      showWebglRef.current = null;
      // Take the context now; the layer is disposed with the terminal.
      const closingGl = webglRef.current ? webglContextOf(webglRef.current) : null;
      webglRef.current = null;   // first, so a late loss event for this layer is ignored
      renderPause?.dispose();
      renderPauseRef.current = null;
      disposed = true;
      terminalRef.current = null;   // a feeder still holding this terminal sees it is gone (isAlive)
      // Terminal first: disposing the layer alone would build a DOM renderer just to discard it.
      // Then release the context and pool slot now rather than at garbage collection.
      terminal.dispose();
      loseWebglContext(closingGl);
      releaseWebglSlot(holder);
    };
    // Only sessionId: a backing change recolours in place (see xtermBackgroundRef).
  }, [sessionId]);

  // Pause drawing while hidden. A LAYOUT effect so the repaint lands before the pane is painted.
  // The buffer is never paused: the prompt detector reads it.
  useLayoutEffect(() => {
    // Get the WebGL layer BEFORE drawing resumes so that repaint uses it. Hiding never releases.
    freshLayerOnShowRef.current = visible ? (showWebglRef.current?.() ?? false) : false;
    if (!visible) trimWebglPool();
    renderPauseRef.current?.setHidden(!visible);
    // Write the held-back backlog on show.
    if (visible) {
      // Switch marks: report the backlog size and when xterm has parsed it (an empty write queued
      // behind it). Dropped if no session switch follows.
      const owed = feederRef.current?.feeder.queued() ?? 0;
      feederRef.current?.feeder.wake();
      noteTerminalShown(owed, (cb) => { try { terminalRef.current?.write('', cb); } catch { /* terminal gone */ } });
      updateThumbRef.current?.();
    }
  }, [visible]);

  // Focus only: the ResizeObserver already re-fits on show; extra timed fits caused animation jank.
  useEffect(() => {
    const wasVisible = wasVisibleRef.current;
    wasVisibleRef.current = visible;
    if (visible && terminalRef.current) {
      // Heal a corrupt WebGL glyph atlas on hidden → shown. One terminal's GPU texture can go bad
      // (GPU reset, sleep) and draw solid boxes with no context-loss event; a resize doesn't fix it,
      // clearTextureAtlas() does. The atlas is shared, so this re-rasterizes every terminal.
      // Tied to `visible` so session switches heal too. Skips mount (a new terminal joins the warm
      // atlas) and a freshly built layer (its texture is new).
      if (wasVisible === false && !freshLayerOnShowRef.current) {
        terminalRef.current.clearTextureAtlas();
        // Test-rig counter (terminal-registry).
        noteAtlasClear();
      }
      const raf = requestAnimationFrame(() => terminalRef.current?.focus());
      return () => cancelAnimationFrame(raf);
    }
    if (!visible && terminalRef.current) {
      terminalRef.current.blur();
    }
  }, [visible, sessionId]);

  useTerminalLooked(sessionId, visible);

  // "Start over": the host couldn't resume the remote terminal and resends the whole buffer.
  // ORDER: register before the output listener, whose first registration drains a backlog that
  // may hold this reset (TerminalView-pty-reset test).
  usePtyReset(sessionId, () => {
    terminalRef.current?.reset();
    terminalRef.current?.scrollToBottom();
  });
  usePtyOutput(sessionId, (data) => {
    let held = feederRef.current;
    if (!held || held.id !== sessionId) {
      held?.feeder.dispose();
      held = {
        id: sessionId,
        feeder: createTerminalFeeder({
          write: (chunk, done) => {
            const t = terminalRef.current;
            // No terminal: nothing to wait for.
            if (!t) { done(); return; }
            t.write(chunk, () => { notifyBufferReady(sessionId); done(); });
          },
          ack: (chars) => window.claude.session.ackOutput?.(sessionId, chars),
          isHidden: () => !visibleRef.current,
          // Stops the feeder's pump once the terminal is gone.
          isAlive: () => terminalRef.current !== null,
          // A hidden window's backlog cut can break relative-cursor repaints: ask main for one repaint.
          onRepaintNeeded: () => window.claude.session.requestRepaint?.(sessionId),
          // Only a desktop window has a brake (the ack/repaint channels are served there).
          throttleHidden: getCapabilities().nativeWindows,
        }),
      };
      feederRef.current = held;
    }
    held.feeder.push(data);
  });

  // --terminal-xterm-opacity comes from the theme or slider. Solid themes force 1.
  const xtermOpacityStyle: React.CSSProperties['opacity'] = seeThrough
    ? 'var(--terminal-xterm-opacity)'
    : 1;
  // Fill the grid container and header gap. Under a wallpaper it is panel, so the strip below the
  // last row matches; a blur-only flat theme stays unfilled so the blur shows.
  const fillContainer = xtermBackground === 'panel' || !seeThrough;
  const backingColor = `var(--${xtermBackground})`;

  // Hides the native scrollbar (globals.css) under the floating thumb.
  const wrapperClass = [
    'terminal-overlay-scroll',
    visible ? undefined : 'terminal-hidden',
  ].filter(Boolean).join(' ');

  const menu = useTerminalMenu(terminalRef);

  return (
    <div
      className={wrapperClass}
      onContextMenu={menu.onContextMenu}
      {...terminalFileDrop((text) => { terminalRef.current?.paste(text); terminalRef.current?.focus(); })}
      style={{
        position: 'absolute',
        // Wrapper stays full-bleed so the background runs behind the header; only the xterm content is inset.
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        borderRadius: 'var(--radius-md)',
        overflow: 'hidden',
        // visibility, not display:none: xterm needs a sized box to measure fonts and keep its buffer
        // (the prompt detector reads it). undefined, not 'visible', so an ancestor's hidden wins.
        visibility: visible ? undefined : 'hidden',
        // A hidden terminal must not block text selection in ChatView underneath.
        pointerEvents: visible ? 'auto' : 'none',
      }}
    >
      {visible && <ScreenMark name="chat/terminal" />}
      {menu.element}
      {terminalBg && (
        // terminal-wallpaper: hook for float-chrome.css.
        <div
          aria-hidden
          className="terminal-wallpaper"
          style={{
            position: 'absolute',
            inset: 0,
            backgroundImage: `url("${terminalBg}")`,
            backgroundSize: 'cover',
            backgroundPosition: 'center',
            // A static-image filter paints once, unlike backdrop-filter. Unused with a pre-baked asset.
            filter: needsRuntimeBlur ? 'blur(var(--terminal-bg-blur)) brightness(var(--terminal-bg-brightness))' : undefined,
            // Scale up so blur edges don't show.
            transform: needsRuntimeBlur ? 'scale(1.06)' : undefined,
          }}
        />
      )}
      {/* Header-gap strip: repeats the dimmed terminal surface above the inset grid, so there is no hard
          brightness or tint step at the header edge (also under wallpapers when the grid is filled). */}
      {seeThrough && (!terminalBg || fillContainer) && (
        <div
          aria-hidden
          data-term-lift=""
          style={{
            position: 'absolute',
            top: 0,
            left: 0,
            right: 0,
            height: 'var(--terminal-top-inset, 0px)',
            backgroundColor: backingColor,
            opacity: backingStyle ? backingStyle.xtermOpacity : 'var(--terminal-xterm-opacity, 0.6)',
          }}
        />
      )}
      {/* The same strip at the bottom, under the floating input bar and keyboard on touch. */}
      {seeThrough && (!terminalBg || fillContainer) && (
        <div
          aria-hidden
          data-terminal-gap="bottom"
          data-term-lift=""
          style={{
            position: 'absolute',
            bottom: 0,
            left: 0,
            right: 0,
            height: 'var(--terminal-bottom-inset, 0px)',
            backgroundColor: backingColor,
            opacity: backingStyle ? backingStyle.xtermOpacity : 'var(--terminal-xterm-opacity, 0.6)',
          }}
        />
      )}
      <div
        ref={thumbRef}
        className="terminal-scrollbar-thumb"
        aria-hidden
      />
      <div
        ref={containerRef}
        data-term-backing={workbenchBacking}
        // Rides up with the keyboard instead of shrinking (globals.css [data-term-lift]).
        data-term-lift=""
        style={{
          position: 'absolute',
          // Only the grid is inset below the header: Claude Code repaints from row 1, hidden otherwise.
          // The inset is the same in chat view, since a resize per toggle makes ConPTY re-emit its buffer.
          top: 'var(--terminal-top-inset, 0px)',
          // Matches the chat pane's frame edges; same in both views (no toggle reflow).
          left: 'var(--terminal-side-inset, 0px)',
          right: 'var(--terminal-side-inset, 0px)',
          // Lifts above the bottom frame strip. Read here: .app-content margin can't move this box.
          bottom: 'var(--terminal-bottom-inset, 0px)',
          // Workbench mock-ups override the opacity.
          opacity: backingStyle ? backingStyle.xtermOpacity : xtermOpacityStyle,
          // Fills the sub-row strip below the last cell row, else the WebView behind shows as a dark bar.
          backgroundColor: fillContainer ? backingColor : undefined,
          // Always re-point --terminal-backing at this fill: over remote access the engine's value can
          // differ from the wallpaper sheet painted here, leaving an off-colour strip under the last row.
          ...({ '--terminal-backing': backingColor } as React.CSSProperties),
        }}
      />
    </div>
  );
}

// Memo: App re-renders often and every hidden terminal would follow. Theme changes still arrive
// through context. Guard: tests/busy-app-render-budget.test.tsx.
export default React.memo(TerminalView);

// For tests whose useTheme mock relies on re-rendering with identical props.
export { TerminalView as UnmemoizedTerminalView };
