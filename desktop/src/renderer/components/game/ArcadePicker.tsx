// The games grid. EVERY tile shows the fact that decides whether you click: solo, your best;
// versus, who can play now. Solo is never gated; an unplayable versus tile is disabled and
// says why.

import { GAMES, type GameDefinition } from './game-registry';
import { CARD_LEVEL_1, SectionLabel } from '../ui';

/** Flat on purpose. */
export interface ArcadeStatus {
  /** Already formatted; undefined = never played. */
  bestScore?: string;
  friendsOnline?: string[];
  /** The game cannot be started, with the reason; never an error dot. */
  unavailable?: string;
  /** Not a failure; the tile stays clickable. */
  note?: string;
}

interface Props {
  statuses: Record<string, ArcadeStatus>;
  onPick: (game: GameDefinition) => void;
  /** Signed out still shows the picker. */
  signedIn: boolean;
}

function decidingFact(
  game: GameDefinition,
  status: ArcadeStatus,
  signedIn: boolean,
): { text: string; tone: 'ready' | 'quiet' } {
  if (game.kind === 'solo') {
    return status.bestScore
      ? { text: `Your best: ${status.bestScore}`, tone: 'ready' }
      : { text: 'Not played yet', tone: 'quiet' };
  }
  if (!signedIn) return { text: 'Sign in to play', tone: 'quiet' };
  if (status.unavailable) return { text: status.unavailable, tone: 'quiet' };
  if (status.note) return { text: status.note, tone: 'quiet' };
  const online = status.friendsOnline ?? [];
  if (online.length === 0) return { text: 'No friends online', tone: 'quiet' };
  if (online.length === 1) return { text: `${online[0]} is online`, tone: 'ready' };
  if (online.length === 2) return { text: `${online[0]} and ${online[1]} are online`, tone: 'ready' };
  return { text: `${online[0]} and ${online.length - 1} others are online`, tone: 'ready' };
}

function GameCard({
  game, status, signedIn, onPick,
}: { game: GameDefinition; status: ArcadeStatus; signedIn: boolean; onPick: () => void }) {
  const fact = decidingFact(game, status, signedIn);
  // Signed-out versus tiles are disabled; the friends panel above holds the Sign in button.
  const disabled = game.kind === 'versus' && (!signedIn || !!status.unavailable);

  return (
    <button
      type="button"
      onClick={onPick}
      disabled={disabled}
      // CARD_LEVEL_1 so tiles read on the bg-inset pane in every theme.
      className={`group ${CARD_LEVEL_1} flex flex-col gap-2 p-3 text-left transition-colors hover:bg-inset disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:bg-inset/50 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent`}
    >
      <game.Tile />
      <div className="flex flex-col gap-0.5 min-w-0">
        <span className="text-sm font-medium text-fg truncate">{game.name}</span>
        {/* Information, so never below text-2xs; the difference is value, not colour. */}
        <span className={`text-2xs truncate ${fact.tone === 'ready' ? 'text-fg-2' : 'text-fg-muted'}`}>
          {fact.text}
        </span>
      </div>
    </button>
  );
}

export default function ArcadePicker({ statuses, onPick, signedIn }: Props) {
  return (
    <section>
      <SectionLabel className="mb-2">Games</SectionLabel>
      <div className="grid grid-cols-2 gap-2">
        {GAMES.map((game) => (
          <GameCard
            key={game.id}
            game={game}
            status={statuses[game.id] ?? {}}
            signedIn={signedIn}
            onPick={() => onPick(game)}
          />
        ))}
      </div>
    </section>
  );
}
