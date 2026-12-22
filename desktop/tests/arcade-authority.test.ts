// desktop/tests/arcade-authority.test.ts
import { describe, it, expect } from 'vitest';
import { readdirSync } from 'fs';
import { basename, join } from 'path';
import { readSource, readStripped, RENDERER } from './helpers/guard-scope';
import { GAMES, gameById } from '../src/renderer/components/game/game-registry';

// Games-arcade source guards that ast-grep cannot carry (the single-file ones are rules under
// scripts/ast-grep/rules/; each case below says why). They read the tree at runtime, so `vitest related`
// cannot reach them: the `*-authority` name makes verify.sh always run them.

const GAME_DIR = join(RENDERER, 'components', 'game');

function gameFiles(): string[] {
  const files = readdirSync(GAME_DIR)
    .filter((f) => f.endsWith('.tsx') || f.endsWith('.ts'))
    .filter((f) => !f.endsWith('.test.tsx') && !f.endsWith('.test.ts'))
    .map((f) => join(GAME_DIR, f));
  // A guard that silently scans nothing is worse than no guard — it reads green
  // while proving nothing (see guard-scope.ts's own history).
  expect(files.length).toBeGreaterThanOrEqual(8);
  return files;
}

describe('the game slot', () => {
  it('every registered game satisfies the definition', () => {
    expect(GAMES.length).toBe(4);
    for (const g of GAMES) {
      expect(g.id, 'id').toMatch(/^[a-z0-9-]+$/);
      expect(g.name.length, `${g.id} name`).toBeGreaterThan(0);
      expect(g.blurb.length, `${g.id} blurb`).toBeGreaterThan(0);
      expect(typeof g.Tile, `${g.id} Tile`).toBe('function');
      expect(g.defaultPaneWidth, `${g.id} width`).toBeGreaterThanOrEqual(320);

      // The kind decides which half of the definition is required. Getting this
      // wrong is how a solo game ends up asking for a PartyKit party.
      if (g.kind === 'solo') {
        expect(g.scoring, `${g.id} needs scoring`).toBeTruthy();
        expect(g.party, `${g.id} must not name a party`).toBeUndefined();
      } else {
        expect(g.party, `${g.id} needs a party`).toBeTruthy();
        expect(g.scoring, `${g.id} must not carry scoring`).toBeUndefined();
      }
    }
  });

  it('ids are unique and resolvable', () => {
    expect(new Set(GAMES.map((g) => g.id)).size).toBe(GAMES.length);
    for (const g of GAMES) expect(gameById(g.id)).toBe(g);
    expect(gameById('nope')).toBeUndefined();
  });

  it("keeps Connect 4's wire id and party name distinct", () => {
    // The shipped wire value is 'connect-four' (usePartyGame.ts) while the
    // PartyKit party is spelled 'connectfour' (the Worker's CONNECTFOUR room). Collapsing these
    // into one field silently breaks every existing client.
    const c4 = gameById('connect-four')!;
    expect(c4.party).toBe('connectfour');
    expect(c4.party).not.toBe(c4.id);
  });

  it('leads with the games playable when nobody is online', () => {
    // §4.1: the picker must not open on two tiles that both say "no friends
    // online". Solo games therefore come first in registration order.
    expect(GAMES[0]!.kind).toBe('solo');
    expect(GAMES[1]!.kind).toBe('solo');
  });
});

// The state split (`state.play` is the open game's own, opaque to the shell) is pinned by ast-grep rules
// arcade-state-play-only-in-own-board, arcade-shared-state-* and arcade-challenge-game-*.

// When the assistant finishes, nothing happens beyond the ready chime and header status light: no pause,
// overlay, focus change or badge. Pinned by ast-grep arcade-no-forbidden-attention-apis(-ts).

