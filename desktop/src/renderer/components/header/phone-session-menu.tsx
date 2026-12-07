// Pieces of the phone layout's session list (youcoded-dev docs/active/design/2026-11-04-narrow-screens/,
// built 2026-12-06): the full-screen panel's position and the status lights under the chat's name.
// The menu's own content lives in phone-screen-menu.tsx.
//
// WHY a separate file: SessionStrip.tsx is already very long; these are pieces it only places.
// (The rejected shapes — sheet, side drawer, hub, the plain dropdown — were deleted at the build;
// the hub's reference copy is in youcoded-dev docs/active/prototypes/2026-11-05-phone-hub/.)
import React from 'react';
import { Tooltip } from '../ui';
import { STATUS_LABEL, type SessionStatusColor } from '../StatusDot';

/** Inline position for the phone layout's full-screen menu panel. Inline rather than classes so the
 *  panel keeps its literal class list, which tests/float-chrome-pops.test.ts and the float chrome's
 *  `.session-menu` styling read. WHY --kb-offset: it follows ANY on-screen keyboard (the menu's own
 *  search box included), so the panel's bottom stays above it (hooks/useVisualViewport.ts). */
export function phoneMenuStyle(): React.CSSProperties {
  const avail = 'calc(100vh - var(--kb-offset, 0px))';
  return {
    top: 0, left: 0, right: 0, bottom: 'var(--kb-offset, 0px)', width: 'auto',
    borderWidth: 0, borderRadius: 0,
    '--session-menu-available-height': avail,
    animation: 'dropdown-in 120ms var(--ease-out) both',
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
