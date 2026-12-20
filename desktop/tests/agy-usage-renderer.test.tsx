// @vitest-environment jsdom
// The real App with one Antigravity chat open: the plan's limits on the status bar and on the usage card, for the group the chat's model is in.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
vi.mock('@xterm/xterm', async () => (await import('./helpers/busy-app-probes')).fakeXtermModule());
vi.mock('@xterm/addon-fit', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('FitAddon'));
vi.mock('@xterm/addon-unicode11', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('Unicode11Addon'));
vi.mock('@xterm/addon-webgl', async () => (await import('./helpers/busy-app-probes')).fakeAddonModule('WebglAddon'));
import AttentionBanner from '../src/renderer/components/AttentionBanner';
import { isAppCommandInAgyChat } from '../src/renderer/state/agy-slash-commands';
import { resetAgySideForTests } from '../src/renderer/state/agy-side-store';
import { getAgyUsageHeld, resetAgyUsageHeldForTests } from '../src/renderer/state/agy-usage-held';
import { budgetCpuPerTest, CPU_BOUND_WALL_LIMIT_MS } from './helpers/cpu-budget';
import { AGY_ID, agySession, mountAgyApp } from './helpers/mount-agy-app';

// WHY warmed here: importing the whole App is a one-time cost (test-suite-hygiene), never paid inside the first test.
beforeAll(async () => { await import('../src/renderer/App'); }, 60_000);
vi.setConfig({ testTimeout: CPU_BOUND_WALL_LIMIT_MS });
budgetCpuPerTest();

const soon = new Date(Date.now() + 3.6e6).toISOString();
const win = (utilization: number) => ({ utilization, resets_at: soon });
const agyUsage = [
  { name: 'Gemini Models', models: ['Gemini 4 Neon'], five_hour: win(12), seven_day: win(34) },
  { name: 'Claude and GPT models', models: ['Claude Opus 5.5'], five_hour: win(56), seven_day: { utilization: 78, resets_at: '' } },
];
const claudeUsage = { five_hour: win(91), seven_day: win(92) };

beforeEach(() => { resetAgySideForTests(); resetAgyUsageHeldForTests(); });
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

async function mount() {
  // WHY every listener: more than one part of the app may listen, in any order.
  const sides: Array<(e: any) => void> = []; const statuses: Array<(d: any) => void> = [];
  const box = { side: (e: any) => sides.forEach((f) => f(e)), status: (d: any) => statuses.forEach((f) => f(d)), send: vi.fn().mockResolvedValue({ status: 'sent' }), refresh: vi.fn().mockResolvedValue(null) };
  await mountAgyApp({ sessions: [agySession()], beforeRender: () => {
    const on = window.claude.on;
    window.claude.on = new Proxy(on, { get: (t, k) => (k === 'agySideUpdate' ? (cb: any) => { sides.push(cb); return () => {}; } : k === 'statusData' ? (cb: any) => { statuses.push(cb); return () => {}; } : Reflect.get(t, k)) });
    const native = window.claude.native;
    window.claude.native = new Proxy(native, { get: (t, k) => (k === 'send' ? box.send : Reflect.get(t, k)) });
    const providers = window.claude.providers;
    window.claude.providers = new Proxy(providers, { get: (t, k) => (k === 'refreshAgyUsage' ? box.refresh : Reflect.get(t, k)) });
  } });
  await screen.findByPlaceholderText('Message your assistant...'); // the chat itself is open, not just the window around it
  act(() => box.status({ usage: claudeUsage, chatgptUsage: null, agyUsage }));
  return box;
}
const family = (box: { side: (e: any) => void }, name: string) => act(() => box.side({ sessionId: AGY_ID, update: { kind: 'config', family: { id: name, name }, levels: [] } }));
const chip = (label: string) => screen.queryByText(label)?.closest('button')?.textContent ?? null;
// WHY typed, not the chip: the chip opens Cloud providers now (Destin, 19 Dec; tests/agy-usage-account-card.test.tsx); /usage still posts the card.
const typeUsage = () => {
  const input = screen.getByPlaceholderText('Message your assistant...');
  fireEvent.change(input, { target: { value: '/usage' } });
  fireEvent.keyDown(input, { key: 'Enter' });
};

