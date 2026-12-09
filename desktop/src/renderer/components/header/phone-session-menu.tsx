// Pieces of the phone layout's session list (youcoded-dev docs/active/design/2026-11-04-narrow-screens/,
// built 2026-12-06): the full-screen panel's position and the status lights under the chat's name.
// The menu's own content lives in phone-screen-menu.tsx.
//
// WHY a separate file: SessionStrip.tsx is already very long; these are pieces it only places.
// (The rejected shapes — sheet, side drawer, hub, the plain dropdown — were deleted at the build;
// the hub's reference copy is in youcoded-dev docs/active/prototypes/2026-11-05-phone-hub/.)
import React, { useEffect, useState } from 'react';

/** How long the menu's slide out runs; matches --phone-page-ms in globals.css. */
const MENU_OUT_MS = 300;

/** True while the phone menu is sliding out after `open` turned false, so it stays drawn for its exit.
 *  WHY: the menu used to vanish the moment it closed (opening a chat, the ✕, a place), so nothing ever showed it
 *  leaving. State adjusted during render (React's "store the previous value" pattern), not an effect, so there is
 *  no frame in which the menu is gone before its slide starts. A reopen mid-slide simply slides it back in. */
export function usePhoneMenuLeaving(open: boolean, phone: boolean): boolean {
  const [prevOpen, setPrevOpen] = useState(open);
  const [leaving, setLeaving] = useState(false);
  if (prevOpen !== open) {
    setPrevOpen(open);
    setLeaving(!open && phone);
  }
  useEffect(() => {
    if (!leaving) return;
    const t = window.setTimeout(() => setLeaving(false), MENU_OUT_MS);
    return () => window.clearTimeout(t);
  }, [leaving]);
  return leaving;
}
import { Tooltip } from '../ui';
import { STATUS_LABEL, type SessionStatusColor } from '../StatusDot';

/** Inline position for the phone layout's full-screen menu panel. Inline rather than classes so the
 *  panel keeps its literal class list, which tests/float-chrome-pops.test.ts and the float chrome's
 *  `.session-menu` styling read. WHY --kb-offset: it follows ANY on-screen keyboard (the menu's own
 *  search box included), so the panel's bottom stays above it (hooks/useVisualViewport.ts). */
export function phoneMenuStyle(leaving = false, covered = false): React.CSSProperties {
  const avail = 'calc(100vh - var(--kb-offset, 0px))';
  return {
    top: 0, left: 0, right: 0, bottom: 'var(--kb-offset, 0px)', width: 'auto',
    borderWidth: 0, borderRadius: 0,
    '--session-menu-available-height': avail,
    // WHY a side slide, not the desktop dropdown's fade (globals.css → "Phone pages"): the menu is the page to the left
    // of every other one. The shadow only shows on its moving right edge; fully open, that edge is off-screen.
    animation: leaving
      ? 'phone-menu-out var(--phone-page-ms) var(--phone-page-ease) forwards'
      : 'phone-menu-in var(--phone-page-ms) var(--phone-page-ease) backwards',
    boxShadow: '8px 0 24px rgb(0 0 0 / 0.22)',
    // Leaving: a tap on it must not land on a card that is sliding away.
    ...(leaving ? { pointerEvents: 'none' } : {}),
    // WHY step down while a popup is over it (Destin, 2026-12-09: "the session details popup (and closing it) is bugged
    // out ... the close animation is just flickery/jittery"): the popups (Session details, Rename, the close question)
    // sit at the popup layer, far below this menu's z-9000. The menu used to close for them and be rebuilt from scratch
    // when they closed: it faded in again, re-fetched the past chats, popped the cards back in, and lost the search
    // and the scroll position. Now it stays, just below the popup layer's scrim (60), which blurs it like any popup's
    // background, and comes back up untouched when the popup closes.
    ...(covered ? { zIndex: 55 } : {}),
  } as React.CSSProperties;
}

// The status palette the strip's own dots use (SessionStrip DOT_BG) — status
// colours are theme-independent by rule, so they are fixed here too.
const LIGHT_BG: Record<SessionStatusColor, string> = {
  green: 'bg-green-400', red: 'bg-red-400', amber: 'bg-amber-400', blue: 'bg-blue-400', gray: 'bg-gray-500',
};

/** Round 3, Destin: "maybe a row of indicator lights very small below the
 *  name". One tiny light per OTHER open session, in strip order, coloured by
 *  its status — so "another chat needs you" shows without opening the list.
 *  Grey (idle) sessions are drawn faint so the coloured ones stand out. */
export function SessionLights({ ids, activeId, statuses, ringActive = false }: { ids: string[]; activeId: string | null; statuses?: Map<string, SessionStatusColor>; ringActive?: boolean }) {
  const others = ids.filter((id) => id !== activeId);
  // ringActive (phone menu alternative, D-1): this chat's own light joins the row, in strip
  // order, inside a ring like the selected pill's outline in the wide session switcher. It
  // replaces the dot that sat before the name, so a lone chat still shows its one ringed light.
  const shown = ringActive ? ids : others;
  if (shown.length === 0) return null;
  const counts = new Map<SessionStatusColor, number>();
  for (const id of others) { const c = statuses?.get(id) ?? 'gray'; counts.set(c, (counts.get(c) ?? 0) + 1); }
  const label = [...counts].map(([c, n]) => `${n} ${STATUS_LABEL[c].toLowerCase()}`).join(', ');
  return (
    <Tooltip text={`Other sessions: ${label}`}>
      {/* Not its own button: the name stack around it (HeaderBar) takes every click (round 4).
          `session-lights` fades while the list is open — globals.css. */}
      <span className="session-lights flex items-center justify-center gap-[3px] h-1.5 transition-opacity" aria-label={`Other sessions: ${label}`}>
        {shown.slice(0, 12).map((id) => {
          const c = statuses?.get(id) ?? 'gray';
          const dot = <span data-status={c} className={`w-1 h-1 rounded-full ${LIGHT_BG[c]} ${c === 'gray' && id !== activeId ? 'opacity-40' : ''}`} />;
          return id === activeId
            ? <span key={id} data-current className="w-2 h-2 -mx-px rounded-full border border-fg-2 flex items-center justify-center">{dot}</span>
            : <React.Fragment key={id}>{dot}</React.Fragment>;
        })}
      </span>
    </Tooltip>
  );
}
