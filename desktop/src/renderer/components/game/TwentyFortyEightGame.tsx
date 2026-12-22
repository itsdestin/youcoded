// 2048: pixels, keys and animation; rules are pure in `twenty-forty-eight.ts`. Nothing here
// watches the assistant: you can look away for an hour and come back to the same board.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTheme } from '../../state/theme-context';
import { isTypingTarget } from '../../utils/is-typing-target';
import { prefersTouchInput } from '../../utils/touch-input';
import { swipeDirection } from './swipe';
import { Button, Pill } from '../ui';
import type { SoloGameProps } from './game-registry';
import RunOverCard from './RunOverCard';
import {
  SIZE, createGame, move, type Direction, type Game, type Rng, type Tile,
} from './twenty-forty-eight';

/*
 * Tile fill walks from `--inset` to `--accent`, both theme tokens so it inverts in dark themes
 * (mixing toward white, as sheet-theme.ts does, would not). Ink flips to `--on-accent` at 50%.
 */
const RAMP: Record<number, number> = {
  2: 14, 4: 22, 8: 30, 16: 38, 32: 46, 64: 55, 128: 64, 256: 73, 512: 82, 1024: 91,
};
/** Past 1024: pure accent. */
const accentPct = (value: number) => RAMP[value] ?? 100;
const tileFill = (value: number) =>
  `color-mix(in srgb, var(--accent) ${accentPct(value)}%, var(--inset))`;
const tileInk = (value: number) => (accentPct(value) >= 50 ? 'var(--on-accent)' : 'var(--fg)');

/** `e.key` is lower-cased first, so Caps Lock does not break WASD. */
const KEYS: Record<string, Direction> = {
  arrowleft: 'left', arrowright: 'right', arrowup: 'up', arrowdown: 'down',
  a: 'left', d: 'right', w: 'up', s: 'down',
};

/** Fractions of board width, so they scale with the resizable pane. */
const FRAME_INSET = '2.6%'; // board border to grid
const CELL_PAD = '1.6%';    // half the gap between tiles

