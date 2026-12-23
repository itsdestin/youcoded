// @vitest-environment jsdom
// Settings → Remote access, driven through the real Settings panel: what it reads, what setup does and what it says.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup, act, screen, fireEvent, within } from '@testing-library/react';
import SettingsPanel from '../src/renderer/components/SettingsPanel';
import { renderSetupProgress } from '../src/renderer/components/remote-access-setup';
import { AccountProvider } from '../src/renderer/state/account-context';
import { queueBrowserStorage } from './helpers/queue-browser-storage';
import { DESKTOP_WINDOW_CAPABILITIES } from '../src/shared/capabilities';
import { PAGES } from '../src/renderer/components/assistant-settings/pages';

// The phone's tab bar is its own screen part and needs the whole app around it.
vi.mock('../src/renderer/components/header/phone-place-nav', () => ({ PhonePlaceFoot: () => null }));

const quiet = (): any => new Proxy(() => Promise.resolve(undefined), { get: (_t, k) => (k === 'then' ? undefined : quiet()), apply: () => Promise.resolve(undefined) });
const address = 'http://100.64.0.70:9900';
const signedOut: Record<string, unknown> = { installed: true, connected: false, state: 'signed-out', ip: null, hostname: null, url: null };
const running: Record<string, unknown> = { installed: true, connected: true, state: 'running', ip: '100.64.0.70', hostname: 'home-laptop', url: address };

function claude(remote: Record<string, any> = {}, defaults?: Record<string, any>) {
  const fake = {
    capabilities: DESKTOP_WINDOW_CAPABILITIES,
    native: { supported: false },
    social: { onPresenceEvent: () => () => {} },
    account: { signedIn: async () => false, user: async () => null },
    defaults: { get: vi.fn(async () => ({ skipPermissions: false, model: 'sonnet', projectFolder: '', ...defaults })), set: vi.fn(async () => ({})) },
    remote: {
      getConfig: vi.fn(async () => ({ enabled: true, port: 9900, hasPassword: true, clientCount: 0, keepAwakeHours: 0 })),
      devices: { list: vi.fn(async () => []) },
      getStatus: vi.fn(async () => ({ state: 'listening', port: 9900 })),
      detectTailscale: vi.fn(async () => signedOut),
      authTailscale: vi.fn(async () => ({})),
      installTailscale: vi.fn(async () => ({ success: true })),
      onStatus: () => () => {},
      ...remote,
    },
    on: new Proxy({}, { get: () => () => () => {} }),
    off: () => {},
    syncSpaces: { onEvent: () => () => {} },
    buddy: { getStatus: async () => ({ dismissed: false }), onStatusChanged: () => () => {} },
    providers: { list: async () => [], catalog: async () => [] },
    models: { installed: async () => [], curated: async () => [], onDownloadProgress: () => () => {} },
    folders: { list: async () => [] },
    tts: { onEvent: () => () => {}, status: async () => undefined },
    search: { list: async () => [] },
    engine: { onStatus: () => () => {} },
  };
  (window as any).claude = new Proxy(fake, { get: (o: any, k: string) => (k in o ? o[k] : k === 'window' ? undefined : quiet()) });
  return fake;
}

beforeEach(() => {
  Object.defineProperty(window, 'localStorage', { value: queueBrowserStorage(), configurable: true });
  (window as any).matchMedia = (q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  (window as any).__PLATFORM__ = 'electron';
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.useFakeTimers({ shouldAdvanceTime: true });
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); delete (window as any).claude; delete (window as any).__PLATFORM__; });

const panel = () => (
  <AccountProvider pollIntervalMs={100000}><SettingsPanel open onClose={() => {}} onSendInput={() => {}} /></AccountProvider>
);
const tick = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
const click = (name: RegExp | string) => act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
async function openRemote() {
  render(panel());
  await tick(400); // the reads wait for the slide-in
  await click(/^Remote access/);
}

describe('where the app cannot install Tailscale itself', () => {
  const missing: Record<string, unknown> = { installed: false, connected: false, state: 'not-installed', ip: null, hostname: null, url: null, canInstall: false };

  it('offers the download page and Check again, never Install, and carries on once it is there', async () => {
    const detectTailscale = vi.fn(async () => missing);
    const openExternal = vi.fn(async () => {});
    const fake = claude({ detectTailscale });
    (fake as any).shell = { openExternal };
    await openRemote();
    await click('Set up');
    expect(screen.queryByRole('button', { name: 'Install' })).toBeNull();
    await click('Download Tailscale');
    expect(openExternal).toHaveBeenCalledWith('https://tailscale.com/download');
    await click('Check again'); // still not there
    await tick(10);
    screen.getByRole('button', { name: 'Download Tailscale' });
    // A way back out, or the box stays until Settings is closed.
    await click('Cancel');
    expect(screen.queryByRole('button', { name: 'Download Tailscale' })).toBeNull();
    await click('Set up');
    detectTailscale.mockImplementation(async () => signedOut);
    await click('Check again');
    await tick(10);
    expect(fake.remote.authTailscale).toHaveBeenCalled();
    expect(fake.remote.installTailscale).not.toHaveBeenCalled();
  });
});

