// @vitest-environment jsdom
// The Settings list each kind of screen gets: which rows, in what order, with what second line.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup, act, screen, fireEvent } from '@testing-library/react';
import SettingsPanel from '../src/renderer/components/SettingsPanel';
import { AccountProvider } from '../src/renderer/state/account-context';
import { EscCloseProvider } from '../src/renderer/hooks/use-esc-close';
import { queueBrowserStorage } from './helpers/queue-browser-storage';
import {
  DESKTOP_WINDOW_CAPABILITIES, ANDROID_LOCAL_CAPABILITIES, IOS_LOCAL_CAPABILITIES, REMOTE_SCREEN_CAPABILITIES,
  type Capabilities,
} from '../src/shared/capabilities';

// The phone's tab bar is its own screen part and needs the whole app around it.
vi.mock('../src/renderer/components/header/phone-place-nav', () => ({ PhonePlaceFoot: () => null }));

interface Device { platform: 'electron' | 'android' | 'browser'; capabilities: Capabilities; window?: boolean; touch?: boolean; narrow?: boolean }

const quiet = (): any => new Proxy(() => Promise.resolve(undefined), { get: (_t, k) => (k === 'then' ? undefined : quiet()), apply: () => Promise.resolve(undefined) });

function claude(d: Device) {
  const base: Record<string, any> = {
    capabilities: d.capabilities,
    native: { supported: false },
    social: { onPresenceEvent: () => () => {} },
    account: { signedIn: async () => false, user: async () => null },
    defaults: { get: async () => ({ skipPermissions: false, model: 'sonnet', projectFolder: '' }) },
    android: { getAbout: async () => ({ version: '9.9.9', build: '7' }), getPairedDevices: async () => ({ devices: [] }) },
    remote: {
      getConfig: async () => ({ enabled: false, port: 9900, hasPassword: false, clientCount: 0, keepAwakeHours: 0 }),
      devices: { list: async () => [] }, getStatus: async () => null, detectTailscale: async () => ({ installed: false }),
    },
    on: new Proxy({}, { get: () => () => () => {} }),
    off: () => {},
    syncSpaces: { onEvent: () => () => {} },
    performance: { get: async () => ({ preferPowerSaving: false, appliedAtLaunch: false, multiGpuDetected: true, gpuList: ['a', 'b'] }) },
    buddy: { getStatus: async () => ({ dismissed: false }), onStatusChanged: () => () => {} },
    ...(d.window ? { window: {} } : {}),
  };
  return new Proxy(base, { get: (o, k) => (k in o ? o[k as string] : k === 'window' ? undefined : quiet()) });
}

beforeEach(() => {
  Object.defineProperty(window, 'localStorage', { value: queueBrowserStorage(), configurable: true });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); delete (window as any).claude; delete (window as any).__PLATFORM__; });

