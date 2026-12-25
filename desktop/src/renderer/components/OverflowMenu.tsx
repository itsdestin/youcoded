// The phone layout's places: a tab bar and pull-up drawer (ScreenMenuFooter).
// Never hide one of these without another way in (OverflowMenu.test.tsx pins
// every place). useOverflowRows is the one list of places and their badges.

import { browserSupported, toggleBrowserPane, useBrowserButton } from '../state/browser-store';
import { guardDirtyEditor } from './artifact-views/dirty-editor-guard';
import { PageGlyph, PagesIcon } from './pages/page-icons';
import { usePages } from './pages/use-pages';
import { pagesOffered } from './pages/pages-offered';
import { useAutomationsWaiting } from './automations/use-automations';
import { INBOX_PAGE_ID, MAX_PINNED_PAGES } from '../../shared/pages-types';
import { useInboxDot } from './inbox/use-inbox';
import { PhoneTabBar, type PlaceTile } from './header/phone-screen-menu';
import { goPhone, type PhoneDest } from './header/phone-tabs';
import { useArtifactSelector, useArtifactDispatch } from '../state/ArtifactContext';
import { ChatIcon, GamepadIcon, GlobeIcon } from './Icons';
import { MarketplaceIcon } from './screen-icons';
import { useUpdates } from '../state/updates-store';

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


/** The phone's tab bar: ☰ (Sessions), Projects, Pages, Settings, Games. Badges
 *  move with their tiles; a challenge also marks the shut drawer's handle.
 *  `current` lights this screen's tab. */
export function ScreenMenuFooter(props: Props & { current?: PhoneTab | null }) {
  const { rows } = useOverflowRows(props, (fn) => fn);
  const { pages } = usePages();
  const waitingFor = useAutomationsWaiting();
  const inboxWaits = useInboxDot();
  const updates = useUpdates();
  const pick = (k: string) => rows.find((r) => r.key === k)!;
  const tile = (k: string, dest: PhoneDest): PlaceTile => {
    const r = pick(k);
    // The tile shows one word; the challenge stays on the dot.
    return { key: r.key, label: r.label.split(' — ')[0], icon: r.icon, dot: r.dot, onOpen: () => goPhone(dest), current: props.current === k };
  };
  const tabs: PlaceTile[] = [
    { key: 'sessions', label: 'Sessions', icon: <ChatIcon />, onOpen: () => goPhone('sessions'), current: props.current === 'sessions' },
    tile('projects', 'projects'),
    // Where Pages are not offered, Marketplace takes its tab so there are still four.
    pagesOffered()
      ? tile('pages', 'pages')
      : { key: 'marketplace', label: 'Marketplace', icon: <MarketplaceIcon />, count: updates.length, onOpen: () => goPhone('marketplace'), current: props.current === 'marketplace' },
    tile('settings', 'settings'),
  ];
  const games = tile('games', 'games');
  const more: PlaceTile[] = [
    { ...games, current: props.gamePanelOpen },
    // Pinned pages open focused, as their header buttons do.
    ...(pagesOffered() ? pages : []).filter((p) => p.pinned).slice(0, MAX_PINNED_PAGES).map((p) => ({
      key: `page:${p.id}`, label: p.name, icon: <PageGlyph icon={p.icon} customIcon={p.customIcon} />,
      onOpen: () => goPhone({ page: p.id }),
      ...(waitingFor.pages.has(p.id) || (inboxWaits && p.id === INBOX_PAGE_ID) ? { dot: 'bg-amber-500' } : {}),
    })),
  ];
  const pinnedInboxWaits = inboxWaits && more.some((t) => t.key === `page:${INBOX_PAGE_ID}`);
  return <PhoneTabBar tabs={tabs} more={more} moreDot={props.challengePending ? games.dot : (waitingFor.total > 0 && pagesOffered()) || pinnedInboxWaits ? 'bg-amber-500' : null} />;
}

/** The ☰ inside the phone bar's name button. No badge: each dot sits on its own tile. */
export interface MenuGlyph { w: number; h: number; stroke: number; tone: 'muted' | 'name' }
export function ScreenMenuGlyph({ glyph }: { glyph: MenuGlyph }) {
  // Drawn at exact screen pixels to match the name's letters. A drawing, not a
  // button: ☰, name and dots are ONE button (HeaderBar).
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
  // Narrow selector: only the active session's drawer flag redraws this menu.
  const drawerOpen = useArtifactSelector((s) => (activeSessionId ? (s.drawerOpenBySession[activeSessionId] ?? false) : false));
  const artifactCount = useArtifactCount(activeSessionId, projectRoot);

  // A collapsed item's badge must surface on the ||| button: danger outranks
  // challenge outranks info, as the cog does. The Browser's dot too.
  const browser = useBrowserButton(activeSessionId);
  const showBrowser = browserSupported();
  // The header's Pages button dots for a waiting automation; a phone has no such button, so this does.
  const waiting = useAutomationsWaiting();
  const waitingPages = pagesOffered() && waiting.total > 0;
  const badgeColor = settingsDangerBadge ? 'bg-red-500'
    : challengePending ? 'bg-amber-700'
    : waitingPages ? 'bg-amber-500'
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
    // Pages: never hide a control without another way in; absent where not offered.
    ...(pagesOffered() ? [{
      key: 'pages',
      label: 'Pages',
      onClick: choose(() => dispatch({ type: 'PAGE_VIEW_OPENED' })),
      active: false,
      dot: waiting.total > 0 ? 'bg-amber-500' : null,
      icon: <PagesIcon />,
    }] : []),
    {
      key: 'artifacts',
      label: artifactCount > 0 ? `Session files (${artifactCount})` : 'Session files',
      onClick: choose(() => {
        if (!activeSessionId) return;
        // Closing can discard a draft.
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
      // Names the pane, not one game; matches HeaderBar's title.
      label: challengePending ? 'Games — challenge!' : 'Games',
      onClick: choose(onToggleGamePanel),
      active: gamePanelOpen,
      dot: challengePending ? 'bg-orange-400' : gameConnected ? 'bg-green-400' : null,
      icon: <GamepadIcon className="w-4 h-4" />,
    },
  ];

  return { rows, badgeColor };
}