describe('Install Tailscale further down, with devices already paired', () => {
  it('asks where it can be seen', async () => {
    const missing: Record<string, unknown> = { installed: false, connected: false, state: 'not-installed', ip: null, hostname: null, url: null };
    const scrolled = vi.fn();
    Element.prototype.scrollIntoView = scrolled;
    claude({
      detectTailscale: vi.fn(async () => missing),
      devices: { list: vi.fn(async () => [{ id: 'p', name: 'My phone', online: false, createdAt: 0, lastSeenAt: 0 }]) },
    });
    await openRemote();
    await click('Install Tailscale');
    screen.getByRole('button', { name: 'Install' });
    screen.getByRole('button', { name: 'Cancel' });
    expect(scrolled).toHaveBeenCalled();
    delete (Element.prototype as any).scrollIntoView;
  });
});

describe('setup checks this computer at the end', () => {
  it('signs in without the install question, then reports what the server says', async () => {
    const detectTailscale = vi.fn(async () => running).mockResolvedValueOnce(signedOut).mockResolvedValueOnce(signedOut);
    const fake = claude({ detectTailscale });
    await openRemote();
    await click('Sign in');
    await tick(10);
    expect(fake.remote.authTailscale).toHaveBeenCalled();
    expect(fake.remote.installTailscale).not.toHaveBeenCalled();
    expect(fake.remote.getStatus.mock.calls.length).toBeGreaterThan(1);
    expect(screen.getByText(`This computer is ready for connections at ${address}.`)).toBeTruthy();
    // It stays, and the ready-state button does not paint over the answer.
    await tick(5000);
    expect(screen.getByText(`This computer is ready for connections at ${address}.`)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Set up remote access' })).toBeNull();
  });

  it('installs, signs in and checks when Tailscale is missing', async () => {
    const missing: Record<string, unknown> = { installed: false, connected: false, state: 'not-installed', ip: null, hostname: null, url: null };
    const detectTailscale = vi.fn(async () => running).mockResolvedValueOnce(missing).mockResolvedValueOnce(missing);
    const fake = claude({ detectTailscale });
    await openRemote();
    await click('Set up');
    await click('Install');
    await tick(10);
    expect(fake.remote.installTailscale).toHaveBeenCalled();
    expect(fake.remote.authTailscale).toHaveBeenCalled();
    expect(screen.getByText(`This computer is ready for connections at ${address}.`)).toBeTruthy();
  });

  it('waits for the browser sign-in to finish instead of saying "not signed in" at once', async () => {
    let done = false;
    const fake = claude({
      detectTailscale: vi.fn(async () => (done ? running : signedOut)),
      authTailscale: vi.fn(async () => ({ url: 'https://login.tailscale.com/a/abc' })),
    });
    await openRemote();
    await click('Sign in');
    await tick(5000);
    screen.getByText('Waiting for Tailscale sign-in…');
    expect(screen.queryByText(/not signed in yet/)).toBeNull();
    done = true;
    await tick(5000);
    expect(screen.getByText(`This computer is ready for connections at ${address}.`)).toBeTruthy();
    expect(fake.remote.authTailscale).toHaveBeenCalledTimes(1);
  });

  it('Cancel stops waiting for the sign-in', async () => {
    const fake = claude({ authTailscale: vi.fn(async () => ({ url: 'https://login.tailscale.com/a/abc' })) });
    await openRemote();
    await click('Sign in');
    await tick(10);
    await click('Cancel');
    const asked = fake.remote.detectTailscale.mock.calls.length;
    await tick(10_000);
    expect(fake.remote.detectTailscale.mock.calls.length).toBe(asked);
  });

  it('Cancel while the sign-in link is still being fetched is obeyed', async () => {
    let answer: (v: unknown) => void = () => {};
    const fake = claude({ authTailscale: vi.fn(() => new Promise((r) => { answer = r; })) });
    await openRemote();
    await click('Sign in');
    await tick(10);
    await click('Cancel');
    const asked = fake.remote.detectTailscale.mock.calls.length;
    await act(async () => { answer({ url: 'https://login.tailscale.com/a/abc' }); });
    await tick(10_000);
    expect(fake.remote.detectTailscale.mock.calls.length).toBe(asked);
    expect(screen.queryByText('Waiting for Tailscale sign-in…')).toBeNull();
  });

  it('reads Tailscale again when the popup is reopened, so a finished sign-in shows', async () => {
    let done = false;
    claude({ detectTailscale: vi.fn(async () => (done ? running : signedOut)) });
    await openRemote();
    screen.getByText(/not signed in yet/);
    done = true;
    await click('Close Remote access');
    await tick(500);
    await click(/^Remote access/);
    await tick(10);
    expect(screen.queryByText(/not signed in yet/)).toBeNull();
  });

  it('a refused sign-in is shown, not walked past', async () => {
    const fake = claude({ authTailscale: vi.fn(async () => ({ error: 'login refused' })) });
    await openRemote();
    await click('Sign in');
    await tick(10);
    expect(screen.getByText('login refused')).toBeTruthy();
    expect(screen.queryByText(/ready for connections/)).toBeNull();
    expect(fake.remote.getStatus).toHaveBeenCalledTimes(1);
  });
});

describe('the light and the reason follow the listener, not the switch', () => {
  const failed = (reason?: string) => ({ getStatus: vi.fn(async () => ({ state: 'failed', port: 9900, reason })), detectTailscale: vi.fn(async () => running) });

  it('says Not running, in words a person can act on, when the port never bound', async () => {
    claude(failed('listen EADDRINUSE: address already in use'));
    await openRemote();
    expect(screen.getByText(/Not running: Another program on this computer is already using that address.*EADDRINUSE/)).toBeTruthy();
    expect(screen.queryByText(/^Connected · Tailscale/)).toBeNull();
  });

  it('passes an unknown reason through and invents none', async () => {
    claude(failed('something odd'));
    await openRemote();
    expect(screen.getByText('Not running: something odd')).toBeTruthy();
    cleanup();
    claude(failed());
    await openRemote();
    expect(screen.getByText('Not running.')).toBeTruthy();
  });
});

describe('saved defaults do not wait for the network check', () => {
  it('Permissions shows the saved switch while Tailscale detection has not answered', async () => {
    claude({ detectTailscale: vi.fn(() => new Promise(() => {})) }, { skipPermissions: true });
    render(panel());
    await tick(400);
    await click(/Assistant settings/);
    await click(/Permissions/);
    await tick(10);
    expect((screen.getByRole('switch', { name: 'Enable skip permissions mode?' }) as HTMLInputElement).getAttribute('aria-checked')).toBe('true');
  });
});

describe('the phone app honours "take me to" requests', () => {
  it.each([['providersAutoOpen', 'cloud'], ['assistantPageAutoOpen', 'specialists']] as const)('%s opens the %s page and is marked handled', async (which, page) => {
    claude();
    // Both pages exist only where the assistant runs natively.
    (window as any).claude.native = { supported: true };
    (window as any).__PLATFORM__ = 'android';
    const handled = vi.fn();
    const handlers = which === 'providersAutoOpen' ? { onProvidersAutoOpenHandled: handled } : { onAssistantPageAutoOpenHandled: handled };
    render(<AccountProvider pollIntervalMs={100000}><SettingsPanel open onClose={() => {}} onSendInput={() => {}} {...{ [which]: which === 'providersAutoOpen' ? true : page }} {...handlers} /></AccountProvider>);
    await tick(400);
    expect(handled).toHaveBeenCalled();
    // The open page is the one its list marks as current; the label comes from the page list, so rewording is free.
    const list = screen.getByRole('navigation');
    expect(within(list).getByRole('button', { current: 'page' }).textContent).toBe(PAGES.find((p) => p.id === page)!.label);
  });
});

describe('a switched-off server has no QR code to scan', () => {
  // The fake server: listening only once it has been asked to switch on.
  function server(start: { enabled: boolean; fails?: string }) {
    let enabled = start.enabled;
    let state = 'stopped';
    return {
      getConfig: vi.fn(async () => ({ enabled, port: 9900, hasPassword: true, clientCount: 0, keepAwakeHours: 0 })),
      getStatus: vi.fn(async () => ({ state, port: 9900, reason: state === 'failed' ? start.fails : undefined })),
      setConfig: vi.fn(async (u: { enabled?: boolean }) => {
        if (u.enabled && !start.fails) { enabled = true; state = 'listening'; }
        if (u.enabled && start.fails) { state = 'failed'; return { enabled, error: start.fails }; }
        return { enabled };
      }),
      detectTailscale: vi.fn(async () => running),
    };
  }
  const qr = () => screen.queryByText('Then scan to connect:');

  it('the button says it turns remote access on, does so, and only then shows the code', async () => {
    const fake = claude(server({ enabled: false }));
    await openRemote();
    expect(screen.queryByRole('button', { name: 'Set up remote access' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Add device/ })).toBeNull();
    await click('Turn on and show QR code');
    await tick(10);
    expect((fake.remote as any).setConfig).toHaveBeenCalledWith({ enabled: true });
    expect(qr()).toBeTruthy();
  });

  it('shows why, and no code, when the server cannot start', async () => {
    claude(server({ enabled: false, fails: 'port is busy' }));
    await openRemote();
    await click('Turn on and show QR code');
    await tick(10);
    expect(qr()).toBeNull();
    // Once: a second copy of the same red box sat a few lines above the first.
    expect(screen.getAllByText(/port is busy/)).toHaveLength(1);
  });

  it('signing in with the server off leads to that button, not to an error with an unknown cause', async () => {
    const detectTailscale = vi.fn(async () => running).mockResolvedValueOnce(signedOut).mockResolvedValueOnce(signedOut);
    claude({ ...server({ enabled: false }), detectTailscale });
    await openRemote();
    await click('Sign in');
    await tick(10);
    screen.getByRole('button', { name: 'Turn on and show QR code' });
    expect(screen.queryByText(/isn't listening yet/)).toBeNull();
  });

  it('a switched-on server that never bound is started at the end of setup', async () => {
    const detectTailscale = vi.fn(async () => running).mockResolvedValueOnce(signedOut).mockResolvedValueOnce(signedOut);
    const fake = claude({ ...server({ enabled: true }), detectTailscale });
    await openRemote();
    await click('Sign in');
    await tick(10);
    expect((fake.remote as any).setConfig).toHaveBeenCalledWith({ enabled: true });
    expect(screen.getByText(`This computer is ready for connections at ${address}.`)).toBeTruthy();
  });
});

describe('switched on but never started', () => {
  // The switch reads On, so the button must not offer to "turn on".
  it('offers the QR code, starts the server when pressed, and says why once when it cannot', async () => {
    let asked = 0;
    claude({
      getConfig: vi.fn(async () => ({ enabled: true, port: 9900, hasPassword: true, clientCount: 0, keepAwakeHours: 0 })),
      getStatus: vi.fn(async () => ({ state: 'failed', reason: 'port is busy', port: 9900 })),
      setConfig: vi.fn(async () => { asked += 1; return { enabled: true, error: 'port is busy' }; }),
      detectTailscale: vi.fn(async () => running),
    });
    await openRemote();
    expect(screen.queryByRole('button', { name: /Turn on/ })).toBeNull();
    expect(screen.getAllByText(/port is busy/)).toHaveLength(1);
    await click('Show QR code');
    await tick(10);
    expect(asked).toBe(1);
    expect(screen.queryByText('Then scan to connect:')).toBeNull();
  });
});

describe('Diagnose on a failed setup', () => {
  it('asks the bug report to diagnose Remote access, and names no model', () => {
    const report = vi.fn();
    const noop = () => {};
    render(<>{renderSetupProgress('error', '', null, noop, report, noop, noop, { details: 'TypeError: x' })}</>);
    expect(screen.queryByText(/Claude/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /Diagnose/ }));
    expect(report).toHaveBeenCalledWith({ surface: 'Remote access', error: 'TypeError: x', diagnose: true });
  });
});

describe('when the settings cannot be read', () => {
  // A weak link from a phone browser must not make the panel claim remote access is off.
  it('says so with Try again, and never says Disabled', async () => {
    const getConfig = vi.fn()
      .mockRejectedValueOnce(new Error('timed out'))
      .mockResolvedValue({ enabled: true, port: 9900, hasPassword: true, clientCount: 0, keepAwakeHours: 0 });
    claude({ getConfig, detectTailscale: vi.fn(async () => running) });
    await openRemote();
    expect(screen.queryByText('Disabled')).toBeNull();
    expect(screen.getByText('Couldn’t read the remote access settings.')).toBeTruthy();
    await click('Try again');
    expect(screen.queryByText('Couldn’t read the remote access settings.')).toBeNull();
    expect(screen.getByRole('switch', { name: 'Remote access on' }).getAttribute('aria-checked')).toBe('true');
  });
});
