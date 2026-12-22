// Chess board. Two shades of one surface, and players told apart by SHAPE (solid vs hollow):
// fill colour alone is not tellable apart on a board. Legality comes only from chess.js via
// game/chess.ts. Click a piece, then a dot; the picked-up square gets ring, wash and lift,
// because a wash alone vanishes on light themes.

import { useEffect, useMemo, useState } from 'react';
import { useGameState, useGameDispatch } from '../../state/game-context';
import { GameConnection } from '../../state/game-types';
import {
  colorForSeat,
  isPromotion,
  legalTargets,
  readPosition,
  startingPlay,
  type ChessPlay,
  type PlacedPiece,
  type PromotionPiece,
} from '../../game/chess';
import { Button, Pill, StatusStrip } from '../ui';

const SOLID: Record<string, string> = {
  k: '♚', q: '♛', r: '♜', b: '♝', n: '♞', p: '♟',
};
const OUTLINE: Record<string, string> = {
  k: '♔', q: '♕', r: '♖', b: '♗', n: '♘', p: '♙',
};

const PIECE_NAMES: Record<string, string> = {
  k: 'king', q: 'queen', r: 'rook', b: 'bishop', n: 'knight', p: 'pawn',
};

export type PieceTreatment = 'disc' | 'outline' | 'fill';

const FILES = 'abcdefgh';
const RANKS = '87654321';

interface Props {
  connection: GameConnection;
  /** 'outline' is the rule; the others are reachable by `?chess=` for comparison, never a setting. */
  treatment?: PieceTreatment;
}

/**
 * Square shading. 'contrast' is mixed from `--fg`, which contrasts with its surface in any
 * theme, including community ones; accent-based mixes can collapse to near-equal squares.
 * The others are workbench-only (`?board=`), never a setting.
 */
export type BoardShading = 'today' | 'soft' | 'contrast' | 'wood';

function boardShading(): BoardShading {
  if (typeof location === 'undefined') return 'contrast';
  const v = new URLSearchParams(location.search).get('board');
  return v === 'soft' || v === 'wood' || v === 'today' ? v : 'contrast';
}

/** The dark square's overlay; null for `today` (raw surface tokens). */
function boardShadeStyle(shading: BoardShading): { background: string } | null {
  switch (shading) {
    case 'soft':     return { background: 'color-mix(in srgb, var(--fg) 22%, transparent)' };
    // Shipping.
    case 'contrast': return { background: 'color-mix(in srgb, var(--fg) 36%, transparent)' };
    // Accent blended toward `--fg` first: pure accent can sit too close to the surface.
    case 'wood':     return { background: 'color-mix(in srgb, color-mix(in srgb, var(--accent) 60%, var(--fg)) 38%, transparent)' };
    default:         return null;
  }
}