async function open(d: Device) {
  (window as any).__PLATFORM__ = d.platform;
  (window as any).matchMedia = (q: string) => ({ matches: (!!d.touch && q.includes('pointer: coarse')) || (!!d.narrow && q.includes('639.98px')), media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  (window as any).claude = claude(d);
  const r = render(
    <EscCloseProvider><AccountProvider pollIntervalMs={100000}><SettingsPanel open onClose={() => {}} onSendInput={() => {}} onShowMeAround={() => {}} /></AccountProvider></EscCloseProvider>,
  );
  await act(async () => { await new Promise((res) => setTimeout(res, 20)); });
  return r;
}

/** Row titles in order: the first line of every row button under the drawer's scroll body. */
function rowTitles(container: HTMLElement): string[] {
  const body = container.querySelector('.settings-drawer-scroll')!;
  const names = ['Sign in', 'Assistant settings', 'Appearance', 'Buddy floater', 'Notifications', 'Performance', 'Backup & sync', 'Remote access', 'Connect to Desktop', 'Import chats', 'Help & feedback', 'Keyboard shortcuts', 'Donate', 'About'];
  const found: { name: string; el: Element }[] = [];
  for (const name of names) {
    const el = Array.from(body.querySelectorAll('*')).find((e) => e.children.length === 0 && e.textContent?.trim().startsWith(name));
    if (el) found.push({ name, el });
  }
  found.sort((a, b) => (a.el.compareDocumentPosition(b.el) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1));
  return found.map((f) => f.name);
}
const text = (container: HTMLElement) => container.querySelector('.settings-drawer-scroll')!.textContent!;

const TOP = ['Sign in', 'Assistant settings', 'Appearance'];
const END = ['Donate', 'About'];

const CASES: [string, Device, string[]][] = [
  ['the computer', { platform: 'electron', capabilities: DESKTOP_WINDOW_CAPABILITIES, window: true },
    [...TOP, 'Buddy floater', 'Notifications', 'Performance', 'Backup & sync', 'Remote access', 'Import chats', 'Help & feedback', 'Keyboard shortcuts', ...END]],
  ['an Android phone', { platform: 'android', capabilities: ANDROID_LOCAL_CAPABILITIES, touch: true },
    [...TOP, 'Performance', 'Backup & sync', 'Connect to Desktop', 'Help & feedback', ...END]],
  ['an iPhone', { platform: 'android', capabilities: IOS_LOCAL_CAPABILITIES, touch: true },
    [...TOP, 'Performance', 'Connect to Desktop', 'Help & feedback', ...END]],
  ['an Android phone paired to a computer', { platform: 'android', capabilities: REMOTE_SCREEN_CAPABILITIES, touch: true },
    [...TOP, 'Performance', 'Backup & sync', 'Connect to Desktop', 'Help & feedback', ...END]],
  ['a phone browser', { platform: 'browser', capabilities: REMOTE_SCREEN_CAPABILITIES, touch: true },
    [...TOP, 'Notifications', 'Performance', 'Backup & sync', 'Remote access', 'Help & feedback', ...END]],
  ['a computer browser', { platform: 'browser', capabilities: REMOTE_SCREEN_CAPABILITIES },
    [...TOP, 'Notifications', 'Performance', 'Backup & sync', 'Remote access', 'Help & feedback', 'Keyboard shortcuts', ...END]],
];

describe.each(CASES)('Settings on %s', (_name, device, rows) => {
  it('lists its rows in order, with its own help line and version', async () => {
    const { container } = await open(device);
    expect(rowTitles(container)).toEqual(rows);
    const phone = device.platform === 'android';
    expect(text(container)).toContain(phone ? 'Feedback, contributing' : 'Tour, tips, feedback, contributing');
    expect(text(container)).toContain('Support YouCoded development');
    if (phone) expect(text(container)).toContain('9.9.9');
  });

  it('opens Help and About', async () => {
    await open(device);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /Help & feedback/ })); });
    expect(screen.getByRole('dialog')).toBeTruthy();
    // The tour is offered on a computer and in a browser, not in the phone app.
    expect(!!screen.queryByText(/Show me around/)).toBe(device.platform !== 'android');
    cleanup();
    await open(device);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: /^About/ })); });
    expect(screen.getByRole('dialog')).toBeTruthy();
  });
});

describe('Settings drawer edges', () => {
  const css = readFileSync(join(__dirname, '../src/renderer/components/SettingsDrawer.css'), 'utf8').replace(/\r\n/g, '\n');
  const computer = CASES[0][1];

  it.each([
    ['computer', false, ['px-4', 'py-3'], 'text-base font-medium text-fg'],
    ['phone layout', true, ['min-h-12', 'px-3', 'py-2'], 'text-xl font-semibold text-fg truncate'],
  ])('%s: the header uses the tapered divider class, no full-width border, and its title size', async (_n, narrow, classes, title) => {
    const { container } = await open(narrow ? { ...computer, narrow: true } : computer);
    const header = container.querySelector('.settings-drawer-header')!;
    for (const c of classes) expect(header.classList.contains(c)).toBe(true);
    expect(header.classList.contains('border-b')).toBe(false);
    expect(screen.getByRole('heading', { name: 'Settings' }).className).toBe(title);
  });

  it('draws that divider in the drawer stylesheet', () => {
    expect(css).toMatch(/\.settings-drawer-header::after\s*\{[^}]*left:\s*16px;[^}]*right:\s*16px;[^}]*linear-gradient\(to right, transparent, var\(--edge-card\) 8%, var\(--edge-card\) 92%, transparent\)/);
  });

  // The body is a .scroll-mask like every other scroll area, so the content itself fades and the drawer's own
  // background shows through; no private copy of the mask, and no unfaded strip at the sides.
  it('fades scroll content with the app\'s one fade', async () => {
    const { container } = await open(computer);
    expect(container.querySelector('.settings-drawer-scroll')!.classList.contains('scroll-mask')).toBe(true);
    expect(css).not.toMatch(/mask-image/);
  });
});

// Card #142(a): a popup opened from Help comes back to Help when it closes.
describe('Help & feedback stays open under the popups it opens', () => {
  const computer: Device = { platform: 'electron', capabilities: DESKTOP_WINDOW_CAPABILITIES, window: true };
  const help = () => screen.queryByRole('dialog', { name: 'Help & feedback' });

  it.each([
    ['Report a bug or request a feature', 'Submit a ticket'],
    ['Contribute to YouCoded', 'Contribute to YouCoded'],
  ])('%s', async (row, popup) => {
    await open(computer);
    fireEvent.click(screen.getByText('Help & feedback'));
    fireEvent.click(screen.getByText(row));
    expect(screen.getByRole('heading', { name: popup })).toBeTruthy();
    expect(help()).toBeTruthy();
    // One press closes only the popup on top.
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('dialog', { name: popup === 'Submit a ticket' ? popup : '-' })).toBeNull();
    expect(help()).toBeTruthy();
  });
});
