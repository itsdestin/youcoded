// @vitest-environment jsdom
// The Android app draws setup before its own assistant is up, and nothing pressed meanwhile is lost.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FirstRunState } from '../src/shared/first-run-types';
import { ANDROID_LOCAL_CAPABILITIES } from '../src/shared/capabilities';

vi.mock('../src/renderer/components/brand/BrandLockup', () => ({ BrandWordmark: () => null }));
vi.mock('../src/renderer/android-page', async (orig) => ({ ...(await orig<object>()), isAndroidAppPage: () => true, phoneOs: () => 'android' }));

const CHOICE = 'A plan you already pay for';
const asked = vi.fn();
let listen: (s: FirstRunState) => void = () => {};
const state = (over: Partial<FirstRunState>): FirstRunState => ({ currentStep: 'AUTHENTICATE', prerequisites: [], overallProgress: 0, statusMessage: '', authMode: 'none', authComplete: false, ...over });
let answer: FirstRunState | null = null;
let startAuth = vi.fn();
let cancelAuth = vi.fn();

async function load() {
  vi.resetModules();
  const [{ RemoteGate }, { default: FirstRunView }, backend] = await Promise.all([
    import('../src/renderer/remote-gate'), import('../src/renderer/components/FirstRunView'), import('../src/renderer/phone-backend'),
  ]);
  let setState: (s: string) => void = () => {};
  const shim = {
    installShim: vi.fn(), connect: vi.fn(async () => ''), onConnectionStateChange: (cb: (s: string) => void) => { setState = cb; },
    retryLocalBridge: vi.fn(), retryLocalBridgeNow: vi.fn(), startSavedKeySignIn: vi.fn(() => false), retrySavedKeyNow: vi.fn(), stopSavedKeySignIn: vi.fn(),
    onCredentialRefused: vi.fn(), connectToHost: vi.fn(async () => {}), disconnectFromHost: vi.fn(async () => {}),
  };
  render(<RemoteGate isAndroid loadShim={async () => shim as any} renderApp={() => <FirstRunView onComplete={() => {}} />} />);
  await act(async () => {});
  return { shim, connected: async () => { await act(async () => { setState('connected'); }); await act(async () => {}); }, backend: (s: unknown) => act(() => backend.setPhoneBackend(s)) };
}

beforeEach(() => {
  history.replaceState(null, '', '/?setup=1');
  (window as any).__PLATFORM__ = 'android';
  startAuth = vi.fn(); cancelAuth = vi.fn(); answer = state({}); asked.mockReset();
  (window as any).YouCodedHost = { invoke: (_id: string, type: string) => asked(type) };
  (window as any).claude = {
    capabilities: ANDROID_LOCAL_CAPABILITIES, chatgpt: { supported: true }, off: () => {}, shell: { openExternal: vi.fn() },
    firstRun: { getState: async () => answer, onStateChanged: (cb: any) => { listen = cb; return cb; }, startAuth, cancelAuth, retry: vi.fn() },
  };
});
afterEach(() => { cleanup(); history.replaceState(null, '', '/'); delete (window as any).claude; delete (window as any).YouCodedHost; delete (window as any).__PLATFORM__; delete (window as any).__ycBootReady; });

describe('setup on a phone whose assistant is still starting', () => {
  it('shows the sign-in choices at once and lets the logo go', async () => {
    await load();
    expect(screen.getByText(CHOICE)).toBeTruthy();
    expect(screen.queryByText(/Starting YouCoded/)).toBeNull();
    expect((window as any).__ycBootReady).toBe(true);
  });

  it('knocks only once the app says the assistant is up, and at once after a restart', async () => {
    const f = await load();
    expect(f.shim.connect).not.toHaveBeenCalled();
    expect(f.shim.retryLocalBridgeNow).not.toHaveBeenCalled();
    f.backend({ state: 'ready' });
    expect(f.shim.retryLocalBridgeNow).toHaveBeenCalledTimes(1);
    f.backend({ state: 'starting', percent: null });
    f.backend({ state: 'ready' });
    expect(f.shim.retryLocalBridgeNow).toHaveBeenCalledTimes(2);
  });

  it('a login pressed early waits through the hand-over and the tool check, then starts by itself, once', async () => {
    answer = state({ currentStep: 'DETECT_PREREQUISITES' });
    const f = await load();
    fireEvent.click(screen.getByText(CHOICE));
    fireEvent.click(screen.getByText('Log in with Claude'));
    expect(screen.getByText('Getting ready to sign in…')).toBeTruthy();
    await f.connected();
    expect(screen.getByText('Getting ready to sign in…')).toBeTruthy();
    expect(startAuth).not.toHaveBeenCalled();
    await act(async () => listen(state({})));
    expect(startAuth).toHaveBeenCalledTimes(1);
    expect(startAuth).toHaveBeenCalledWith('oauth');
    // The choices never flash back between the press and the sign-in.
    expect(screen.getByText('Getting ready to sign in…')).toBeTruthy();
    await act(async () => listen(state({ authMode: 'oauth' })));
    expect(screen.getByText(/please sign in to Claude Code/)).toBeTruthy();
  });

  it('Cancel goes back to the opened choice and nothing starts later', async () => {
    const f = await load();
    fireEvent.click(screen.getByText(CHOICE));
    fireEvent.click(screen.getByText('Log in with Claude'));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.getByText('Log in with Claude')).toBeTruthy();
    await f.connected();
    expect(startAuth).not.toHaveBeenCalled();
    // Still the page that was open, not the list.
    expect(screen.getByText('Log in with Claude')).toBeTruthy();
  });

  it('an API key page asked for early opens once it can work', async () => {
    const f = await load();
    fireEvent.click(screen.getByText('Pay as you go'));
    fireEvent.click(screen.getByText('Use an API key'));
    expect(screen.queryByLabelText('API key')).toBeNull();
    await f.connected();
    expect(screen.getByLabelText('API key')).toBeTruthy();
  });

  it('a full phone says so where the choices were, and Try again starts over', async () => {
    const f = await load();
    f.backend({ state: 'failed', outOfSpace: true, detail: 'ENOSPC' });
    expect(screen.getByText('Your phone is out of storage space.')).toBeTruthy();
    expect(screen.queryByText(CHOICE)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(asked).toHaveBeenCalledWith('android:retry-backend');
    f.backend({ state: 'starting', percent: 0 });
    expect(screen.getByText(CHOICE)).toBeTruthy();
  });

  it('any other failure keeps its details and Report bug', async () => {
    const f = await load();
    f.backend({ state: 'failed', outOfSpace: false, detail: 'Cannot find module x' });
    fireEvent.click(screen.getByText('Show details'));
    expect(screen.getByText('Cannot find module x')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Report bug' }));
    expect(asked).toHaveBeenCalledWith('android:show-start-failure');
  });
});
