// @vitest-environment jsdom
// Antigravity's plan usage lives on its account card (Destin, 19 Dec): the status bar's usage chip in an Antigravity chat opens the
// Cloud providers page the ChatGPT chip opens, and the Antigravity card there shows the plan's limits with the same bars as the
// Claude Code and ChatGPT cards. Numbers come from the real `agy usage --json` recording (tests/fixtures/agy/usage.json).
import React from 'react';
import fs from 'node:fs';
import path from 'node:path';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import StatusBar from '../src/renderer/components/StatusBar';
import { AntigravityBlock } from '../src/renderer/components/AntigravityBlock';
import { makeStoreWrapper } from './helpers/chat-store-harness';
import { getByHint } from './helpers/hint-queries';
import { parseAgyUsage } from '../src/main/agy/usage';
import { agyGroupFor, type AgyUsage } from '../src/shared/agy-usage';
import { resetAgyNotice } from '../src/renderer/state/agy-notice';
import { getAgyUsageHeld, noteAgyUsage, resetAgyUsageHeldForTests } from '../src/renderer/state/agy-usage-held';
import { cancelSignIn, resetSignIn } from '../src/renderer/state/provider-sign-in-store';
import { DESKTOP_WINDOW_CAPABILITIES } from '../src/shared/capabilities';
import type { AgyAccountStatus } from '../src/shared/agy-account-types';

const recorded = parseAgyUsage(fs.readFileSync(path.join(__dirname, 'fixtures/agy/usage.json'), 'utf8'))!;
// The recording was made on 16 Dec 2026, before its 5-hour limit reset (02:22 UTC on the 17th).
const RECORDED_AT = new Date('2026-12-16T22:00:00Z');

let status: AgyAccountStatus;
// Every status:data listener added, and every one removed. Real main sends status only when it changes (status-push-gate.ts), so this
// mock never calls a listener: a card opened later must manage without a push.
let statusListeners: Array<(data: any) => void>;
let removed: unknown[];
let refreshAnswer: AgyUsage | null;
const refreshAgyUsage = vi.fn(async () => refreshAnswer);
const tick = (ms = 0) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  vi.setSystemTime(RECORDED_AT);
  status = { state: 'signed-in' };
  statusListeners = []; removed = [];
  refreshAnswer = null;
  (window as any).localStorage = {
    _s: {} as Record<string, string>,
    getItem(k: string) { return this._s[k] ?? null; },
    setItem(k: string, v: string) { this._s[k] = v; },
    removeItem(k: string) { delete this._s[k]; },
  };
  (window as any).claude = {
    capabilities: DESKTOP_WINDOW_CAPABILITIES,
    shell: { openExternal: vi.fn(async () => {}) },
    antigravity: { pluginStatus: async () => null, status: vi.fn(async () => status), signIn: vi.fn(), cancelSignIn: vi.fn(), signOut: vi.fn(), install: vi.fn() },
    providers: { refreshAgyUsage },
    tags: { list: async () => [] },
    session: { getMeta: async () => ({}) },
    // As preload does: `on.statusData` returns the handler, and `off(channel, handler)` removes it.
    on: {
      tagsChanged: () => () => {}, sessionMetaChanged: () => () => {},
      statusData: (cb: (data: any) => void) => { statusListeners.push(cb); return cb; },
    },
    off: (_channel: string, handler: unknown) => { removed.push(handler); },
  };
});
afterEach(() => { resetAgyUsageHeldForTests(); resetAgyNotice(); cancelSignIn('antigravity'); resetSignIn('antigravity'); cleanup(); vi.useRealTimers(); vi.clearAllMocks(); delete (window as any).claude; });

describe('the usage chip in an Antigravity chat', () => {
  it('opens the Cloud providers page like the ChatGPT chip, not the in-chat /usage card', () => {
    const onDispatch = vi.fn();
    const opened = vi.fn();
    window.addEventListener('youcoded:open-model-providers', opened);
    const usage = agyGroupFor(recorded, 'Gemini 4 Neon');
    const { container } = render(
      <StatusBar
        statusData={{ usage, updateStatus: null, announcement: null, contextPercent: null, gitBranch: null, sessionStats: null, syncWarnings: [] } as any}
        provider="antigravity" sessionId="s1" usagePlan="antigravity" onDispatch={onDispatch}
      />,
      { wrapper: makeStoreWrapper(['s1']).wrapper },
    );
    const chip = getByHint(container, 'Your Antigravity plan — click to open Model Providers');
    expect(chip.textContent).toContain('5h:');
    fireEvent.click(chip);
    window.removeEventListener('youcoded:open-model-providers', opened);
    expect(opened).toHaveBeenCalledTimes(1);
    expect(onDispatch).not.toHaveBeenCalled();
  });
});

