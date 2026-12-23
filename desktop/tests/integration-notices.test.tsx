// @vitest-environment jsdom
// The marketplace's "Couldn't connect <name>." notices (real failures and no false alarms), and how setup is started.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup, act, screen, fireEvent } from '@testing-library/react';

// The stats provider fetches over HTTP; keep its input fixed (same technique as MarketplaceScreen.test.tsx).
const statsState = vi.hoisted(() => ({ value: { loading: false, plugins: {}, themes: {}, error: null as string | null, refresh: () => {}, applyThumbs: () => {}, ensureLoaded: () => {} } }));
vi.mock('../src/renderer/state/marketplace-stats-context', () => {
  const stats = statsState.value;
  return { MarketplaceStatsProvider: ({ children }: { children: React.ReactNode }) => children, useMarketplaceStats: () => stats };
});

import MarketplaceScreen from '../src/renderer/components/marketplace/MarketplaceScreen';
import { MarketplaceProvider } from '../src/renderer/state/marketplace-context';
import { AccountProvider } from '../src/renderer/state/account-context';
import { SkillProvider } from '../src/renderer/state/skill-context';
import { ArtifactProvider } from '../src/renderer/state/ArtifactContext';
import { initialArtifactState } from '../src/renderer/state/artifact-tracker';
import { installFiringIntersectionObserver } from './helpers/firing-intersection-observer';
import { APP_NOTICE_EVENT } from '../src/renderer/utils/announce';

const toasts = () => { const got: string[] = []; const on = (e: Event) => got.push((e as CustomEvent).detail.message); window.addEventListener(APP_NOTICE_EVENT, on); return { got, off: () => window.removeEventListener(APP_NOTICE_EVENT, on) }; };
let t: ReturnType<typeof toasts>;
const ask = vi.fn();
const unsupported = Object.assign(new Error('remote-unsupported: integrations:connect'), { code: 'REMOTE_UNSUPPORTED' });
// settle: for negative assertions, let any late toast arrive first.
const settle = () => act(async () => { await new Promise((r) => setTimeout(r, 30)); });

const gmail = (state: Record<string, unknown>, setup: Record<string, unknown> = {}) => ({
  slug: 'gmail', displayName: 'Gmail', tagline: 'Your mail', description: 'Mail', status: 'available', iconUrl: '', platforms: [],
  setup, state,
});

function claude(over: { connect?: any; install?: any; create?: any; state?: Record<string, unknown>; setup?: Record<string, unknown> } = {}) {
  const list = vi.fn().mockResolvedValue([gmail(over.state ?? { installed: true, connected: false }, over.setup)]);
  (window as any).claude = {
    skills: {
      listMarketplace: vi.fn().mockResolvedValue([]), list: vi.fn().mockResolvedValue([]), getFavorites: vi.fn().mockResolvedValue([]),
      getFeatured: vi.fn().mockResolvedValue({ hero: [], rails: [] }), getChips: vi.fn().mockResolvedValue([]), getCuratedDefaults: vi.fn().mockResolvedValue([]),
      setChips: vi.fn(), setOverride: vi.fn(), install: vi.fn(), uninstall: vi.fn(), update: vi.fn(), setFavorite: vi.fn(),
    },
    marketplace: { getPackages: vi.fn().mockResolvedValue({}) },
    account: { signedIn: vi.fn().mockResolvedValue(false), user: vi.fn().mockResolvedValue(null), start: vi.fn(), poll: vi.fn(), signOut: vi.fn() },
    marketplaceApi: { install: vi.fn().mockResolvedValue({ ok: true }) },
    theme: { list: vi.fn().mockResolvedValue([]), marketplace: { list: vi.fn().mockResolvedValue([]), install: vi.fn(), uninstall: vi.fn(), update: vi.fn() } },
    appearance: { getFavoriteThemes: vi.fn().mockResolvedValue([]) },
    integrations: {
      list,
      connect: over.connect ?? vi.fn().mockResolvedValue({}),
      install: over.install ?? vi.fn().mockResolvedValue({}),
      uninstall: vi.fn().mockResolvedValue({}),
    },
    session: { create: over.create ?? vi.fn().mockResolvedValue({ id: 's1' }) },
  };
  return list;
}

async function openGmail() {
  await act(async () => {
    render(
      <AccountProvider pollIntervalMs={10}><SkillProvider><MarketplaceProvider>
        <ArtifactProvider value={{ state: initialArtifactState, dispatch: () => {} }}>
          <MarketplaceScreen onExit={() => {}} settingsOpen={false} onToggleSettings={() => {}} onAskAssistant={ask} />
        </ArtifactProvider>
      </MarketplaceProvider></SkillProvider></AccountProvider>,
    );
  });
  const card = await vi.waitFor(() => { const c = document.querySelector('[data-marketplace-card="gmail"]'); expect(c).not.toBeNull(); return c as HTMLElement; });
  fireEvent.click(card);
}