describe('a focused game owns its keys', () => {
  // ChatView scrolls on Up/Down from a window capture listener, so it must yield to a game board
  // (`[data-game-keys]`; ast-grep chatview-yields-keys-to-game-board). The game cannot win that race.
  it('a game that claims the arrow keys marks itself', () => {
    // The marker must be on something or ChatView's yield is dead code. A count across files, which a rule
    // cannot say.
    const claimers = gameFiles().filter((f) => readStripped(f).includes('data-game-keys'));
    expect(claimers.length).toBeGreaterThanOrEqual(1);
  });
});

describe('theming', () => {
  // The four allowed Tailwind status colours are read from globals.css, so the list cannot drift.
  function sanctionedStatusColours(): Set<string> {
    const css = readSource(join(RENDERER, 'styles', 'globals.css'));
    const names = new Set<string>();
    for (const m of css.matchAll(/--color-([a-z]+-\d{2,3}):/g)) names.add(m[1]!);
    // If this ever reads empty the guard below would pass on anything.
    expect(names.size).toBeGreaterThanOrEqual(4);
    return names;
  }

  const PALETTE = /\b(?:bg|text|border|ring|from|to|via|fill|stroke)-((?:red|yellow|blue|green|orange|amber|purple|pink|indigo|teal|cyan|lime|violet|fuchsia|rose|sky|emerald)-\d{2,3})\b/g;

  it('no game file names an unsanctioned Tailwind palette colour', () => {
    // Theme tokens paint everything in the game UI. A text read because the allowlist comes from globals.css.
    const allowed = sanctionedStatusColours();
    const offenders: string[] = [];
    for (const f of gameFiles()) {
      for (const m of readStripped(f).matchAll(PALETTE)) {
        if (!allowed.has(m[1]!)) offenders.push(`${basename(f)}: ${m[0]}`);
      }
    }
    expect(offenders).toEqual([]);
  });
});

describe('the score boundary', () => {
  // Scores cross every boundary as raw numbers; a game's words live in game-registry.ts, or adding a game
  // would touch main, every IPC surface and the Worker.
  const MAIN = join(RENDERER, '..', 'main');
  const GAME_WORDS = [...GAMES.map((g) => g.id), 'pipes', 'toLocaleString'];

  it('no main-process file speaks a game\'s vocabulary', () => {
    // WHY still a text read: GAME_WORDS is built at run time from the registry's
    // ids — a rule would have to copy the list and drift when a game is added.
    const files = readdirSync(MAIN)
      .filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))
      .map((f) => join(MAIN, f));
    expect(files.length).toBeGreaterThanOrEqual(20);
    const offenders: string[] = [];
    for (const f of files) {
      const src = readStripped(f);
      for (const w of GAME_WORDS) {
        if (src.includes(w)) offenders.push(`${basename(f)}: ${w}`);
      }
    }
    expect(offenders).toEqual([]);
  });

  // "No ranking or formatting in the arcade handler" is ast-grep arcade-handlers-no-ranking-or-formatting.
});

// ── Stopping play is keyed on the OPEN GAME and nothing else ──
// Sharing that effect with the default pane width put a theme callback in its deps, so resizing the pane
// ended the run. It is about how the effect is written, so it is pinned structurally
// (tests/game-pane-width.test.tsx pins the callback's stable identity).
describe('a resize cannot end a run', () => {
  const shell = () => readStripped(join(GAME_DIR, 'ArcadeShell.tsx'));

  it('setPlaying(false) lives in an effect that depends on openGame alone', () => {
    // The dependency list is ast-grep arcade-stop-play-keyed-on-open-game; "exactly one effect stops play" is a
    // count a rule cannot assert.
    const src = shell();
    // Every `useEffect(..., [deps])` whose body stops play, with its dep list.
    const effects = [...src.matchAll(/useEffect\(\s*\(\)\s*=>\s*\{([\s\S]*?)\}\s*,\s*\[([^\]]*)\]\s*\)/g)];
    expect(effects.length, 'no effects found — the regex has drifted').toBeGreaterThan(1);

    const stoppers = effects.filter(([, body]) => /setPlaying\(\s*false\s*\)/.test(body));
    expect(stoppers.length, 'exactly one effect may stop play').toBe(1);
  });
});
