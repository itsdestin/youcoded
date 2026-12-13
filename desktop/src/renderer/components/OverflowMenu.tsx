// The phone layout's places (built 2026-12-06, youcoded-dev docs/archive/design/2026-11-04-narrow-screens/).
//
// Why this exists: on a phone the header can't fit the settings cog, Projects, Pages, the gamepad and
// pinned pages beside the chat's name. They used to collapse into a small ||| dropdown; in the phone
// layout they are the phone's tab bar and its pull-up drawer instead (ScreenMenuFooter), and Session
// files and Browser sit on the bar itself. Never hide one of these without another way in: Games was
// once `hidden sm:block` with no other caller, so a challenge could not be answered on a phone
// (narrow-viewport rule). OverflowMenu.test.tsx pins every place.
//
// WHY the file keeps its old name: useOverflowRows is still the one list of places and their badges.

import { browserSupported, toggleBrowserPane, useBrowserButton } from '../state/browser-store';
import { guardDirtyEditor } from './artifact-views/dirty-editor-guard';
import { PageGlyph, PagesIcon } from './pages/page-icons';
import { usePages } from './pages/use-pages';
import { pagesOffered } from './pages/pages-offered';
import { MAX_PINNED_PAGES } from '../../shared/pages-types';
import { PhoneTabBar, type PlaceTile } from './header/phone-screen-menu';
import { goPhone, type PhoneDest } from './header/phone-tabs';
import { useArtifactSelector, useArtifactDispatch } from '../state/ArtifactContext';
import { ChatIcon, GamepadIcon, GlobeIcon } from './Icons';
import { MarketplaceIcon } from './screen-icons';

/** The four tabs of the phone's bar. */
export type PhoneTab = 'sessions' | 'projects' | 'pages' | 'marketplace' | 'settings';
import { useArtifactCount } from '../hooks/useArtifactCount';

interface Props {
  activeSessionId: string | null;
  projectRoot?: string;
  onToggleSettings: () => void;
  settingsBadge?: boolean;
  settingsDangerBadge?: boolean;
  onToggleGamePanel: () => void;
  gamePanelOpen: boolean;
  gameConnected?: boolean;
  challengePending?: boolean;
}


/** The phone's tab bar (phone-tabs.ts; 2026-12-10, Destin: "the main 4 options would be sessions projects pages settings,
 *  then make the whole thing a drawer of sorts that i can swipe upwards to access games and my pinned pages"). The same
 *  tiles as before (D-2: "match our usual card styling"), four across, on every phone screen: the ☰ menu (Sessions),
 *  Projects, Pages, Settings and Games. Session files and Browser are NOT here: they sit on the chat's bar (U-8).
 *  Badges move with their tiles (narrow-viewport rule): Settings' warning on its tab, the challenge on Games, and a
 *  challenge also on the drawer's handle while the drawer is shut. `current` lights the tab this screen is. */
export function ScreenMenuFooter(props: Props & { current?: PhoneTab | null }) {
  const { rows } = useOverflowRows(props, (fn) => fn);
  const { pages } = usePages();
  const pick = (k: string) => rows.find((r) => r.key === k)!;
  const tile = (k: string, dest: PhoneDest): PlaceTile => {
    const r = pick(k);
    // "Games — challenge!" keeps its word on the dot; the tile shows one word.
    return { key: r.key, label: r.label.split(' — ')[0], icon: r.icon, dot: r.dot, onOpen: () => goPhone(dest), current: props.current === k };
  };
  const tabs: PlaceTile[] = [
    { key: 'sessions', label: 'Sessions', icon: <ChatIcon />, onOpen: () => goPhone('sessions'), current: props.current === 'sessions' },
    tile('projects', 'projects'),
    // WHY Marketplace takes Pages' place where Pages are not offered (pages-offered.ts: the iPhone's first App Store
    // version). Destin, 2026-12-13: "we should add a separate marketplace button for now if we're removing the page
    // button so its still 4". The bar stays four tabs of the same size.
    pagesOffered()
      ? tile('pages', 'pages')
      : { key: 'marketplace', label: 'Marketplace', icon: <MarketplaceIcon />, onOpen: () => goPhone('marketplace'), current: props.current === 'marketplace' },
    tile('settings', 'settings'),
  ];
  const games = tile('games', 'games');
  const more: PlaceTile[] = [
    { ...games, current: props.gamePanelOpen },
    // Pinned pages open focused, as their wide-header buttons do (PinnedPageButtons).
    ...(pagesOffered() ? pages : []).filter((p) => p.pinned).slice(0, MAX_PINNED_PAGES).map((p) => ({
      key: `page:${p.id}`, label: p.name, icon: <PageGlyph icon={p.icon} customIcon={p.customIcon} />,
      onOpen: () => goPhone({ page: p.id }),
    })),
  ];
  return <PhoneTabBar tabs={tabs} more={more} moreDot={props.challengePending ? games.dot : null} />;
}

/** The ☰ inside the phone bar's name button (D-1, Destin: "remove the separate
 *  status dot from the 3-line menu, the backup/other error status dot should go on the specific
 *  settings … button"). No badge here: Settings' dot sits on its tile in the menu, the games
 *  challenge on the Games tile, the Browser's on its own top-right button. */