beforeEach(() => {
  ask.mockClear();
  t = toasts();
  (window as any).matchMedia = (q: string) => ({ matches: false /* wide viewport declared: the integration rail renders */, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  installFiringIntersectionObserver();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { t.off(); cleanup(); delete (window as any).claude; vi.restoreAllMocks(); });

describe('Connect on an integration page', () => {
  it('a rejected connect says "Couldn\'t connect Gmail."', async () => {
    claude({ connect: vi.fn().mockRejectedValue(new Error('oauth broke')) });
    await openGmail();
    fireEvent.click(await screen.findByRole('button', { name: 'Connect' }));
    await vi.waitFor(() => expect(t.got).toEqual(["Couldn't connect Gmail."]));
  });
  it('an answer carrying an error says the same', async () => {
    claude({ connect: vi.fn().mockResolvedValue({ error: 'denied' }) });
    await openGmail();
    fireEvent.click(await screen.findByRole('button', { name: 'Connect' }));
    await vi.waitFor(() => expect(t.got).toEqual(["Couldn't connect Gmail."]));
  });
  it('a connect that works says nothing', async () => {
    const connect = vi.fn().mockResolvedValue({});
    const list = claude({ connect });
    await openGmail();
    fireEvent.click(await screen.findByRole('button', { name: 'Connect' }));
    await vi.waitFor(() => expect(connect).toHaveBeenCalledWith('gmail'));
    await vi.waitFor(() => expect(list.mock.calls.length).toBeGreaterThanOrEqual(2)); // the page re-read the list afterwards
    await settle();
    expect(t.got).toEqual([]);
  });
  it('an "unsupported here" rejection says nothing', async () => {
    const connect = vi.fn().mockRejectedValue(unsupported);
    claude({ connect });
    await openGmail();
    fireEvent.click(await screen.findByRole('button', { name: 'Connect' }));
    await vi.waitFor(() => expect(connect).toHaveBeenCalled());
    await settle();
    expect(t.got).toEqual([]);
  });
});

describe('finishing an integration\'s setup', () => {
  // The command goes into the ordinary new-chat dialog, unsent: the person's own model, never a fixed one.
  // "send it", not "press Enter": on a phone Enter does not send.
  const setup = expect.objectContaining({ title: 'Set up Gmail', initialInput: '/setup-gmail', subtitle: 'Pick which model runs the setup. The command waits in the message box until you send it.' });
  const chatSetup = { postInstallCommand: '/setup-gmail' };
  it('after an install there is one "Finish setup", which asks for that chat and creates none itself', async () => {
    const create = vi.fn();
    const connect = vi.fn().mockResolvedValue(chatSetup);
    const list = claude({ setup: chatSetup, state: { installed: false, connected: false }, install: vi.fn().mockResolvedValue(chatSetup), connect, create });
    await openGmail();
    list.mockResolvedValue([gmail({ installed: true, connected: false }, chatSetup)]);
    fireEvent.click(await screen.findByRole('button', { name: 'Install' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Finish setup' }));
    await vi.waitFor(() => expect(ask).toHaveBeenCalledWith(setup));
    for (const gone of ['Open new setup session', 'Connect', 'Copy', 'Dismiss']) expect(screen.queryByRole('button', { name: gone })).toBeNull();
    expect(create).not.toHaveBeenCalled();
  });
  it('says once that setup finishes in a chat: in the Setup list before, beside the button after', async () => {
    const list = claude({ setup: chatSetup, state: { installed: false, connected: false }, install: vi.fn().mockResolvedValue(chatSetup) });
    await openGmail();
    expect(screen.getByText('Your assistant finishes setup in a chat')).toBeInTheDocument();
    list.mockResolvedValue([gmail({ installed: true, connected: false }, chatSetup)]);
    fireEvent.click(screen.getByRole('button', { name: 'Install' }));
    expect(await screen.findByText(/Finish setup opens a chat/)).toBeInTheDocument();
    expect(screen.queryByText('Your assistant finishes setup in a chat')).toBeNull();
  });
  // The new-chat box can be closed without using it.
  it('the button stays after the chat was asked for', async () => {
    claude({ setup: chatSetup, connect: vi.fn().mockResolvedValue(chatSetup) });
    await openGmail();
    fireEvent.click(await screen.findByRole('button', { name: 'Finish setup' }));
    await vi.waitFor(() => expect(ask).toHaveBeenCalledWith(setup));
    expect(screen.getByRole('button', { name: 'Finish setup' })).toBeInTheDocument();
  });
});

describe('Uninstall on an integration page', () => {
  it.each([false, true])('asks first, and Cancel backs out (connected: %s)', async (connected) => {
    claude({ state: { installed: true, connected } });
    const uninstall = (window as any).claude.integrations.uninstall;
    const press = async (name: string) => { fireEvent.click(await screen.findByRole('button', { name })); await settle(); };
    await openGmail();
    await press('Uninstall');
    expect(screen.getByText(/Uninstall "Gmail"\?/)).toBeInTheDocument();
    await press('Cancel');
    expect(screen.queryByText(/Uninstall "Gmail"\?/)).toBeNull();
    expect(uninstall).not.toHaveBeenCalled();
    await press('Uninstall');
    await press('Uninstall');
    await vi.waitFor(() => expect(uninstall).toHaveBeenCalledWith('gmail'));
  });
});