export default function ChessBoard({ connection, treatment = 'outline' }: Props) {
  const state = useGameState();
  const dispatch = useGameDispatch();

  // `state.play` is opaque to the shell; this is where chess narrows it.
  const play = (state.play ?? startingPlay()) as ChessPlay;

  const mySeat = state.seat ?? 0;
  const myColor = colorForSeat(mySeat);
  const pieces = useMemo(() => readPosition(play.fen), [play.fen]);
  const shading = boardShading();
  const shadeStyle = boardShadeStyle(shading);

  const [selected, setSelected] = useState<string | null>(null);
  /** A pawn move waiting for its promotion choice. */
  const [promoting, setPromoting] = useState<{ from: string; to: string } | null>(null);

  const isMyTurn = state.seat !== null && state.turnSeat === state.seat;
  const isPlaying = state.screen === 'playing';
  const canMove = isMyTurn && isPlaying && !state.opponentDisconnected && !play.over;

  // A new position makes the selection stale.
  useEffect(() => {
    setSelected(null);
    setPromoting(null);
  }, [play.fen]);

  const targets = useMemo(
    () => (selected && canMove ? legalTargets(play.fen, selected) : []),
    [selected, canMove, play.fen],
  );

  const send = (from: string, to: string, promotion?: PromotionPiece) => {
    connection.makeMove(promotion ? { from, to, promotion } : { from, to });
    setSelected(null);
    setPromoting(null);
  };

  const onSquare = (square: string) => {
    if (!canMove) return;

    if (selected && targets.includes(square)) {
      // chess.js rejects a promotion with no piece named.
      if (isPromotion(play.fen, selected, square)) {
        setPromoting({ from: selected, to: square });
        return;
      }
      send(selected, square);
      return;
    }

    const piece = pieces[square];
    if (piece && piece.color === myColor) {
      setSelected(square === selected ? null : square);
      return;
    }

    // Anything else puts the piece down; nothing illegal is sent.
    setSelected(null);
  };

  // Your own colour at the bottom.
  const ranks = myColor === 'w' ? RANKS : [...RANKS].reverse().join('');
  const files = myColor === 'w' ? FILES : [...FILES].reverse().join('');

  return (
    <div className="p-3 flex flex-col gap-2 shrink-0">
      {state.opponentDisconnected && (
        <StatusStrip
          tone="busy"
          detail="They have a moment to come back before the game is called."
          action={
            // Secondary actions are outlined, never bare text.
            <Button
              variant="secondary"
              size="sm"
              onClick={() => { connection.leaveGame(); dispatch({ type: 'RETURN_TO_LOBBY' }); }}
            >
              Leave
            </Button>
          }
        >
          {state.opponent ?? 'Your opponent'} dropped out — waiting for them to reconnect
        </StatusStrip>
      )}

      <StatusLine play={play} canMove={canMove} isPlaying={isPlaying} opponent={state.opponent} />

      {/* The board is its full width OR the container height minus ~11rem, so a short pane does
          not cut off ranks. */}
      <div className="relative">
        <div className="aspect-square mx-auto grid grid-cols-8 grid-rows-8 rounded-md overflow-hidden border border-edge" style={{ width: 'min(100%, calc(100cqh - 11rem))' }}>
          {[...ranks].map((rank, r) =>
            [...files].map((file, c) => {
              const name = `${file}${rank}`;
              const piece = pieces[name];
              // By real coordinates, so flipping does not recolour squares.
              const dark = (FILES.indexOf(file) + Number(rank)) % 2 === 0;
              const isSelected = selected === name;
              const isTarget = targets.includes(name);
              const isCheck = play.checkSquare === name;
              const isLast = play.lastMove?.from === name || play.lastMove?.to === name;
              const mine = piece?.color === myColor;
              const interactive = canMove && ((mine ?? false) || isTarget);

              return (
                <button
                  key={name}
                  type="button"
                  // Only actionable squares take a tab stop.
                  tabIndex={interactive ? 0 : -1}
                  aria-label={squareLabel(name, piece, isTarget, isSelected)}
                  aria-pressed={isSelected}
                  onClick={() => onSquare(name)}
                  className={[
                    'relative flex items-center justify-center select-none p-0 border-0',
                    shading === 'today' ? (dark ? 'bg-well' : 'bg-inset') : 'bg-inset',
                    interactive ? 'cursor-pointer' : 'cursor-default',
                  ].join(' ')}
                >
                  {/* A real overlay: two `bg-*` utilities on one element do not blend. */}
                  {dark && shadeStyle && (
                    <span className="absolute inset-0" style={shadeStyle} aria-hidden="true" />
                  )}

                  {/* Washes over either shade. */}
                  {isLast && !isSelected && (
                    <span className="absolute inset-0 bg-accent/20" aria-hidden="true" />
                  )}
                  {isCheck && <span className="absolute inset-0 bg-destructive/30" aria-hidden="true" />}

                  {/* Ring first: a hard edge survives light themes. */}
                  {isSelected && (
                    <>
                      <span className="absolute inset-0 bg-accent/35" aria-hidden="true" />
                      <span className="absolute inset-0 ring-2 ring-inset ring-accent" aria-hidden="true" />
                    </>
                  )}

                  {isTarget && !piece && (
                    <span className="absolute w-[24%] h-[24%] rounded-full bg-accent/60" aria-hidden="true" />
                  )}
                  {isTarget && piece && (
                    <span className="absolute inset-0 ring-2 ring-inset ring-accent/70" aria-hidden="true" />
                  )}

                  {piece && (
                    <Piece
                      piece={piece}
                      yours={piece.color === myColor}
                      treatment={treatment}
                      lifted={isSelected}
                    />
                  )}

                  {c === 0 && (
                    <span className="absolute top-0 left-0.5 text-3xs leading-none pt-0.5 text-fg-muted" aria-hidden="true">{rank}</span>
                  )}
                  {r === 7 && (
                    <span className="absolute bottom-0 right-0.5 text-3xs leading-none pb-0.5 text-fg-muted" aria-hidden="true">{file}</span>
                  )}
                </button>
              );
            }),
          )}
        </div>

        {promoting && (
          <PromotionPicker
            onPick={(p) => send(promoting.from, promoting.to, p)}
            onCancel={() => setPromoting(null)}
            treatment={treatment}
          />
        )}
      </div>

      <div className="flex items-center gap-4">
        <LegendDot className="bg-accent" label="You" />
        <LegendDot className={treatment === 'outline' ? 'bg-fg-dim' : 'bg-fg-muted'} label="Opponent" />
      </div>
    </div>
  );
}

