// Narrow-viewport overflow menu ("|||").
//
// Why this exists: below 640px the header can't fit the settings cog, the
// projects button, and the gamepad alongside the session strip and the
// artifact/view toggles. Previously the gamepad was simply `hidden sm:block`,
// which made Connect 4 UNREACHABLE on a phone — TOGGLE_PANEL had exactly one
// caller in the whole renderer, so an incoming challenge could never be
// answered. Rather than hide things, the three collapse into one menu.
//
// Deliberately NOT collapsed in here: the artifact drawer button and the
// chat/terminal toggle. Those are per-session view switches used constantly,
// so they stay one tap away in the header (Destin's call).
//
// Presentation is an anchored dropdown portaled to <body> at z-[9000], the
// same pattern (and the same load-bearing z-index) as SessionStrip's session
// dropdown — the header has a backdrop-filter stacking context and
// overflow-hidden ancestors, so an in-tree absolute dropdown gets clipped.

import { browserSupported, toggleBrowserPane, useBrowserButton } from '../state/browser-store';
import { guardDirtyEditor } from './artifact-views/dirty-editor-guard';
import { PageGlyph, PagesIcon } from './pages/page-icons';
import { usePages } from './pages/use-pages';
import { MAX_PINNED_PAGES } from '../../shared/pages-types';
import { ScreenMenuPlaces, type PlaceTile } from './header/phone-screen-menu';
import { createPortal } from 'react-dom';
import { useArtifactSelector, useArtifactDispatch } from '../state/ArtifactContext';
import { GamepadIcon, GlobeIcon } from './Icons';
import { useAnchoredMenu } from '../hooks/useAnchoredMenu';
import { useArtifactCount } from '../hooks/useArtifactCount';
import { Button, Tooltip } from './ui';
import { FOCUS_RING } from './ui/Button';
import { useScreenOpen, ScreenMark } from '../shoot-mode';

const MENU_WIDTH = 208; // w-52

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

export default function OverflowMenu(props: Props) {
  // Positioning + outside/Escape dismissal live in the shared hook, which the
  // project-view hero menu also uses.
  const { open, toggle, anchorRef, menuRef, pos, choose } = useAnchoredMenu<HTMLButtonElement>(MENU_WIDTH);
  useScreenOpen('chat/overflow', () => { if (!open) toggle(); }); // photo-only build (a phone-width screen)
  const { rows, badgeColor } = useOverflowRows(props, choose);
  return (
    <>
      <MenuButton open={open} onClick={toggle} badgeColor={badgeColor} anchorRef={anchorRef} />

      {open && pos && createPortal(
        <div
          ref={menuRef}
          role="menu"
          // overlay-no-drag: the header is WebkitAppRegion:drag, and a portaled
          // child of <body> still inherits nothing — but the class is what the
          // rest of the app's overlays use, so keep it consistent.
          className="glass-overlay overlay-no-drag fixed w-52 bg-panel border border-edge rounded-lg shadow-lg z-[9000] overflow-hidden py-1"
          style={{ top: pos.top, left: pos.left }}
        >
          <ScreenMark name="chat/overflow" />
          <RowButtons rows={rows} />
        </div>,
        document.body,
      )}
    </>
  );
}

/** The ☰ button itself. Shared with the phone side-drawer top bar
 *  (2026-11-05 round), whose ☰ opens the session drawer instead — so the badge
 *  rule (a collapsed control's badge moves with it) holds in both. */
function MenuButton({ open, onClick, badgeColor, anchorRef }: {
  open: boolean; onClick: () => void; badgeColor: string | null;
  anchorRef?: React.Ref<HTMLButtonElement>;
}) {
  return (
      <Tooltip text="Menu">
      <button
        ref={anchorRef}
        type="button"
        onClick={onClick}
        // coarse-hit gives this a 44x44 touch target without changing its
        // visual box (globals.css). p-2 matches the Android cog sizing.
        className={`coarse-hit relative p-2 rounded-sm hover:bg-inset hover:text-fg transition-colors shrink-0 ${FOCUS_RING} ${open ? 'text-fg bg-inset' : 'text-fg-muted'}`}
        aria-label="Open menu"
        aria-haspopup="menu"
        aria-expanded={open}
      >
        {/* Three horizontal bars — the ||| affordance. */}
        <svg className="w-4 h-4" fill="none" stroke="currentColor" viewBox="0 0 24 24">
          <path strokeLinecap="round" strokeWidth={2} d="M4 6h16M4 12h16M4 18h16" />
        </svg>
        {badgeColor && !open && (
          <span className={`absolute top-0.5 right-0.5 w-2 h-2 rounded-full ${badgeColor}`} />
        )}
      </button>
      </Tooltip>
  );
}

type Row = ReturnType<typeof useOverflowRows>['rows'][number];

function RowButtons({ rows }: { rows: Row[] }) {
  return (
    <>
      {rows.map(r => (
        <button
          key={r.key}
          type="button"
          role="menuitem"
          onClick={r.onClick}
          className={`coarse-roomy w-full flex items-center gap-3 px-3 py-2.5 text-sm text-left transition-colors ${
            r.active ? 'text-accent' : 'text-fg-2 hover:text-fg'
          } hover:bg-inset`}
        >
          <span className="shrink-0">{r.icon}</span>
          <span className="flex-1 min-w-0 truncate">{r.label}</span>
          {r.dot && <span className={`w-1.5 h-1.5 rounded-full shrink-0 ${r.dot}`} />}
        </button>
      ))}
    </>
  );
}

