import { usePhonePlaces } from '../header/phone-place-nav';
import { useRef, useState, type PointerEvent as ReactPointerEvent } from 'react';
import ArcadeShell from './ArcadeShell';
import { GameConnection } from '../../state/game-types';
import { useTheme } from '../../state/theme-context';
import { clampDrawerWidth, applyGameWidthVar } from '../../state/drawer-width';
import { ScreenMark } from '../../shoot-mode';
import { Tooltip } from '../ui';

interface Props {
  connection: GameConnection;
  /** Chess's own room client (spec §3.1). Same interface, its own room —
   *  passed straight through to the shell, which picks by the open game's id. */
  chessConnection: GameConnection;
  incognito?: boolean;
  onToggleIncognito?: () => void;
}

// Outer shell of the games pane (surface and resize handle); routing and title live in <ArcadeShell>.
export default function GamePanel({ connection, chessConnection, incognito, onToggleIncognito }: Props) {
  const { gamePaneWidth, setGamePaneWidth, resetGamePaneWidth } = useTheme();
  const dragState = useRef<{ startX: number; startWidth: number } | null>(null);
  const dragRaf = useRef(0);
  const [dragging, setDragging] = useState(false);
  const fullScreen = usePhonePlaces();

  // Drag-to-resize (spec §4.3), deliberately identical in feel to the artifact
  // drawer's handle (SessionDrawer.tsx) — same 6px hit area, same cursor, same
  // double-click-to-reset — so the two right-hand panes don't drag differently.
  // The pane sits on the RIGHT, so dragging its LEFT edge left grows it:
  // width = startWidth + (startX - clientX).
  // The live preview writes the <html> --game-pane-width var once per frame,
  // NOT React state: a re-render per mousemove would re-render the whole game
  // board mid-drag. Pointer-up commits through setGamePaneWidth (clamp +
  // localStorage), which is also what records "the user has resized this pane".
  const onHandlePointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    dragState.current = { startX: e.clientX, startWidth: gamePaneWidth };
    (e.target as HTMLElement).setPointerCapture(e.pointerId);
    setDragging(true);
  };
  const onHandlePointerMove = (e: ReactPointerEvent<HTMLDivElement>) => {
    const s = dragState.current;
    if (!s) return;
    const next = clampDrawerWidth(s.startWidth + (s.startX - e.clientX), window.innerWidth);
    cancelAnimationFrame(dragRaf.current);
    dragRaf.current = requestAnimationFrame(() => applyGameWidthVar(next));
  };
  const onHandlePointerUp = (e: ReactPointerEvent<HTMLDivElement>) => {
    const s = dragState.current;
    if (!s) return;
    dragState.current = null;
    setDragging(false);
    cancelAnimationFrame(dragRaf.current);
    setGamePaneWidth(s.startWidth + (s.startX - e.clientX)); // setter clamps + persists
  };

  return (
    // Fills the framed-shell's drawer-pane slot (see ChatView); width, corners, margins and chrome-glass come from
    // .drawer-pane in globals.css. relative: context for the resize handle. game-panel: class hook for the 'float'
    // chrome style and the wallpaper glass rule.
    // bg-panel, not bg-inset: the cards in here are the first-level card (`bg-inset/50`), which only reads as a
    // lighter step on a `panel` surface, as in Settings.
    <div className={`game-panel relative h-full flex flex-col overflow-hidden${fullScreen ? '' : ' bg-panel'}`}>
      <ScreenMark name="chat/games" />
      {/* w-1.5 is a 6px hit area hugging the pane's left edge; the visible
          affordance is the hover/drag accent tint. Theme tokens only — no new
          backdrop-filter (react-renderer rule). */}
      {/* No resize edge when Games is a full screen on a phone (phone places): nothing to resize. */}
      {!fullScreen && (
      <Tooltip text="Drag to resize · double-click to reset">
        <div
          className={`absolute left-0 inset-y-0 w-1.5 cursor-col-resize z-10 transition-colors ${dragging ? 'bg-accent/50' : 'hover:bg-accent/30'}`}
          onPointerDown={onHandlePointerDown}
          onPointerMove={onHandlePointerMove}
          onPointerUp={onHandlePointerUp}
          onPointerCancel={onHandlePointerUp}
          onDoubleClick={resetGamePaneWidth}
        />
      </Tooltip>
      )}
      <ArcadeShell connection={connection} chessConnection={chessConnection} incognito={incognito} onToggleIncognito={onToggleIncognito} />
    </div>
  );
}
