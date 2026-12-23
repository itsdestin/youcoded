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
import { MESH } from './mesh';
import { MESH_CHATS } from './mesh-chats';

export type { ScreenEntry } from './types';

export const SCREENS: readonly ScreenEntry[] = [
  ...SETTINGS,
  ...CHAT,
  ...MARKETPLACE,
  ...PROJECTS,
  ...PAGES,
  ...APP,
  ...TOUR,
  ...MESH,
  ...MESH_CHATS,
];
