// The terminal of a chat another device runs. It draws the rows the running device sends (shared/watch-screen.ts) as plain text.
// WHY not xterm: a terminal program answers some output by itself and takes pastes, and none of that may reach the running device. Only a key the person
// pressed goes there, one at a time, by name (state/type-into-terminal.ts). Typed words go as a chat message.
import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { EmptyState } from '../ui';
import { useWatchState } from '../../state/watch-state';
import { terminalDataOfKey, typeIntoTerminal } from '../../state/type-into-terminal';
import { phoneTerminalLayout } from '../../device';
import { isWorkbenchMode } from '../../workbench-mode';
import { ScreenMark } from '../../shoot-mode';
import { RUN_BOLD, RUN_DIM, RUN_INVERSE, RUN_ITALIC, RUN_STRIKE, RUN_UNDERLINE, RUN_WIDE, type ScreenColour, type ScreenRun, type WatchScreen } from '../../../shared/watch-screen';

const FONT = "'Cascadia Code', 'Cascadia Mono', Consolas, monospace";
const ASK_MS = 500;

// xterm's own 16 colours and its 256-colour cube, so the picture matches the terminal on the running device.
const BASE16 = ['#2e3436', '#cc0000', '#4e9a06', '#c4a000', '#3465a4', '#75507b', '#06989a', '#d3d7cf', '#555753', '#ef2929', '#8ae234', '#fce94f', '#729fcf', '#ad7fa8', '#34e2e2', '#eeeeec'];
function colour(c: ScreenColour): string | undefined {
  if (c === null) return undefined;
  if (typeof c === 'string') return c;
  if (c < 16) return BASE16[c];
  if (c >= 232) { const v = 8 + (c - 232) * 10; return `rgb(${v},${v},${v})`; }
  const step = (n: number): number => (n === 0 ? 0 : 55 + n * 40);
  return `rgb(${step(Math.floor((c - 16) / 36))},${step(Math.floor((c - 16) / 6) % 6)},${step((c - 16) % 6)})`;
}
function runStyle([, fg, bg, flags]: ScreenRun): React.CSSProperties {
  const inverse = !!(flags & RUN_INVERSE);
  const decoration = [flags & RUN_UNDERLINE ? 'underline' : '', flags & RUN_STRIKE ? 'line-through' : ''].join(' ').trim();
  return {
    color: inverse ? colour(bg) ?? 'var(--canvas)' : colour(fg),
    backgroundColor: inverse ? colour(fg) ?? 'var(--fg)' : colour(bg),
    fontWeight: flags & RUN_BOLD ? 700 : undefined,
    fontStyle: flags & RUN_ITALIC ? 'italic' : undefined,
    opacity: flags & RUN_DIM ? 0.6 : undefined,
    textDecoration: decoration || undefined,
    ...(flags & RUN_WIDE ? { display: 'inline-block', width: '2ch' } : {}),
  };
}

const Line = React.memo(function Line({ runs }: { runs: ScreenRun[] }) {
  return <div style={{ height: '1.2em' }}>{runs.map((r, i) => <span key={i} style={runStyle(r)}>{r[0]}</span>)}</div>;
}, (a, b) => JSON.stringify(a.runs) === JSON.stringify(b.runs));

/** 'scroll' = full size, moved sideways (the app's: a shrunk phone screen cannot be read); 'fit' = shrunk until the whole width shows, in the workbench only (`?watchTerm=fit`). */
const widthChoice = (): 'fit' | 'scroll' => (isWorkbenchMode() && new URLSearchParams(location.search).get('watchTerm') === 'fit' ? 'fit' : 'scroll');

/** Asks for the screen for as long as the view is on screen, and says when it no longer is. `wanted`: the width a phone would like the terminal. */
function useWatchedScreen(sessionId: string, visible: boolean, wanted: () => number | undefined): { screen: WatchScreen | null; unsupported: boolean } {
  const [screen, setScreen] = useState<WatchScreen | null>(null);
  const [unsupported, setUnsupported] = useState(false);
  const rev = useRef<number | null>(null);
  useEffect(() => { rev.current = null; setScreen(null); setUnsupported(false); }, [sessionId]);
  useEffect(() => {
    if (!visible) return undefined;
    const ask = window.claude.mesh?.watchTerminal;
    if (!ask) { setUnsupported(true); return undefined; }
    let live = true; let looking = false; let busy = false;
    const stop = (): void => { if (looking) { looking = false; void Promise.resolve(ask({ sessionId, on: false, since: rev.current })).catch(() => undefined /* benign: it stops by itself when not asked */); } };
    const tick = (): void => {
      if (document.visibilityState === 'hidden') { stop(); return; }
      if (busy) return;
      busy = true; looking = true;
      const cols = wanted();
      void Promise.resolve(ask({ sessionId, on: true, since: rev.current, ...(cols ? { cols } : {}) })).then((r) => {
        busy = false;
        if (!live) return;
        if (!r.ok) { if (r.reason !== 'offline') setUnsupported(true); return; }
        setUnsupported(false);
        if (r.screen) { rev.current = r.rev; setScreen(r.screen); }
      }, () => { busy = false; if (live) setUnsupported(true); /* a window that may not ask (remote access); a passing fault clears on the next answer */ });
    };
    tick();
    const timer = setInterval(tick, ASK_MS);
    document.addEventListener('visibilitychange', tick);
    return () => { live = false; clearInterval(timer); document.removeEventListener('visibilitychange', tick); stop(); };
  // eslint-disable-next-line react-hooks/exhaustive-deps -- `wanted` reads the live boxes each time; a new one needs no new loop
  }, [sessionId, visible]);
  return { screen, unsupported };
}

