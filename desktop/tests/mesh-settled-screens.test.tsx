// @vitest-environment jsdom
// The screens of mesh deck rounds 3 to 5. What is proved is behaviour: each screen appears only when the engine's field says so, the buttons call the
// engine with the right arguments, and nothing is drawn from a missing field.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

const signIn = vi.hoisted(() => vi.fn());
vi.mock('../src/renderer/components/SessionPreviewPane', () => ({ default: ({ version }: { version?: string }) => <div>copy {version}</div> }));
vi.mock('../src/renderer/state/provider-sign-in-store', async (orig) => ({ ...(await orig<object>()), startSignIn: signIn }));

import { MeshDevicesRow } from '../src/renderer/components/mesh/DevicesFlow';
import DeviceNotices from '../src/renderer/components/mesh/DeviceNotices';
import { StuckStrip } from '../src/renderer/components/mesh/StuckStrip';
import { SecondVersion } from '../src/renderer/components/mesh/SecondVersion';
import { versionWords } from '../src/renderer/components/mesh/mesh-words';
import { syncDotFor } from '../src/renderer/components/sync-dot-state';
import type { MeshBridge, MeshDeviceRow, MeshNotice, MeshState } from '../src/shared/mesh-devices-types';

const dev = (id: string, name: string, o: Partial<MeshDeviceRow> = {}): MeshDeviceRow => ({ id, name, platform: 'linux', isThis: false, online: true, lastSeenMs: null, addedBy: null, pending: false, alwaysOn: false, ...o });
const two = [dev('me', 'Desktop', { isThis: true }), dev('lap', 'Laptop')];
const state = (more: Partial<MeshState> = {}): MeshState => ({ on: true, inSet: true, relay: 'ready', devices: two, hosting: null, joining: null, stale: null, ...more });
let current: MeshState;
let notices: MeshNotice[] = [];
const calls: unknown[][] = [];
const bridge = {
  state: async () => current,
  setCloudCaching: async (on: boolean) => { calls.push(['cache', on]); current = { ...current, cloudCaching: on }; return { ok: true as const }; },
  setKeepOldChats: async (on: boolean) => { calls.push(['old', on]); return { ok: true as const }; },
  moveChat: async (req: unknown) => { calls.push(['move', req]); return { ok: true as const, chatId: 'c' }; },
  notices: async () => notices,
  ackNotices: async (keys: string[]) => { calls.push(['ack', keys]); notices = []; return { ok: true as const }; },
} as unknown as MeshBridge;
beforeEach(() => { calls.length = 0; notices = []; signIn.mockClear(); (window as unknown as { claude: unknown }).claude = { mesh: bridge }; });
afterEach(() => { cleanup(); delete (window as unknown as { claude?: unknown }).claude; delete (window as unknown as { __PLATFORM__?: string }).__PLATFORM__; });

async function openDevices(): Promise<void> {
  render(<MeshDevicesRow />);
  fireEvent.click(await screen.findByText('Devices'));
  await waitFor(() => expect(screen.queryByText(/Loading devices/)).toBeNull());
}

describe('the two switches on Devices', () => {
  it('draws neither without its field', async () => {
    current = state();
    await openDevices();
    expect(screen.queryByRole('switch', { name: /cloud caching|old chats/i })).toBeNull();
  });
  it('each shows the engine\'s value and asks for the opposite', async () => {
    current = state({ cloudCaching: true, keepOldChats: false });
    await openDevices();
    const cache = screen.getByRole('switch', { name: /cloud caching/i });
    expect(cache).toHaveAttribute('aria-checked', 'true');
    fireEvent.click(cache);
    await waitFor(() => expect(calls).toContainEqual(['cache', false]));
    await waitFor(() => expect(screen.getByRole('switch', { name: /cloud caching/i })).toHaveAttribute('aria-checked', 'false'));
    fireEvent.click(screen.getByRole('switch', { name: /old chats/i }));
    await waitFor(() => expect(calls).toContainEqual(['old', true]));
  });
  it('the old-chats line gives the stored size, and no size at all with nothing stored', async () => {
    current = state({ keepOldChats: true });
    await openDevices();
    expect(screen.queryByText(/Uses about/)).toBeNull();
    cleanup();
    current = state({ keepOldChats: true, keepOldChatsBytes: 240_000_000 });
    await openDevices();
    expect(screen.getByText(/Uses about 240 MB\./)).toBeInTheDocument();
  });
  it('a phone never gets the old-chats switch', async () => {
    (window as unknown as { __PLATFORM__?: string }).__PLATFORM__ = 'android';
    current = state({ cloudCaching: true, keepOldChats: false });
    await openDevices();
    expect(screen.getByRole('switch', { name: /cloud caching/i })).toBeInTheDocument();
    expect(screen.queryByRole('switch', { name: /old chats/i })).toBeNull();
  });
});

describe('the window on a device that followed a join', () => {
  it('lists the names and records them only once it is closed', async () => {
    current = state();
    notices = [{ keys: ['followed:x', 'lap'], kind: 'followed', names: ['Laptop', 'Tablet'], by: 'Laptop' }];
    render(<DeviceNotices />);
    expect(await screen.findByText('Tablet')).toBeInTheDocument();
    expect(calls.filter((c) => c[0] === 'ack')).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(calls).toContainEqual(['ack', ['followed:x', 'lap']]));
    expect(screen.queryByText('Tablet')).toBeNull();
  });
});