export default function TwentyFortyEightGame({ onEnd, best, onExit, onlineBestUnknown }: SoloGameProps) {
  const { reducedEffects } = useTheme();
  // The rules module never calls Math.random itself.
  const rng = useRef<Rng>(Math.random).current;
  const [game, setGame] = useState<Game>(() => createGame(rng));
  const boardRef = useRef<HTMLDivElement>(null);
  const [focused, setFocused] = useState(false);
  const swipeStart = useRef<{ x: number; y: number; id: number } | null>(null);
  const [boardPx, setBoardPx] = useState(0);
  // Report the score exactly once.
  const reported = useRef(false);

  useEffect(() => {
    if (game.over && !reported.current) {
      reported.current = true;
      onEnd(game.score);
    }
  }, [game.over, game.score, onEnd]);

  // Sized off the measured board, not `vw`: the pane is resizable.
  useLayoutEffect(() => {
    const el = boardRef.current;
    if (!el) return;
    const measure = () => setBoardPx(el.getBoundingClientRect().width);
    measure();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Focus on open unless the person is typing.
  useEffect(() => {
    if (!isTypingTarget(document.activeElement)) boardRef.current?.focus({ preventScroll: true });
  }, []);

  const restart = useCallback(() => {
    reported.current = false;
    setGame(createGame(rng));
    boardRef.current?.focus({ preventScroll: true });
  }, [rng]);

  // Bound to the board, not `window`, so it never eats the chat's arrow keys.
  const onKeyDown = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
    // Modifier combos belong to the app.
    if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    // Enter retries a dead board; arrows do not (still the reflex of someone trying to move).
    if (e.key === 'Enter') {
      if (overRef.current) { e.preventDefault(); restart(); }
      return;
    }
    const dir = KEYS[e.key.toLowerCase()];
    if (!dir) return;
    // Stop the arrow also scrolling the pane.
    e.preventDefault();
    setGame((g) => (g.over ? g : move(g, dir, rng).game));
  }, [rng, restart]);

  // A ref: the memoised handler would read a stale `game.over`.
  const overRef = useRef(game.over);
  useEffect(() => { overRef.current = game.over; }, [game.over]);

  // Ghosts are swallowed tiles, rendered only to animate out.
  const painted = useMemo<{ tile: Tile; ghost: boolean }[]>(() => [
    ...game.tiles.map((tile) => ({ tile, ghost: false })),
    ...(reducedEffects ? [] : game.ghosts.map((tile) => ({ tile, ghost: true }))),
  ], [game.tiles, game.ghosts, reducedEffects]);

  return (
    <div className="p-3 flex-1 min-h-0 flex flex-col gap-3">
      <div className="flex items-end gap-4">
        <Stat label="Score" value={game.score.toLocaleString()} />
        <Stat label="Best" value={best != null ? best.toLocaleString() : '—'} />
        <div className="flex-1" />
        {/* Reaching 2048 does not stop the run. */}
        {game.won && <Pill tone="info">2048 reached</Pill>}
        <Button variant="secondary" size="sm" onClick={restart}>New game</Button>
      </div>

      <div
        ref={boardRef}
        tabIndex={0}
        role="application"
        aria-label="2048 board. Swipe, arrow keys or W A S D to slide the tiles."
        // While focused, the window-level arrow handler (ChatView scrolling) leaves the keys alone.
        data-game-keys="arrows"
        onKeyDown={onKeyDown}
        // Phones swipe; `touch-action: none` stops the page scrolling under it.
        onPointerDown={(e) => {
          swipeStart.current = { x: e.clientX, y: e.clientY, id: e.pointerId };
        }}
        onPointerUp={(e) => {
          const s = swipeStart.current;
          swipeStart.current = null;
          if (!s || s.id !== e.pointerId) return;
          const dir = swipeDirection(e.clientX - s.x, e.clientY - s.y);
          if (dir) setGame((g) => (g.over ? g : move(g, dir, rng).game));
        }}
        onPointerCancel={() => { swipeStart.current = null; }}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        className={[
          'relative w-full aspect-square rounded-lg border outline-none select-none touch-none',
          'bg-inset',
          // A ring on click focus too: focus decides whether keys work.
          focused ? 'border-accent ring-2 ring-accent/40' : 'border-edge',
        ].join(' ')}
      >
        <div className="absolute" style={{ inset: FRAME_INSET }}>
          {Array.from({ length: SIZE * SIZE }, (_, i) => (
            <Square key={i} row={Math.floor(i / SIZE)} col={i % SIZE}>
              <div className="w-full h-full rounded-md bg-well" />
            </Square>
          ))}

          {/* Live tiles and ghosts share ONE keyed list so a swallowed tile keeps its DOM node and can
              slide into the merge. */}
          {painted.map(({ tile, ghost }) => (
            <Square
              key={tile.id}
              row={tile.row}
              col={tile.col}
              style={{
                opacity: ghost ? 0 : 1,
                zIndex: ghost ? 1 : tile.merged ? 3 : 2,
                pointerEvents: 'none',
                transition: reducedEffects ? 'none' : 'transform 110ms ease-out, opacity 110ms ease-out',
              }}
            >
              {/* Keyed by value: a merge remounts the face, which replays the pop. */}
              <TileFace
                key={tile.value}
                value={tile.value}
                boardPx={boardPx}
                reducedEffects={reducedEffects}
              />
            </Square>
          ))}
        </div>

        {game.over && (
          <RunOverCard
            reason="No moves left"
            score={game.score.toLocaleString()}
            // A zero is not a new best.
            isBest={!onlineBestUnknown && game.score > 0 && game.score > (best ?? 0)}
            best={best != null && best > 0 && game.score <= best ? best.toLocaleString() : undefined}
            onRetry={restart}
            onExit={onExit}
            retryKeyHint="Enter"
          />
        )}
      </div>

      {/* Says which input is live. */}
      <p className="text-2xs text-fg-muted leading-relaxed">
        {prefersTouchInput()
          ? 'Swipe on the board to slide the tiles. Nothing here is timed — leave it as long as you like.'
          : focused
          ? 'Arrow keys or W A S D to slide. Nothing here is timed — leave it as long as you like.'
          : 'Click the board (or Tab to it) to play with the keyboard.'}
      </p>

      {/* Only the score and the end of the run. */}
      <span className="sr-only" role="status" aria-live="polite">
        {game.over ? `No moves left. Final score ${game.score}.` : `Score ${game.score}.`}
      </span>
    </div>
  );
}

/** All percentages (translate moves whole cells), so no pixel measurements. */
function Square({ row, col, style, children }: {
  row: number; col: number; style?: React.CSSProperties; children?: React.ReactNode;
}) {
  return (
    <div
      style={{
        position: 'absolute',
        width: `${100 / SIZE}%`,
        height: `${100 / SIZE}%`,
        padding: CELL_PAD,
        transform: `translate(${col * 100}%, ${row * 100}%)`,
        ...style,
      }}
    >
      {children}
    </div>
  );
}

function TileFace({ value, boardPx, reducedEffects }: {
  value: number; boardPx: number; reducedEffects: boolean;
}) {
  // Mounts small, grows next frame. Reduced effects mounts full size.
  const [grown, setGrown] = useState(reducedEffects);
  useEffect(() => {
    if (reducedEffects) return;
    const raf = requestAnimationFrame(() => setGrown(true));
    return () => cancelAnimationFrame(raf);
  }, [reducedEffects]);

  // Smaller type for longer numbers.
  const digits = String(value).length;
  const scale = digits <= 2 ? 0.105 : digits === 3 ? 0.085 : 0.066;

  return (
    <div
      className="w-full h-full rounded-md flex items-center justify-center font-semibold tabular-nums"
      style={{
        background: tileFill(value),
        color: tileInk(value),
        fontSize: boardPx ? `${Math.max(10, boardPx * scale)}px` : `${scale * 100}%`,
        transform: `scale(${grown ? 1 : 0.74})`,
        transition: reducedEffects ? 'none' : 'transform 110ms ease-out',
      }}
    >
      {value}
    </div>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <span className="flex flex-col leading-tight">
      <span className="text-2xs text-fg-muted">{label}</span>
      <span className="text-sm font-semibold text-fg tabular-nums">{value}</span>
    </span>
  );
}

/*
 * Every ramp step was measured against the four built-in themes (all ≥3:1 for large bold
 * text). The ramp starts at 14%, not 10%, so a 2 does not read as an empty square.
 */
