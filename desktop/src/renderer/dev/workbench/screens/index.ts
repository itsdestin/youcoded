// The screen list `shoot` photographs (scripts/shoot/), one entry per screen or state, named by the path a
// person takes. One file per app area.
// 
// The photo-only build opens every listed prefix of a name in order. Components register names with
// `useScreenOpen` and prove they show with `<ScreenMark>` (shoot-mode.tsx); nothing clicks.
// Guards: tests/shoot-screens.test.ts and `shoot --check`.

import type { ScreenEntry } from './types';
import { SETTINGS } from './settings';
import { CHAT } from './chat';
import { MARKETPLACE } from './marketplace';
import { PROJECTS } from './projects';
import { PAGES } from './pages';
import { APP } from './app';
import { TOUR } from './tour';
import { FLOATING } from './floating';
import { OVERLAYS } from './overlays';
import { BUDDY } from './buddy';
import { COVERAGE_A } from './coverage-a';
import { COVERAGE_B } from './coverage-b';
import { COVERAGE_C } from './coverage-c';
import { WHATS_NEW } from './whats-new';
import { MESH } from './mesh';
import { MESH_CHATS } from './mesh-chats';

export type { ScreenEntry } from './types';

const LISTED: readonly ScreenEntry[] = [
  // WHY first (coverage batch C): the browser-pane confirms navigate poorly when they run beside batch B's Flappy run (a busy game
  // loop in a sibling tab stalled their page load past 15 s, a different one each `--check`); at the front they never overlap it.
  ...COVERAGE_C,
  ...SETTINGS,
  ...CHAT,
  ...MARKETPLACE,
  ...PROJECTS,
  ...PAGES,
  ...APP,
  ...TOUR,
  ...FLOATING,
  ...OVERLAYS,
  ...BUDDY,
  ...COVERAGE_A,
  ...COVERAGE_B,
  ...MESH,
  ...MESH_CHATS,
];

// WHY joined here (whats-new.ts says why): one place for the sentences, read beside the `newIn` marks
export const SCREENS: readonly ScreenEntry[] = LISTED.map((s) => (s.newIn && WHATS_NEW[s.name] ? { ...s, whatsNew: WHATS_NEW[s.name] } : s));