/** The ☰ menu's rows drawn in place, for the phone side drawer (2026-11-05
 *  round): the same places, same badges, same actions, under the sessions.
 *  `reverse` puts Settings LAST, where the Claude and ChatGPT apps keep it. */
export function OverflowRowList(props: Props & { reverse?: boolean; tiles?: boolean }) {
  const { rows } = useOverflowRows(props, (fn) => fn);
  const ordered = props.reverse ? [...rows].reverse() : rows;
  return props.tiles ? <RowTiles rows={ordered} /> : <RowButtons rows={ordered} />;
}

/** Round 3 hub panel (Destin: "restyled … settings/other buttons"): the same
 *  places as square icon-over-word tiles in one strip, so they take one row of
 *  the panel instead of five and leave the room to the sessions. Same rows,
 *  same badges, same actions as the list form. */
function RowTiles({ rows }: { rows: Row[] }) {
  return (
    <div className="flex px-1">
      {rows.map(r => (
        <button
          key={r.key}
          type="button"
          role="menuitem"
          onClick={r.onClick}
          className={`relative flex-1 min-w-0 flex flex-col items-center gap-1 py-2 rounded-md text-3xs transition-colors ${
            r.active ? 'text-accent' : 'text-fg-muted hover:text-fg'
          } hover:bg-inset`}
        >
          <span className="shrink-0">{r.icon}</span>
          {/* One word per tile; a count or "challenge!" stays on the dot. */}
          <span className="max-w-full truncate px-0.5">{r.label.split(/ [(—]/)[0].replace('Session files', 'Files')}</span>
          {r.dot && <span className={`absolute top-1.5 right-[calc(50%-14px)] w-1.5 h-1.5 rounded-full ${r.dot}`} />}
        </button>
      ))}
    </div>
  );
}

/** The full-screen phone menu ALTERNATIVE (2026-11-28, header/phone-screen-menu.tsx): one row
 *  of place tiles at the menu's foot. D-2, Destin picked tiles and asked for "settings [to]
 *  appear as a normal icon next to projects/pages/etc. and keep pinnable pages in the list as
 *  their own icons". Session files and Browser are NOT here: in this version they sit at top
 *  right (his note on U-8). Settings' warning dot rides on its own tile (D-1: "the backup/other
 *  error status dot should go on the specific settings … button"). */
export function ScreenMenuFooter(props: Props) {
  const { rows } = useOverflowRows(props, (fn) => fn);
  const dispatch = useArtifactDispatch();
  const { pages } = usePages();
  const pick = (k: string) => rows.find((r) => r.key === k)!;
  const tiles: PlaceTile[] = [
    ...['projects', 'pages', 'games'].map((k) => {
      const r = pick(k);
      // "Games — challenge!" keeps its word on the dot; the tile shows one word.
      return { key: r.key, label: r.label.split(' — ')[0], icon: r.icon, dot: r.dot, onOpen: r.onClick };
    }),
    // Pinned pages open focused, as their wide-header buttons do (PinnedPageButtons).
    ...pages.filter((p) => p.pinned).slice(0, MAX_PINNED_PAGES).map((p) => ({
      key: `page:${p.id}`, label: p.name, icon: <PageGlyph icon={p.icon} customIcon={p.customIcon} />,
      onOpen: () => dispatch({ type: 'PAGE_OPENED', pageId: p.id, focus: true }),
    })),
    // Settings last, at the row's right-hand end (Destin, D-2 round 3: "setting should be at the
    // righthand side"). Pinned pages can push it off-screen, so ScreenMenuPlaces opens the row
    // scrolled to the end when the last tile carries a warning dot.
    (({ key, label, icon, dot, onClick }) => ({ key, label, icon, dot, onOpen: onClick }))(pick('settings')),
  ];
  return <ScreenMenuPlaces tiles={tiles} />;
}

/** The phone side drawer's ☰ (2026-11-05 round): opens the session drawer, and
 *  carries the menu's badge (a collapsed control's badge moves with it). Its
 *  own component so the header subscribes to the badge's stores only while
 *  this top bar is the one shown. */
export function DrawerMenuButton({ onOpen, ...props }: Props & { onOpen: () => void }) {
  const { badgeColor } = useOverflowRows(props, (fn) => fn);
  return <MenuButton open={false} onClick={onOpen} badgeColor={badgeColor} />;
}

/** The ☰ inside the phone menu alternative's name button (D-1, Destin: "remove the separate
 *  status dot from the 3-line menu, the backup/other error status dot should go on the specific
 *  settings … button"). No badge here: Settings' dot sits on its tile in the menu, the games
 *  challenge on the Games tile, the Browser's on its own top-right button. */
export function ScreenMenuButton({ onOpen }: { onOpen: () => void }) {
  return <MenuButton open={false} onClick={onOpen} badgeColor={null} />;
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
    {
      // Pages — the wide header's permanent button between Settings and
      // Projects; narrow reaches it here (narrow-viewport rule: never hide a
      // control without another entry point).
      key: 'pages',
      label: 'Pages',
      onClick: choose(() => dispatch({ type: 'PAGE_VIEW_OPENED' })),
      active: false,
      dot: null,
      icon: <PagesIcon />,
    },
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
