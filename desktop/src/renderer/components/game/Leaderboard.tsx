// Solo leaderboard. Alone on it reads as an invitation (your real ranked row), and an
// unreachable Worker shows the last board labelled stale, never an error screen.

import type { GameDefinition } from './game-registry';
import { Button, ErrorState, SectionLabel } from '../ui';

export interface LeaderboardRow {
  accountId: string;
  name: string;
  handle: string | null;
  score: string;
  isYou: boolean;
}

interface Props {
  game: GameDefinition;
  rows: LeaderboardRow[];
  /** Non-committal wording. */
  staleNote?: string;
  /** Your best when the board has no row for you; null = never finished a run. */
  unpublishedBest?: string | null;
  onSignIn?: () => void;
  /** The signed-in player's read failed; replaces the empty-board copy. */
  loadError?: { detail: string; onRetry: () => void };
}

export default function Leaderboard({ game, rows, staleNote, unpublishedBest, onSignIn, loadError }: Props) {
  const label = game.scoring?.label ?? 'Score';
  const alone = rows.length === 1 && rows[0]!.isYou;

  // No ranked board (signed out, offline): still say something true.
  if (rows.length === 0) {
    return (
      <div className="flex flex-col gap-2 px-3 py-3">
        <Eyebrow>{label}</Eyebrow>
        <div className="rounded-lg bg-well border border-edge-dim px-3 py-2.5 flex items-baseline justify-between gap-2">
          <span className="text-sm text-fg">Your best</span>
          <span className="text-sm font-medium text-fg tabular-nums">
            {/* A dash, not zero: you have not played. */}
            {unpublishedBest ?? (loadError ? 'Not loaded' : '—')}
          </span>
        </div>
        {loadError ? (
          <>
            <ErrorState variant="inline" message="Couldn't load your online best and the friends board." details={loadError.detail} onRetry={loadError.onRetry} />
            {unpublishedBest && <p className="text-2xs text-fg-muted leading-relaxed">Saved on this device.</p>}
          </>
        ) : (
        <p className="text-2xs text-fg-muted leading-relaxed">
          {unpublishedBest
            ? 'Saved on this device. Sign in to rank it against your friends.'
            : 'Play a round and your best shows up here.'}
        </p>
        )}
        {onSignIn && unpublishedBest && (
          <Button variant="secondary" size="sm" className="self-start" onClick={onSignIn}>
            Sign in
          </Button>
        )}
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2 px-3 py-3">
      <div className="flex items-center justify-between gap-2">
        <Eyebrow>{label}</Eyebrow>
        {/* Stale is a note, not an error. */}
        {staleNote && <span className="text-3xs text-fg-muted">{staleNote}</span>}
      </div>

      <ol className="flex flex-col gap-1">
        {rows.map((row, i) => (
          <li
            key={row.accountId}
            className={`flex items-baseline gap-2 rounded-md px-3 py-2 ${
              // `well`: the games pane is already bg-inset.
              row.isYou ? 'bg-accent text-on-accent' : 'bg-well border border-edge-dim text-fg'
            }`}
          >
            <span className={`text-2xs tabular-nums w-4 shrink-0 ${row.isYou ? 'text-on-accent/70' : 'text-fg-muted'}`}>
              {i + 1}
            </span>
            <span className="text-sm truncate flex-1 min-w-0">
              {row.isYou ? 'You' : row.name}
              {!row.isYou && row.handle && <span className="text-fg-muted ml-1">@{row.handle}</span>}
            </span>
            <span className="text-sm font-medium tabular-nums shrink-0">{row.score}</span>
          </li>
        ))}
      </ol>

      {alone && (
        <p className="text-2xs text-fg-muted leading-relaxed">
          Just you so far. Add a friend and their best shows up here next to yours.
        </p>
      )}
    </div>
  );
}

function Eyebrow({ children }: { children: React.ReactNode }) {
  return <SectionLabel>{children}</SectionLabel>;
}
