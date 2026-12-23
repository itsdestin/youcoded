// 2048's rules, pure: no React, DOM, timers or randomness of its own (tiles come from the
// caller's `Rng`, so tests are repeatable). No clock: a run has no time limit.

/** Row 0 is the top, column 0 the left. */
export const SIZE = 4;

export type Direction = 'left' | 'right' | 'up' | 'down';

/** [0, 1). */
export type Rng = () => number;

export interface Tile {
  /** Stable per tile; the renderer keys on it so a slide animates. */
  id: number;
  value: number;
  row: number;
  col: number;
  /** Produced by a merge in the last move. */
  merged?: boolean;
  /** Spawned in the last move. */
  spawned?: boolean;
}

export interface Game {
  /** Never two on one square. */
  tiles: Tile[];
  /** Tiles swallowed by the last move, at their destination, only for animation. */
  ghosts: Tile[];
  score: number;
  /** Only moves that changed the board. */
  moves: number;
  over: boolean;
  /** Reaching 2048 does not stop the run. */
  won: boolean;
  /** In state so the whole game is one plain value. */
  nextId: number;
}

/** mulberry32, for tests and replay only. */
export function seededRng(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const at = (row: number, col: number) => row * SIZE + col;

/** Each line ordered from the edge tiles slide TOWARD, so slide/merge is written once. */
function lines(dir: Direction): { row: number; col: number }[][] {
  const out: { row: number; col: number }[][] = [];
  for (let a = 0; a < SIZE; a++) {
    const line: { row: number; col: number }[] = [];
    for (let b = 0; b < SIZE; b++) {
      if (dir === 'left') line.push({ row: a, col: b });
      else if (dir === 'right') line.push({ row: a, col: SIZE - 1 - b });
      else if (dir === 'up') line.push({ row: b, col: a });
      else line.push({ row: SIZE - 1 - b, col: a });
    }
    out.push(line);
  }
  return out;
}

/** 2 nine times in ten, else 4. Draws square first, then value (tests script this order). */
function spawn(tiles: Tile[], nextId: number, rng: Rng): { tiles: Tile[]; nextId: number } {
  const taken = new Set(tiles.map((t) => at(t.row, t.col)));
  const empty: { row: number; col: number }[] = [];
  for (let row = 0; row < SIZE; row++) {
    for (let col = 0; col < SIZE; col++) if (!taken.has(at(row, col))) empty.push({ row, col });
  }
  if (empty.length === 0) return { tiles, nextId };
  // Clamped: a stub rng returning 1 would index past the end.
  const pick = empty[Math.min(empty.length - 1, Math.floor(rng() * empty.length))]!;
  const value = rng() < 0.1 ? 4 : 2;
  return {
    tiles: [...tiles, { id: nextId, value, row: pick.row, col: pick.col, spawned: true }],
    nextId: nextId + 1,
  };
}

/** A full board can still merge. */
export function hasMove(tiles: Tile[]): boolean {
  if (tiles.length < SIZE * SIZE) return true;
  const grid = new Map<number, number>();
  for (const t of tiles) grid.set(at(t.row, t.col), t.value);
  for (let row = 0; row < SIZE; row++) {
    for (let col = 0; col < SIZE; col++) {
      const v = grid.get(at(row, col));
      if (v === undefined) return true;
      if (col + 1 < SIZE && grid.get(at(row, col + 1)) === v) return true;
      if (row + 1 < SIZE && grid.get(at(row + 1, col)) === v) return true;
    }
  }
  return false;
}

export function createGame(rng: Rng): Game {
  let tiles: Tile[] = [];
  let nextId = 1;
  for (let i = 0; i < 2; i++) {
    const s = spawn(tiles, nextId, rng);
    tiles = s.tiles;
    nextId = s.nextId;
  }
  return { tiles, ghosts: [], score: 0, moves: 0, over: false, won: false, nextId };
}

/** When nothing moves, the SAME game is returned: no spawn, no move counted. */
export function move(game: Game, dir: Direction, rng: Rng): { game: Game; moved: boolean } {
  const occupied = new Map<number, Tile>();
  for (const t of game.tiles) occupied.set(at(t.row, t.col), t);

  const next: Tile[] = [];
  const ghosts: Tile[] = [];
  let score = game.score;
  let changed = false;

  for (const line of lines(dir)) {
    const present: Tile[] = [];
    for (const sq of line) {
      const t = occupied.get(at(sq.row, sq.col));
      if (t) present.push(t);
    }

    let slot = 0;
    for (let i = 0; i < present.length; i++) {
      const a = present[i]!;
      const b = present[i + 1];
      const dest = line[slot]!;

      if (b && b.value === a.value) {
        // `i++` skips the consumed tile, so [2,2,2,2] gives [4,4], not [8].
        const value = a.value * 2;
        score += value;
        next.push({ id: a.id, value, row: dest.row, col: dest.col, merged: true });
        // The swallowed tile keeps its id and travels, so it can slide before vanishing.
        ghosts.push({ id: b.id, value: b.value, row: dest.row, col: dest.col });
        i++;
        changed = true;
      } else {
        if (a.row !== dest.row || a.col !== dest.col) changed = true;
        next.push({ id: a.id, value: a.value, row: dest.row, col: dest.col });
      }
      slot++;
    }
  }

  if (!changed) return { game, moved: false };

  const spawned = spawn(next, game.nextId, rng);
  return {
    game: {
      tiles: spawned.tiles,
      ghosts,
      score,
      moves: game.moves + 1,
      over: !hasMove(spawned.tiles),
      won: game.won || spawned.tiles.some((t) => t.value >= 2048),
      nextId: spawned.nextId,
    },
    moved: true,
  };
}
