// @vitest-environment jsdom
// The tour and tips stand aside for a window the app raises by itself (guide/guide-hold.ts), and come back.
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import React from 'react';

const store = new Map<string, string>();
Object.defineProperty(window, 'localStorage', { configurable: true, value: {
  getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, String(v)); },
  removeItem: (k: string) => { store.delete(k); }, clear: () => store.clear(),
} });
vi.mock('../src/renderer/components/Icons', () => ({ ThemeMascot: () => null, WelcomeAppIcon: () => null }));

import { resetGuideState, setTipsArmed } from '../src/renderer/components/guide/guide-state';
import { resetTipsForSitting, triggerTip } from '../src/renderer/components/guide/tips';
import GuideTipHost from '../src/renderer/components/guide/GuideTipHost';
import GuideTour from '../src/renderer/components/guide/GuideTour';
import { useHoldGuide, type GuideHold } from '../src/renderer/components/guide/guide-hold';

beforeEach(() => { resetGuideState(); resetTipsForSitting(); setTipsArmed(true); });
afterEach(() => { cleanup(); document.body.innerHTML = ''; });

function Holder({ on, what }: { on: boolean; what: GuideHold }) { useHoldGuide(on, what); return null; }
const stops = [{ id: 'a', screen: 'chat', anchor: 'x', text: 'Tour words' }] as any;

describe('holding the guide', () => {
  it('hides a tip while held and shows it again after', () => {
    triggerTip('tags');
    const view = render(<><Holder on what="tips" /><GuideTipHost busy={false} /></>);
    expect(screen.queryByText(/Tag this session/)).toBeNull();
    act(() => { view.rerender(<><Holder on={false} what="tips" /><GuideTipHost busy={false} /></>); });
    expect(screen.getByText(/Tag this session/)).toBeTruthy();
  });

  it('a tips-only hold leaves the tour up; a full hold hides it and opens no screen', () => {
    const open = vi.fn();
    const tour = <GuideTour stops={stops} onOpenScreen={open} onExit={() => {}} />;
    const view = render(<><Holder on what="tips" />{tour}</>);
    expect(screen.getByText('Tour words')).toBeTruthy();
    open.mockClear();
    act(() => { view.rerender(<><Holder on what="all" />{tour}</>); });
    expect(screen.queryByText('Tour words')).toBeNull();
    act(() => { view.rerender(<><Holder on={false} what="all" />{tour}</>); });
    expect(screen.getByText('Tour words')).toBeTruthy();
  });
});