export default function WatchedTerminal({ sessionId, visible, notice }: { sessionId: string; visible: boolean; notice: string }) {
  const box = useRef<HTMLDivElement>(null);
  const measure = useRef<HTMLSpanElement>(null);
  // Only a phone asks: its screen is too narrow for a computer's terminal, as with Remote access. Computers keep the host's width.
  const { screen, unsupported } = useWatchedScreen(sessionId, visible, () => {
    const cell = (measure.current?.getBoundingClientRect().width ?? 0) / 10;
    const room = box.current?.clientWidth ?? 0;
    return phoneTerminalLayout() && cell > 0 && room > 0 ? Math.floor(room / cell) : undefined;
  });
  const state = useWatchState(sessionId)?.state;
  const atEnd = useRef(true);
  const [width, setWidth] = useState(0);
  const base = phoneTerminalLayout() ? 12 : 14;
  const mode = widthChoice();

  useEffect(() => {
    const el = box.current;
    if (!el || !visible) return undefined;
    const read = (): void => setWidth(el.clientWidth);
    read();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const watch = new ResizeObserver(read);
    watch.observe(el);
    return () => watch.disconnect();
  }, [visible]);

  // the width of one character at full size (0.6 of the size where it cannot be measured)
  const cell = (measure.current?.getBoundingClientRect().width ?? 0) / 10 || base * 0.6;
  const fontSize = mode === 'fit' && screen && width > 0 ? Math.min(base, (base * width) / (screen.cols * cell)) : base;
  // new output keeps the end in view, unless the person has scrolled up to read
  useLayoutEffect(() => { const el = box.current; if (el && atEnd.current) el.scrollTop = el.scrollHeight; }, [screen, fontSize, visible]);

  // like the terminal of a chat that runs here: it takes the keyboard when shown, unless the person is typing somewhere
  useEffect(() => { if (visible && !phoneTerminalLayout() && document.activeElement === document.body) box.current?.focus(); }, [visible, unsupported]);
  const onKeyDown = (e: React.KeyboardEvent): void => {
    const data = terminalDataOfKey(e, !!window.getSelection()?.toString());
    if (data === null) return;
    e.preventDefault();
    typeIntoTerminal(sessionId, data);
  };

  if (!visible) return null;
  return (
    <div className="absolute inset-0 bg-canvas" data-watched-terminal>
      <ScreenMark name="chat/terminal-watched" />
      {unsupported ? <div className="absolute inset-0 flex items-center justify-center"><EmptyState message={notice} /></div> : (
        <div
          ref={box}
          tabIndex={0}
          data-keyboard-owner
          aria-label="Terminal"
          onKeyDown={onKeyDown}
          onScroll={(e) => { const el = e.currentTarget; atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 8; }}
          className={`scroll-mask absolute overflow-auto select-text text-fg ${state && state !== 'live' ? 'opacity-50' : ''}`}
          style={{ top: 'var(--terminal-top-inset, 0px)', bottom: 'calc(var(--bottom-chrome-height, 5rem) + var(--input-edge-inset, 0px))', left: 'var(--terminal-side-inset, 0px)', right: 'var(--terminal-side-inset, 0px)' }}
        >
          <span ref={measure} aria-hidden className="absolute invisible" style={{ fontFamily: FONT, fontSize: base }}>0000000000</span>
          <div style={{ fontFamily: FONT, fontSize, whiteSpace: 'pre', lineHeight: 1.2, width: 'max-content', minWidth: '100%' }}>
            {screen?.lines.map((runs, i) => <Line key={i} runs={runs} />)}
          </div>
        </div>
      )}
    </div>
  );
}