export interface MenuGlyph { w: number; h: number; stroke: number; tone: 'muted' | 'name' }
export function ScreenMenuGlyph({ glyph }: { glyph: MenuGlyph }) {
  // WHY its own drawing of the ☰ (Destin, 2026-12-09, on the phone bar: "i want the text to better look like
  // its part of/similar to the 3-line menu ... slightly reduce gap between 3-line and text, then make text and
  // 3-liine look more aligned/balanced"): the bars are drawn at an exact height and stroke in screen pixels, so
  // they can match the name's letters.
  // WHY a drawing, not its own button (Destin, 2026-12-09: the ☰ and name "still doesn't feel polished or like a proper
  // button"): the ☰, the name and the dots are ONE button (HeaderBar), so one press lights the whole thing; a second
  // button inside it pressed on its own and was a button inside a button.
  const { w, h, stroke } = glyph;
  const y = [stroke / 2, h / 2, h - stroke / 2];
  return (
    <svg width={w} height={h} viewBox={`0 0 ${w} ${h}`} fill="none" stroke="currentColor" strokeWidth={stroke} strokeLinecap="round" aria-hidden
      className={glyph.tone === 'name' ? 'text-fg-2' : 'text-fg-muted'}>
      {y.map((yy) => <path key={yy} d={`M${stroke / 2} ${yy}H${w - stroke / 2}`} />)}
    </svg>
  );
}

function useOverflowRows({
  activeSessionId, projectRoot,
  onToggleSettings, settingsBadge, settingsDangerBadge,
  onToggleGamePanel, gamePanelOpen, gameConnected, challengePending,
}: Props, choose: (fn: () => void) => () => void) {
  const dispatch = useArtifactDispatch();
  // Session files joined this menu on narrow (Destin, 2026-07-20; renamed from
  // "Session artifacts" 2026-07-23) — the header's right cluster is now the
  // chat/terminal toggle's home.
  // Narrow selector: only the active session's drawer flag redraws this menu.
  const drawerOpen = useArtifactSelector((s) => (activeSessionId ? (s.drawerOpenBySession[activeSessionId] ?? false) : false));
  const artifactCount = useArtifactCount(activeSessionId, projectRoot);

  // Any badge on a collapsed item has to surface on the ||| button itself,
  // otherwise collapsing the header silently swallows the notification that
  // something needs attention. Danger (red) outranks challenge (orange)
  // outranks info (blue) — same precedence the cog uses on its own.
  // The Browser (2026-10-13): its row is here on narrow (the header button is
  // wide-only), so its "needs a look" dot surfaces on ||| too.
  const browser = useBrowserButton(activeSessionId);
  const showBrowser = browserSupported();
  const badgeColor = settingsDangerBadge ? 'bg-red-500'
    : challengePending ? 'bg-amber-700'
    : settingsBadge || (showBrowser && browser.dot && !browser.open) ? 'bg-blue-500'
    : null;


  const rows = [
    {
      key: 'settings',
      label: 'Settings',
      onClick: choose(onToggleSettings),
      active: false,
      dot: settingsDangerBadge ? 'bg-red-500' : settingsBadge ? 'bg-blue-500' : null,
      icon: (
        <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 002.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 001.066 2.573c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 00-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 00-2.573 1.066c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 00-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 00-1.066-2.573c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 001.066-2.573c-.94-1.543.826-3.31 2.37-2.37.996.608 2.296.07 2.572-1.065z" />
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M15 12a3 3 0 11-6 0 3 3 0 016 0z" />
        </svg>
      ),
    },
    {
      key: 'projects',
      label: 'Projects',
      onClick: choose(() => dispatch({ type: 'PROJECT_VIEW_OPENED' })),
      active: false,
      dot: null,
      icon: (
        <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
            d="M3 7a2 2 0 012-2h4l2 2h8a2 2 0 012 2v9a2 2 0 01-2 2H5a2 2 0 01-2-2V7z" />
        </svg>
      ),
    },
    // Pages — the wide header's permanent button between Settings and
    // Projects; narrow reaches it here (narrow-viewport rule: never hide a
    // control without another entry point). Absent where Pages are not offered
    // (pages-offered.ts), like the header button, so nothing is left with no way in.
    ...(pagesOffered() ? [{
      key: 'pages',
      label: 'Pages',
      onClick: choose(() => dispatch({ type: 'PAGE_VIEW_OPENED' })),
      active: false,
      dot: null,
      icon: <PagesIcon />,
    }] : []),
    {
      key: 'artifacts',
      label: artifactCount > 0 ? `Session files (${artifactCount})` : 'Session files',
      onClick: choose(() => {
        if (!activeSessionId) return;
        // Same D3 guard as the HeaderBar toggle — closing can discard a draft.
        guardDirtyEditor(() =>
          dispatch({ type: drawerOpen ? 'DRAWER_CLOSED' : 'DRAWER_OPENED', sessionId: activeSessionId }));
      }),
      active: drawerOpen,
      dot: null,
      icon: (
        <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2}
            d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
        </svg>
      ),
    },
    ...(showBrowser ? [{
      key: 'browser',
      label: 'Browser',
      onClick: choose(() => { if (activeSessionId) toggleBrowserPane(activeSessionId); }),
      active: browser.open,
      dot: browser.dot && !browser.open ? 'bg-blue-500' : null,
      icon: <GlobeIcon className="w-4 h-4" />,
    }] : []),
    {
      key: 'games',
      // §4.1: names the pane, not one of its four games. Matches HeaderBar's
      // button title so the phone and desktop entry points read the same.
      label: challengePending ? 'Games — challenge!' : 'Games',
      onClick: choose(onToggleGamePanel),
      active: gamePanelOpen,
      dot: challengePending ? 'bg-orange-400' : gameConnected ? 'bg-green-400' : null,
      icon: <GamepadIcon className="w-4 h-4" />,
    },
  ];

  return { rows, badgeColor };
}