describe('the status bar chips', () => {
  it('follow the chat\'s model from one group to the other, and never show Claude\'s numbers', async () => {
    const box = await mount();
    expect(chip('5h:')).toBeNull(); // agy has not said which model this is: nothing, not a guess
    family(box, 'Gemini 4 Neon');
    expect(chip('5h:')).toContain('12%');
    expect(chip('7d:')).toContain('34%');
    family(box, 'Claude Opus 5.5');
    expect(chip('5h:')).toContain('56%');
    expect(chip('7d:')).toContain('78%');
    family(box, 'A model no group lists');
    expect(chip('5h:')).toBeNull();
  });

  it('a limit agy gave no reset time for shows no made-up time on the chip or the card', async () => {
    const box = await mount();
    family(box, 'Claude Opus 5.5');
    expect(chip('7d:')).toBe('7d:78%');
    typeUsage();
    await screen.findByText('Session usage');
    expect(document.body.textContent).not.toMatch(/NaN|Invalid Date/);
  });

  it('/usage posts the usage card, which names the plan and asks for newer numbers', async () => {
    const box = await mount();
    family(box, 'Gemini 4 Neon');
    typeUsage();
    expect(await screen.findByText(/Measured across your whole Antigravity plan for this group of models/)).toBeInTheDocument();
    expect(screen.queryByText(/including specialists/)).toBeNull();
    expect(box.refresh).toHaveBeenCalledTimes(1);
  });

  it('the card just opened takes the numbers it asked for; an older card keeps its own', async () => {
    const box = await mount();
    family(box, 'Gemini 4 Neon');
    const bars = () => screen.getAllByText(/^5-hour limit/).map((e) => e.parentElement!.textContent!.match(/(\d+)%/)![1]);
    typeUsage();
    await waitFor(() => expect(bars()).toEqual(['12']));
    box.refresh.mockResolvedValueOnce([{ ...agyUsage[0], five_hour: win(47) }]);
    typeUsage();
    await waitFor(() => expect(bars()).toEqual(['12', '47']));
  });

  it('a first open with nothing known yet fills in when the numbers arrive', async () => {
    const box = await mount();
    family(box, 'Gemini 4 Neon');
    act(() => box.status({ usage: claudeUsage, chatgptUsage: null, agyUsage: null }));
    box.refresh.mockResolvedValueOnce(agyUsage);
    const input = screen.getByPlaceholderText('Message your assistant...');
    fireEvent.change(input, { target: { value: '/usage' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(await screen.findByText(/^5-hour limit/)).toBeInTheDocument();
  });

  it('a limit agy did not give a number for reads Unknown, with no bar and no percentage, on the chip and the card', async () => {
    const box = await mount();
    family(box, 'Gemini 4 Neon');
    act(() => box.status({ usage: claudeUsage, chatgptUsage: null, agyUsage: [{ ...agyUsage[0], five_hour: { utilization: null, resets_at: '' } }] }));
    expect(chip('5h:')).toBe('5h:Unknown');
    typeUsage();
    const row = (await screen.findByText(/^5-hour limit/)).parentElement!;
    expect(row.textContent).toBe('5-hour limitUnknown');
    expect(screen.queryByRole('progressbar', { name: '5-hour limit' })).toBeNull();
    expect(screen.getByRole('progressbar', { name: '7-day limit' })).toBeInTheDocument();
  });
});

describe('the numbers the window holds for screens opened later', () => {
  it('every status push is kept, so Settings shows the limits without waiting for the next change; signed out clears them', async () => {
    const box = await mount();
    expect(getAgyUsageHeld()).toEqual(agyUsage);
    act(() => box.status({ usage: claudeUsage, chatgptUsage: null, agyUsage: null }));
    expect(getAgyUsageHeld()).toBeNull();
  });
});

describe('/usage in an Antigravity chat', () => {
  it('draws the card and spends nothing: it is never sent to agy, even before any number is known', async () => {
    const box = await mount();
    const input = screen.getByPlaceholderText('Message your assistant...');
    fireEvent.change(input, { target: { value: '/usage' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    expect(await screen.findByText('Session usage')).toBeInTheDocument();
    expect(box.send).not.toHaveBeenCalled();
  });

  it.each([['/usage', true], [' /COST ', true], ['/usage now', true], ['/goal x', false], ['/model', false], ['what does /usage do', false]])('%j is the app\'s own command: %s', (text, own) => {
    expect(isAppCommandInAgyChat(text)).toBe(own);
  });
});

describe('the used-up plan card', () => {
  it('offers another model and no Try again or upgrade link', async () => {
    const onSwitch = vi.fn();
    render(<AttentionBanner state="error" provider="antigravity" errorMessage="You have reached Antigravity's 5-hour limit for Gemini Models (Resets @ 6:43pm)." onSwitchProviders={onSwitch} onUpgradePlan={vi.fn()} onManageUsage={vi.fn()} onRetry={vi.fn()} />);
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(['Switch providers']);
    fireEvent.click(screen.getByRole('button'));
    await waitFor(() => expect(onSwitch).toHaveBeenCalled());
  });
});