describe('pair again', () => {
  it('asks only when the engine gives a cause, and opens the join flow', async () => {
    current = state();
    const { RepairAsk } = await import('../src/renderer/components/mesh/RepairAsk');
    const first = render(<RepairAsk />);
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByRole('dialog')).toBeNull();
    first.unmount();
    current = state({ pairAgain: 'away' });
    render(<RepairAsk />);
    expect(await screen.findByRole('dialog')).toHaveTextContent('90 days');
    fireEvent.click(screen.getByRole('button', { name: 'Pair again' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
});

describe('the strip for a chat that moved here and cannot run', () => {
  const from = { id: 'lap', name: 'Laptop' };
  it('signed out: Send back moves it to where it came from; Sign in starts the sign-in', async () => {
    render(<StuckStrip sessionId="s1" stuck={{ kind: 'signed-out', chatId: 'claude-code:x', from }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
    expect(signIn).toHaveBeenCalledWith('claude');
    fireEvent.click(screen.getByRole('button', { name: 'Send back to Laptop' }));
    await waitFor(() => expect(calls).toContainEqual(['move', { chatId: 'claude-code:x', to: 'lap' }]));
  });
  it('with nowhere to send it back, offers no Send back', () => {
    render(<StuckStrip sessionId="s1" stuck={{ kind: 'signed-out', chatId: 'claude-code:x' }} />);
    expect(screen.queryByRole('button', { name: /Send back/ })).toBeNull();
  });
  it('an unexplained failure is an alert with the real detail and Report bug', () => {
    render(<StuckStrip sessionId="s1" stuck={{ kind: 'failed', chatId: 'claude-code:x', from, detail: 'exit code 7' }} />);
    fireEvent.click(screen.getByText('Details'));
    expect(screen.getByRole('alert')).toHaveTextContent('exit code 7');
    expect(screen.getByRole('button', { name: 'Report bug' })).toBeInTheDocument();
  });
});

describe('the "Sync is turned off" mark', () => {
  const status = { enabled: false, spaces: [{ id: 'p', root: '/a' }], recentEvents: [] } as never;
  it('is not said of a paired device\'s project that never left it, and is for a device on its own', () => {
    expect(syncDotFor('/a', status)?.label).toMatch(/turned off/);
    expect(syncDotFor('/a', { ...(status as object), meshPaired: true } as never)?.label).toBe('Only on this device');
  });
});

describe('the other versions of a chat', () => {
  const versions = [{ version: 'bb', deviceName: 'Desktop' }, { version: 'cc', deviceName: 'Phone' }];
  const draw = (n: number) => render(<SecondVersion versions={versions.slice(0, n)} chatId="claude-code:x" provider="claude" id="x" title="t" name="t" />);
  const open = () => fireEvent.click(screen.getByRole('button', { name: /of t$/ }));
  const withMethods = () => Object.assign(window.claude.mesh!, {
    resumeSecondVersion: async (c: string, v: string) => { calls.push(['resume', c, v]); return { ok: true as const }; },
    deleteSecondVersion: async (c: string, v: string) => { calls.push(['delete', c, v]); return { ok: true as const }; },
  });
  beforeEach(() => { (window as unknown as { claude: unknown }).claude = { mesh: { ...bridge } }; });

  it('words the popup for one version or for several', () => {
    draw(1); open();
    expect(screen.getByRole('dialog', { name: versionWords.title })).toHaveTextContent(versionWords.popup);
    cleanup(); draw(2); open();
    expect(screen.getByRole('dialog', { name: versionWords.titleSeveral })).toHaveTextContent(versionWords.popupSeveral);
  });
  it('offers only reading when the host can neither resume nor delete', () => {
    draw(1); open();
    expect(screen.queryByRole('button', { name: versionWords.resume })).toBeNull();
    expect(screen.queryByRole('button', { name: versionWords.remove })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: versionWords.read }));
    expect(screen.getByText('copy bb')).toBeInTheDocument();
  });
  it('deletes only after the confirm window, and the version leaves the list', async () => {
    withMethods(); draw(2); open();
    const phone = () => screen.getByRole('group', { name: 'Phone' });
    fireEvent.click(within(phone()).getByRole('button', { name: versionWords.remove }));
    expect(calls).toEqual([]);
    fireEvent.click(screen.getAllByRole('button', { name: versionWords.remove }).at(-1)!);
    await waitFor(() => expect(calls).toEqual([['delete', 'claude-code:x', 'cc']]));
    await waitFor(() => expect(screen.queryByRole('group', { name: 'Phone' })).toBeNull());
  });
  it('resumes from the read view, and the button goes when no version is left', async () => {
    withMethods(); draw(1); open();
    fireEvent.click(screen.getByRole('button', { name: versionWords.read }));
    fireEvent.click(screen.getByRole('button', { name: versionWords.resume }));
    await waitFor(() => expect(calls).toEqual([['resume', 'claude-code:x', 'bb']]));
    await waitFor(() => expect(screen.queryByRole('button', { name: /of t$/ })).toBeNull());
  });
});
