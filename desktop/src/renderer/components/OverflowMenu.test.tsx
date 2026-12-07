// @vitest-environment jsdom
//
// Pins the reachability guarantee the phone layout's places exist to provide. The bug it replaces:
// the gamepad button was `hidden sm:block` and TOGGLE_PANEL had exactly ONE caller in the entire
// renderer, so below 640px Games was unreachable — an incoming challenge could never be answered on
// a phone. Any future change that drops a tile from the phone menu without adding another entry
// point for it should fail here. (Rewritten 2026-12-06: the small ||| dropdown these tests used to
// open was replaced by tiles at the foot of the full-screen phone menu; Session files and Browser
// moved onto the phone bar itself.)
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';
import { ScreenMenuFooter } from './OverflowMenu';
import { ArtifactContext } from '../state/ArtifactContext';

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
// A tile retitles the menu, then opens its place one frame later (phone-screen-menu.tsx leaveMenuTo).
function tap(name: RegExp) {
  fireEvent.click(tile(name));
  act(() => { vi.runAllTimers(); });
}

describe('phone menu places (ScreenMenuFooter)', () => {
  beforeEach(() => {
    cleanup();
    vi.useFakeTimers({ toFake: ['setTimeout', 'requestAnimationFrame'] });
  });
  afterEach(() => vi.useRealTimers());

  it('offers every app-level place, Settings last', () => {
    renderTiles();
    const names = screen.getAllByRole('button').map((b) => b.textContent ?? '');
    expect(names.some((l) => l.includes('Projects'))).toBe(true);
    expect(names.some((l) => l.includes('Pages'))).toBe(true);
    // The reachability regression this file guards.
    expect(names.some((l) => l.includes('Games'))).toBe(true);
    expect(names[names.length - 1]).toContain('Settings');
  });

  it('reaches the game panel — the toggle that had no other caller on a phone', () => {
    const onToggleGamePanel = vi.fn();
    renderTiles({ onToggleGamePanel });
    tap(/Games/);
    expect(onToggleGamePanel).toHaveBeenCalledTimes(1);
  });

  it('opens the project view via PROJECT_VIEW_OPENED', () => {
    const dispatch = vi.fn();
    renderTiles({}, dispatch);
    tap(/Projects/);
    expect(dispatch).toHaveBeenCalledWith({ type: 'PROJECT_VIEW_OPENED' });
  });

  it('opens Settings', () => {
    const onToggleSettings = vi.fn();
    renderTiles({ onToggleSettings });
    tap(/Settings/);
    expect(onToggleSettings).toHaveBeenCalledTimes(1);
  });

  // A collapsed control's badge moves with it (narrow-viewport rule): the wide header's gear and
  // gamepad each carried their own signal, so their tiles must too.
  it('puts a danger badge on the Settings tile', () => {
    renderTiles({ settingsDangerBadge: true });
    expect(tile(/Settings/).querySelector('.bg-red-500')).toBeTruthy();
  });

  it('puts a pending challenge on the Games tile', () => {
    renderTiles({ challengePending: true });
    expect(tile(/Games/).querySelector('.bg-orange-400')).toBeTruthy();
  });
});
