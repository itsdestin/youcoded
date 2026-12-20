// @vitest-environment jsdom
//
// Pins the reachability guarantee the phone layout's places exist to provide. The bug it replaces:
// the gamepad button was `hidden sm:block` and TOGGLE_PANEL had exactly ONE caller in the entire
// renderer, so below 640px Games was unreachable — an incoming challenge could never be answered on
// a phone. Any future change that drops a tile from the phone's tab bar without adding another entry
// point for it should fail here. (Rewritten 2026-12-06 for the menu's tiles, and 2026-12-10 for the tab bar: four
// tabs, with Games and the pinned pages in the drawer above them.)
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, within } from '@testing-library/react';
import { ScreenMenuFooter } from './OverflowMenu';
import { registerPhoneNav, type PhoneDest } from './header/phone-tabs';
import { ArtifactContext } from '../state/ArtifactContext';

// Pages are offered everywhere except the iPhone's first App Store version (pages-offered.ts).
let pagesOn = true;
vi.mock('./pages/pages-offered', () => ({ pagesOffered: () => pagesOn }));

function renderTiles(props: Partial<React.ComponentProps<typeof ScreenMenuFooter>> = {}, dispatch = vi.fn()) {
  // sessionArtifacts / drawerOpenBySession are read by the shared list of places.
  const value = { state: { sessionArtifacts: {}, drawerOpenBySession: {} } as any, dispatch };
  return {
    dispatch,
    ...render(
      <ArtifactContext.Provider value={value as any}>
        <ScreenMenuFooter
          activeSessionId="s1"
          onToggleSettings={vi.fn()}
          onToggleGamePanel={vi.fn()}
          gamePanelOpen={false}
          {...props}
        />
      </ArtifactContext.Provider>,
    ),
  };
}

const tile = (name: RegExp) => screen.getByRole('button', { name });
const openDrawer = () => fireEvent.click(screen.getByRole('button', { name: /Show games and pinned pages/ }));
// Every tile goes through the tab navigator (header/phone-tabs.ts); a fake one records where it was sent.
let sent: PhoneDest[] = [];
let unregister: () => void = () => {};

describe('phone tab bar (ScreenMenuFooter)', () => {
  beforeEach(() => {
    cleanup();
    vi.useFakeTimers({ toFake: ['setTimeout', 'requestAnimationFrame'] });
    sent = [];
    pagesOn = true;
    unregister = registerPhoneNav((d) => { sent.push(d); });
  });
  afterEach(() => { unregister(); vi.runAllTimers(); vi.useRealTimers(); });

  it('offers the four tabs in order, Settings last', () => {
    renderTiles();
    const tabs = within(screen.getByRole('group', { name: 'Places' })).getAllByRole('button').map((b) => b.textContent ?? '');
    expect(tabs).toEqual(['Sessions', 'Projects', 'Pages', 'Settings']);
  });

  it('where Pages are not offered, Marketplace takes their place, so the bar keeps four tabs', () => {
    pagesOn = false;
    renderTiles();
    const tabs = within(screen.getByRole('group', { name: 'Places' })).getAllByRole('button').map((b) => b.textContent ?? '');
    expect(tabs).toEqual(['Sessions', 'Projects', 'Marketplace', 'Settings']);
    expect(screen.queryByRole('button', { name: /^Pages/ })).toBeNull();
    fireEvent.click(tile(/^Marketplace/));
    expect(sent).toEqual(['marketplace']);
  });

  it('reaches the game panel from the drawer — the toggle that had no other way in on a phone', () => {
    renderTiles();
    // Shut, the drawer's tiles are out of reach (inert); the handle raises it.
    expect(screen.queryByRole('button', { name: /Games/ })).toBeNull();
    openDrawer();
    fireEvent.click(tile(/Games/));
    expect(sent).toEqual(['games']);
  });

  it('sends each tab to its screen', () => {
    renderTiles();
    for (const name of ['Sessions', 'Projects', 'Pages', 'Settings']) fireEvent.click(tile(new RegExp(name)));
    expect(sent).toEqual(['sessions', 'projects', 'pages', 'settings']);
  });

  it('does nothing when the tab this screen already is is tapped', () => {
    renderTiles({ current: 'projects' });
    expect(tile(/Projects/).getAttribute('aria-current')).toBe('page');
    fireEvent.click(tile(/Projects/));
    expect(sent).toEqual([]);
  });

  // A collapsed control's badge moves with it (narrow-viewport rule): the wide header's gear and
  // gamepad each carried their own signal, so their tiles must too.
  it('puts a danger badge on the Settings tab', () => {
    renderTiles({ settingsDangerBadge: true });
    expect(tile(/Settings/).querySelector('.bg-red-500')).toBeTruthy();
  });

  it('shows a pending challenge on the handle while the drawer is shut, and on the Games tile', () => {
    renderTiles({ challengePending: true });
    expect(screen.getByRole('button', { name: /Show games and pinned pages/ }).querySelector('.bg-orange-400')).toBeTruthy();
    openDrawer();
    expect(tile(/Games/).querySelector('.bg-orange-400')).toBeTruthy();
  });
});
