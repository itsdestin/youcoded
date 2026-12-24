// @vitest-environment jsdom
// Reachability on phone layouts: dropping a tile from the tab bar without another entry point for it
// should fail here (Games once had none below 640px, so a challenge could not be answered on a phone).
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, within } from '@testing-library/react';
import { ScreenMenuFooter } from './OverflowMenu';
import { registerPhoneNav, type PhoneDest } from './header/phone-tabs';
import { ArtifactContext } from '../state/ArtifactContext';

// Pages are offered everywhere except the iPhone's first App Store version (pages-offered.ts).
let pagesOn = true;
vi.mock('./pages/pages-offered', () => ({ pagesOffered: () => pagesOn }));
let waitingTotal = 0;
vi.mock('./automations/use-automations', () => ({ useAutomationsWaiting: () => ({ total: waitingTotal, pages: new Set<string>() }) }));
vi.mock('../state/updates-store', () => ({ useUpdates: () => [{ id: 'a' }, { id: 'b' }] }));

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
    waitingTotal = 0;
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
    expect(tabs).toEqual(['Sessions', 'Projects', '2Marketplace', 'Settings']);
    expect(screen.queryByRole('button', { name: /^Pages/ })).toBeNull();
    fireEvent.click(tile(/Marketplace/));
    expect(sent).toEqual(['marketplace']);
  });

  // The computer's Marketplace buttons count waiting updates; the phone's tab says the same number.
  it('counts waiting updates on the Marketplace tab', () => {
    pagesOn = false;
    renderTiles();
    expect(tile(/Marketplace/).textContent).toContain('2');
    expect(within(tile(/Marketplace/)).getByLabelText('2 items need your attention')).toBeTruthy();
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

  // The wide header's Pages button dots for a waiting automation; on a phone the Pages tab must.
  it('dots the Pages tab while an automation waits for you', () => {
    renderTiles();
    expect(tile(/^Pages/).querySelector('.bg-amber-500')).toBeNull();
    cleanup();
    waitingTotal = 1;
    renderTiles();
    expect(tile(/^Pages/).querySelector('.bg-amber-500')).not.toBeNull();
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
