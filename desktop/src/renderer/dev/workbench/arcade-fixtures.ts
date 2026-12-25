// Fixture data for the arcade score channels, in the WIRE shapes (raw, snake_case, ApiResult envelope)
// so the real mapping code (`components/game/arcade-api.ts`) runs. Who is online comes separately,
// through the mocked `social.onPresenceEvent`. The scenarios cover states you rarely see by accident.

import { JAKE_ID, JAKE_USERNAME } from './fake-party';

export interface GameScoreRowFixture {
  best: number;
  best_at: number;
  runs: number;
}

/** One ranked row, in the Worker's vocabulary. */
export interface BoardEntryFixture {
  id: string;
  display_name: string;
  handle: string | null;
  avatar_url: string | null;
  best_score: number;
  best_at: number;
  rank: number;
  is_you: boolean;
}

type Ok<T> = { ok: true; value: T };

// Fixed, not Date.now(): screenshot diffs must not move with the clock.
const T = 1_756_600_000;

/** The second friend. */
export const MIRA_ID = 'mira';

const DEFAULT_BESTS: Record<string, GameScoreRowFixture> = {
  'flappy': { best: 31, best_at: T, runs: 47 },
  'twenty-forty-eight': { best: 12_480, best_at: T, runs: 12 },
};

/** `empty`: nothing played. The picker must still read as inviting. */
const NO_BESTS: Record<string, GameScoreRowFixture> = {};

const you = (score: number, rank: number): BoardEntryFixture => ({
  id: 'you', display_name: 'You', handle: 'destin', avatar_url: null,
  best_score: score, best_at: T, rank, is_you: true,
});

const POPULATED: Record<string, BoardEntryFixture[]> = {
  'flappy': [
    { id: MIRA_ID, display_name: 'Mira', handle: 'mira', avatar_url: null, best_score: 58, best_at: T, rank: 1, is_you: false },
    you(31, 2),
    { id: JAKE_ID, display_name: JAKE_USERNAME, handle: 'jake', avatar_url: null, best_score: 19, best_at: T, rank: 3, is_you: false },
  ],
  'twenty-forty-eight': [
    you(12_480, 1),
    { id: JAKE_ID, display_name: JAKE_USERNAME, handle: 'jake', avatar_url: null, best_score: 9_216, best_at: T, rank: 2, is_you: false },
  ],
};

/** You alone: a real ranked row (#1 of 1), which must read as an invitation, not a failure. */
const ALONE: Record<string, BoardEntryFixture[]> = {
  'flappy': [you(31, 1)],
  'twenty-forty-eight': [you(12_480, 1)],
};

/** One head-to-head record, MY wins first. */
export interface HeadToHeadFixture {
  opponent_id: string;
  game: string;
  wins: number;
  losses: number;
  draws: number;
  last_played_at: number;
}

/** Deliberately uneven records, so a column rendering wrong shows. `empty` has none. */
const RECORDS: HeadToHeadFixture[] = [
  { opponent_id: JAKE_ID, game: 'chess', wins: 4, losses: 2, draws: 1, last_played_at: T },
  { opponent_id: JAKE_ID, game: 'connect-four', wins: 1, losses: 0, draws: 0, last_played_at: T - 86_400 },
  // `?friends=many`: Mira leads you and Sam is level. Listed after Jake's, which the match-report echo
  // (first record per game) bumps. Ada is never played.
  { opponent_id: MIRA_ID, game: 'chess', wins: 1, losses: 3, draws: 0, last_played_at: T - 2 * 86_400 },
  { opponent_id: 'sam', game: 'chess', wins: 2, losses: 2, draws: 0, last_played_at: T - 5 * 86_400 },
  { opponent_id: MIRA_ID, game: 'connect-four', wins: 0, losses: 2, draws: 0, last_played_at: T - 3 * 86_400 },
];

export type ArcadeScenario = 'default' | 'empty' | 'alone' | 'degraded';

/** The mock shim pushes a real `error` presence event here, so the picker's message comes from the same
 * reducer path as a real outage. */
export function arcadeVersusIsDown(scenario: ArcadeScenario): boolean {
  return scenario === 'degraded';
}

export function arcadeStatusFor(
  scenario: ArcadeScenario,
): Ok<Record<string, GameScoreRowFixture>> {
  // Solo bests are untouched: an outage in versus must not take the solo games with it.
  return { ok: true, value: scenario === 'empty' ? NO_BESTS : DEFAULT_BESTS };
}

export function arcadeBoardFor(
  scenario: ArcadeScenario,
  gameId: string,
): Ok<{ board: { game: string; you: BoardEntryFixture | null; entries: BoardEntryFixture[] }; cachedAt: number | null }> {
  const entries =
    scenario === 'empty' ? []
    : scenario === 'alone' ? (ALONE[gameId] ?? [])
    : (POPULATED[gameId] ?? []);
  // Degraded labels the board, never empties it. Four minutes old so the note is plural.
  const cachedAt = scenario === 'degraded' ? Date.now() - 4 * 60_000 : null;
  return {
    ok: true,
    value: {
      board: { game: gameId, you: entries.find((e) => e.is_you) ?? null, entries },
      cachedAt,
    },
  };
}

export function arcadeRecordsFor(
  scenario: ArcadeScenario,
  game?: string,
): Ok<HeadToHeadFixture[]> {
  if (scenario === 'empty') return { ok: true, value: [] };
  return { ok: true, value: game ? RECORDS.filter((r) => r.game === game) : RECORDS };
}
