// @vitest-environment jsdom
// The chip and Shift+Tab in an Antigravity chat (hooks/useAgyModeCycle.tsx over state/agy-mode.ts), drawn with the real status bar and the real warning.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { applyAgySideUpdate, forgetAgySide, getAgySide, resetAgySideForTests } from '../src/renderer/state/agy-side-store';
import { AUTO_SETTLE_MS, agyModeOrder } from '../src/renderer/state/agy-mode';
import { useAgyModeCycle } from '../src/renderer/hooks/useAgyModeCycle';
import { clearChatNotice, getChatNotice } from '../src/renderer/state/chat-notice-store';
import { hasAcknowledged, markAcknowledged } from '../src/renderer/components/first-time-warnings';
import { MODE_UNCHANGED } from '../src/renderer/utils/notice-words';
import { makeStoreWrapper } from './helpers/chat-store-harness';
import StatusBar from '../src/renderer/components/StatusBar';

const S = 'agy-1';
const MODES = [['default', 'Default'], ['accept-edits', 'Accept edits'], ['auto', 'Auto'], ['plan', 'Plan']].map(([value, name]) => ({ value, name }));
const report = (mode: string, modes = MODES) => act(() => { applyAgySideUpdate({ sessionId: S, update: { kind: 'config', family: { id: 'a', name: 'A' }, levels: [], mode, modes } }); });
let asked: string[]; let answers: Array<{ ok(v: unknown): void; fail(e: Error): void }>;
/** Antigravity confirms the last change asked for. */
const confirm = async () => { report(asked.at(-1)!); await act(async () => { answers.at(-1)!.ok({ status: 'switched' }); }); };
const answer = (v: unknown) => act(async () => { answers.at(-1)!.ok(v); });
const chip = () => screen.getByRole('button', { name: /^(Default|Accept edits|Auto|Plan|Turbo)$/ });
const press = () => fireEvent.click(chip());
const settle = () => act(() => { vi.advanceTimersByTime(AUTO_SETTLE_MS); });
const warning = () => screen.queryByRole('dialog', { name: 'Before you pick Auto' });