describe('the Antigravity account card', () => {
  const bars = () => screen.queryAllByRole('progressbar');

  it('signed in: every model group with its 5-hour and 7-day bars, from the numbers the app already holds, with no status push', async () => {
    noteAgyUsage(recorded); // App heard them at launch; nothing new arrives after the card opens
    const { container } = render(<AntigravityBlock />);
    await tick();
    const text = container.textContent ?? '';
    expect(text).toContain('Gemini Models');
    expect(text).toContain('Claude and GPT models');
    // Recorded: Gemini has 96% of its 5-hour and 95% of its weekly limit left → 4% and 5% used.
    expect(text).toMatch(/5-hour limit · resets in 4h 22m\s*4%/);
    expect(text).toMatch(/7-day limit · resets in 4d\s*5%/);
    // Untouched limits: no reset time, so no dangling " · ".
    expect(text).toMatch(/5-hour limit0%/);
    expect(bars()).toHaveLength(4);
  });

  it('asks main for a reading once when opened, and shows it when it comes, with nothing held before', async () => {
    refreshAnswer = recorded;
    const { container } = render(<AntigravityBlock />);
    await tick();
    expect(refreshAgyUsage).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('Gemini Models');
    expect(getAgyUsageHeld()).toEqual(recorded); // kept for the next screen that opens
  });

  it('a newer reading replaces the held one; a later push of the same numbers asks nothing more', async () => {
    noteAgyUsage(recorded);
    const newer: AgyUsage = recorded.map((g) => g.name === 'Gemini Models' ? { ...g, five_hour: { ...g.five_hour!, utilization: 30 } } : g);
    refreshAnswer = newer;
    const { container } = render(<AntigravityBlock />);
    await tick();
    expect(container.textContent).toContain('30%');
    act(() => noteAgyUsage(newer));
    await tick();
    expect(refreshAgyUsage).toHaveBeenCalledTimes(1);
  });

  it.each([['null', null], ['an empty list', []]] as const)('a reading that brings %s keeps the numbers already shown', async (_label, nothing) => {
    noteAgyUsage(recorded);
    refreshAnswer = nothing as unknown as AgyUsage | null;
    const { container } = render(<AntigravityBlock />);
    await tick();
    expect(container.textContent).toContain('Gemini Models');
  });

  it('a reading still on its way when the account goes is dropped, so another account never sees the old numbers', async () => {
    let answer!: (u: AgyUsage | null) => void;
    refreshAgyUsage.mockImplementationOnce(() => new Promise((r) => { answer = r; }));
    render(<AntigravityBlock />);
    await tick();
    act(() => noteAgyUsage(null)); // main's push after a sign-out: no numbers
    await act(async () => { answer(recorded); });
    expect(getAgyUsageHeld()).toBeNull();
    expect(bars()).toHaveLength(0);
  });

  it('leaves no status listener behind: opening and closing the card adds none, or removes every one it added', async () => {
    noteAgyUsage(recorded);
    const { unmount } = render(<AntigravityBlock />);
    await tick();
    unmount();
    expect(statusListeners.filter((h) => !removed.includes(h))).toEqual([]);
  });

  it('keeps the numbers while the sign-in is only being re-checked (cannot tell), and reads again once signed in', async () => {
    noteAgyUsage(recorded);
    status = { state: 'unknown' };
    const { container } = render(<AntigravityBlock />);
    await tick();
    expect(bars()).toHaveLength(4);
    expect(refreshAgyUsage).not.toHaveBeenCalled(); // not known to be signed in: no reading asked for
    status = { state: 'signed-in' };
    fireEvent.click(screen.getByRole('button', { name: 'Check again' }));
    await tick();
    expect(bars()).toHaveLength(4);
    expect(container.textContent).toContain('Signed in with your Google account');
    expect(refreshAgyUsage).toHaveBeenCalledTimes(1);
  });

  it('signed in with no figures (no reading yet, or an older agy): no bars, like the Claude Code card without a reading', async () => {
    const { container } = render(<AntigravityBlock />);
    await tick();
    expect(container.textContent).toContain('Signed in with your Google account');
    expect(container.textContent).not.toContain('limit');
    expect(bars()).toHaveLength(0);
  });

  it.each([['signed-out'], ['not-installed']] as const)('%s: no bars and no usage read, even with old numbers held', async (state) => {
    status = { state };
    noteAgyUsage(recorded);
    const { container } = render(<AntigravityBlock />);
    await tick();
    expect(container.textContent).not.toContain('Gemini Models');
    expect(bars()).toHaveLength(0);
    expect(refreshAgyUsage).not.toHaveBeenCalled();
  });
});