function StatusLine({
  play, canMove, isPlaying, opponent,
}: { play: ChessPlay; canMove: boolean; isPlaying: boolean; opponent: string | null }) {
  const them = opponent ?? 'Opponent';
  let text = '';
  if (play.over) {
    text = END_TEXT[play.over.reason];
  } else if (isPlaying) {
    const check = play.checkSquare ? 'Check — ' : '';
    text = `${check}${canMove ? 'your turn' : `${them}'s turn`}`;
  }

  return (
    <div className="flex items-center justify-between text-xs">
      <div className="flex items-center gap-1.5">
        <span className="w-3 h-3 rounded-full bg-accent" />
        <span className="text-fg-dim">You</span>
      </div>
      {text ? <Pill className="first-letter:uppercase">{text}</Pill> : <span />}
      <div className="flex items-center gap-1.5">
        <span className="text-fg-dim">{them}</span>
        <span className="w-3 h-3 rounded-full bg-fg-muted" />
      </div>
    </div>
  );
}

const END_TEXT: Record<string, string> = {
  'checkmate': 'Checkmate',
  'stalemate': 'Stalemate — draw',
  'insufficient-material': 'Draw — not enough pieces to mate',
  'threefold-repetition': 'Draw — same position three times',
  'fifty-move': 'Draw — fifty moves without a capture',
};

/** A blocking choice: under-promotion is a real move. */
function PromotionPicker({
  onPick, onCancel, treatment,
}: { onPick: (p: PromotionPiece) => void; onCancel: () => void; treatment: PieceTreatment }) {
  // Always the solid set: your pieces are solid in every treatment.
  const glyphs = treatment === 'disc' ? SOLID : SOLID;
  return (
    <div className="absolute inset-0 flex items-center justify-center bg-canvas/70 rounded-md">
      <div className="flex flex-col items-center gap-2 px-4 py-3 rounded-lg bg-panel border border-edge shadow-lg">
        <span className="text-xs text-fg-2">Promote to</span>
        <div className="flex gap-1">
          {(['q', 'r', 'b', 'n'] as const).map((p) => (
            <button
              key={p}
              type="button"
              aria-label={`Promote to ${PIECE_NAMES[p]}`}
              onClick={() => onPick(p)}
              className="w-10 h-10 flex items-center justify-center rounded-md bg-inset hover:bg-accent/20 border border-edge-dim text-fg text-xl leading-none transition-colors"
            >
              {glyphs[p]}
            </button>
          ))}
        </div>
        {/* Outlined: the four piece buttons are the decision (one primary per view). */}
        <Button variant="secondary" size="sm" onClick={onCancel}>Cancel</Button>
      </div>
    </div>
  );
}

/** SVG text in a viewBox so the glyph scales with its square, not the window. */
function Piece({
  piece, yours, treatment, lifted,
}: { piece: PlacedPiece; yours: boolean; treatment: PieceTreatment; lifted: boolean }) {
  const key = piece.type;
  const size = lifted ? 'w-[92%] h-[92%]' : 'w-[78%] h-[78%]';

  if (treatment === 'disc' && yours) {
    // `on-accent` is computed per theme to be legible on the accent.
    return (
      <span className="relative flex items-center justify-center w-[80%] h-[80%] rounded-full bg-accent">
        <Glyph char={SOLID[key]!} className="text-on-accent w-[78%] h-[78%]" />
      </span>
    );
  }
  if (treatment === 'outline') {
    // Shape differs, not only colour.
    return (
      <Glyph
        char={(yours ? SOLID[key] : OUTLINE[key])!}
        className={`${yours ? 'text-fg' : 'text-fg-dim'} ${size} transition-all`}
      />
    );
  }
  return (
    <Glyph
      char={SOLID[key]!}
      className={`${yours ? 'text-accent' : 'text-fg-muted'} ${size} transition-all`}
    />
  );
}

function Glyph({ char, className }: { char: string; className: string }) {
  return (
    <svg viewBox="0 0 100 100" className={`relative pointer-events-none ${className}`} aria-hidden="true">
      <text
        x="50"
        y="54"
        textAnchor="middle"
        dominantBaseline="central"
        fontSize="88"
        fill="currentColor"
      >
        {char}
      </text>
    </svg>
  );
}

function squareLabel(
  square: string,
  piece: PlacedPiece | undefined,
  isTarget: boolean,
  isSelected: boolean,
): string {
  const what = piece ? `${piece.color === 'w' ? 'white' : 'black'} ${PIECE_NAMES[piece.type]}` : 'empty';
  const suffix = isSelected ? ', selected' : isTarget ? ', legal move' : '';
  return `${square}, ${what}${suffix}`;
}

function LegendDot({ className, label }: { className: string; label: string }) {
  return (
    <span className="flex items-center gap-1.5">
      <span className={`w-2.5 h-2.5 rounded-full ${className}`} aria-hidden="true" />
      <span className="text-2xs text-fg-muted">{label}</span>
    </span>
  );
}