let showChat: (id: string) => void;
function Bar() { const [shown, setShown] = React.useState(S); showChat = setShown; const { cycle, dialog } = useAgyModeCycle(shown); return <><StatusBar {...({ statusData: {}, provider: 'antigravity', sessionId: S, onCyclePermission: () => cycle(S) } as any)} />{dialog}</>; }
beforeEach(() => {
  vi.useFakeTimers();
  resetAgySideForTests(); clearChatNotice(S);
  const kept: Record<string, string> = {};
  Object.defineProperty(window, 'localStorage', { configurable: true, value: { getItem: (k: string) => kept[k] ?? null, setItem: (k: string, v: string) => { kept[k] = v; }, removeItem: (k: string) => { delete kept[k]; } } });
  asked = []; answers = [];
  (window as any).claude = { tags: { list: async () => [] }, session: { getMeta: async () => ({}) }, on: { tagsChanged: () => () => {}, sessionMetaChanged: () => () => {} },
    native: { switchModel: vi.fn((_id: string, b: { mode: string }) => { asked.push(b.mode); return new Promise((ok, fail) => { answers.push({ ok, fail }); }); }) } };
  const { wrapper: Wrapper } = makeStoreWrapper();
  render(<Wrapper><Bar /></Wrapper>);
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('the order', () => {
  it('is Default, Accept edits, Plan, then everything else, so Plan is reached without Auto', async () => {
    expect(agyModeOrder([...MODES, { value: 'turbo', name: 'Turbo' }]).map((m) => m.value)).toEqual(['default', 'accept-edits', 'plan', 'auto', 'turbo']);
    report('default');
    press(); await confirm(); press(); await confirm();
    expect(asked).toEqual(['accept-edits', 'plan']);
    expect(chip()).toHaveTextContent('Plan');
  });

  it('the chip is dimmed until Antigravity answers, ignores a second press meanwhile, and changes only when Antigravity says so', async () => {
    report('default');
    press(); press();
    expect(asked).toEqual(['accept-edits']);
    expect(chip()).toHaveTextContent('Default');
    expect(chip()).toHaveAttribute('aria-busy', 'true');
    await confirm();
    expect(chip()).toHaveTextContent('Accept edits');
    expect(chip()).not.toHaveAttribute('aria-busy');
  });
});

describe('Auto', () => {
  it('warns the first time; nothing is switched until the box is ticked and accepted', async () => {
    report('plan');
    press();
    expect(warning()).toBeInTheDocument();
    expect(warning()).toHaveTextContent('Antigravity decides what to run without asking you');
    settle();
    expect(asked).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Use Auto' }));
    expect(asked).toEqual([]); // not ticked
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Use Auto' }));
    expect(asked).toEqual(['auto']);
    expect(hasAcknowledged('agy-auto')).toBe(true);
  });

  it('declining goes on to Default, and it warns again next time', async () => {
    report('plan');
    press();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(asked).toEqual(['default']);
    expect(hasAcknowledged('agy-auto')).toBe(false);
  });

  it('once accepted, Plan to Default never switches Auto on: a second press within the wait goes past it', async () => {
    markAcknowledged('agy-auto');
    report('plan');
    press();
    expect(chip()).toHaveAttribute('aria-busy', 'true');
    press();
    settle();
    expect(asked).toEqual(['default']);
  });

  it('once accepted, a single press switches it on after the short wait', async () => {
    markAcknowledged('agy-auto');
    report('plan');
    press();
    expect(asked).toEqual([]);
    settle();
    expect(asked).toEqual(['auto']);
    await confirm();
    expect(chip()).toHaveTextContent('Auto');
    press(); await confirm();
    expect(chip()).toHaveTextContent('Default');
  });

  it('a mode an update adds is guarded the same way', () => {
    report('plan', [...MODES.filter((m) => m.value !== 'auto'), { value: 'turbo', name: 'Turbo' }]);
    press();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    expect(asked).toEqual([]);
  });

  it('opening another chat during the wait drops it: nothing is switched on out of sight, and coming back does not bring it back', () => {
    markAcknowledged('agy-auto');
    report('plan'); press();
    act(() => { showChat('other-chat'); });
    expect(getAgySide(S).modePending).toBeFalsy();
    act(() => { showChat(S); });
    settle();
    expect(asked).toEqual([]);
  });

  it('a chat closed, or a mode Antigravity changed itself, during the wait: nothing is switched', () => {
    markAcknowledged('agy-auto');
    report('plan'); press(); report('default'); settle();
    expect(asked).toEqual([]);
    expect(getAgySide(S).modePending).toBeFalsy();
    report('plan'); press(); act(() => { forgetAgySide(S); }); settle();
    expect(asked).toEqual([]);
  });
});

describe('a change that did not go through', () => {
  const retry = () => act(() => { getChatNotice(S)!.actions![0].onClick(); });
  it('"Try again" asks for the mode that failed, not the next one', async () => {
    report('default'); press(); await answer({ status: 'failed', reason: 'error' });
    expect(getChatNotice(S)?.text).toBe(MODE_UNCHANGED);
    retry();
    expect(asked).toEqual(['accept-edits', 'accept-edits']);
  });
  it('a slow answer that arrives after the notice: the notice is no longer true, and "Try again" does nothing', async () => {
    report('default'); press();
    await act(async () => { answers[0].fail(new Error('no answer in time')); });
    const notice = getChatNotice(S)!;
    expect(notice.stillTrue!()).toBe(true);
    report('accept-edits');
    expect(notice.stillTrue!()).toBe(false);
    act(() => { notice.actions![0].onClick(); });
    settle();
    expect(asked).toEqual(['accept-edits']);
  });
  it('"Try again" for Auto passes the same warning', async () => {
    markAcknowledged('agy-auto');
    report('plan'); press(); settle(); await answer({ status: 'failed', reason: 'error' });
    window.localStorage.removeItem('youcoded-warned-agy-auto');
    retry();
    expect(warning()).toBeInTheDocument();
    expect(asked).toEqual(['auto']);
  });
  it('a chat that is not running says so, with no "Try again"', async () => {
    report('default'); press(); await answer({ status: 'failed', reason: 'not-live' });
    expect(getChatNotice(S)?.text).toBe("This session isn't running, so the mode can't be changed. Send a message to start it again.");
    expect(getChatNotice(S)?.actions ?? []).toEqual([]);
  });
});
