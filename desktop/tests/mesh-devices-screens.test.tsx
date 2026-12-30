// @vitest-environment jsdom
// The Devices screens (components/mesh/): every state against a scripted stand-in for window.claude.mesh. What is proved: each screen
// shows what the engine says, each button calls the engine's own method with the right arguments, "devices it added" start UNTICKED,
// a yes names the question the person saw, nothing asks for a second confirmation, and every named failure is shown in words (never a guessed cause, never "[object Object]").
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { MeshDevicesRow, MeshStaleOffer } from '../src/renderer/components/mesh/DevicesFlow';
import { takeOpenDevices, takeOpenJoin } from '../src/renderer/components/mesh/open-devices';
import { forgetDirectAsk } from '../src/renderer/components/mesh/DirectAsk';
import { clockWords } from '../src/renderer/components/mesh/mesh-words';
import { MeshNoticeGate, MeshRowGate, MeshStaleGate, forgetMeshAnswer } from '../src/renderer/components/mesh/mesh-gate';
import FloatingNotices from '../src/renderer/components/FloatingNotices';
import { getFloatingNotices, resetFloatingNotices } from '../src/renderer/state/floating-notices';
import { agoText, failureWords, holdingsText, kindLabel } from '../src/renderer/components/mesh/mesh-words';
import type { MeshAck, MeshBridge, MeshDeviceRow, MeshFailure, MeshNotice, MeshState } from '../src/shared/mesh-devices-types';
import { W } from '../src/renderer/components/mesh/mesh-words';

/** The named reason's sentence, from the screens' own table. */
const said = (reason: string, device?: string): string => (failureWords({ reason } as never, device) as { message: string }).message;

const NOW = Date.now();
const D = 86_400_000;
const dev = (id: string, name: string, platform: string, o: Partial<MeshDeviceRow> = {}): MeshDeviceRow => ({ id, name, platform, isThis: false, online: false, lastSeenMs: null, addedBy: null, pending: false, alwaysOn: false, ...o });
const DESKTOP = dev('desktop', 'Desktop', 'win32', { isThis: true });
const PHONE = dev('phone', 'Phone', 'android', { online: true, addedBy: 'Desktop' });
const LAPTOP = dev('laptop', 'Laptop', 'darwin', { lastSeenMs: NOW - 2 * D, addedBy: 'Phone' });
const HOME = dev('home', 'Home server', 'linux', { online: true, alwaysOn: true, addedBy: 'Desktop' });
const state = (devices: MeshDeviceRow[], more: Partial<MeshState> = {}): MeshState => ({ on: true, inSet: true, relay: 'ready', devices, hosting: null, joining: null, stale: null, ...more });
const CODE = 'K7M2-X9QD-4TPA-W6RB-3HN';

let current: MeshState;
const calls: Array<[string, ...unknown[]]> = [];
let answers: Partial<Record<string, unknown>> = {};
const ok: MeshAck = { ok: true };
let noticesNow: MeshNotice[] = [];
// several parts of the app listen at once: one push reaches them all, and `pushNotice` is null when none does
const listeners = new Set<() => void>();
let pushNotice: (() => void) | null = null;
const pushAll = (): void => { for (const l of listeners) l(); };
const bridge: MeshBridge = {
  state: async () => current,
  // the computer pushes the state when it changes, so no screen asks on a timer
  onStateChanged: (cb) => {
    let last = JSON.stringify(current);
    const look = setInterval(() => { const now = JSON.stringify(current); if (now !== last) { last = now; cb(current); } }, 20);
    return () => clearInterval(look);
  },
  addOpen: async () => { calls.push(['addOpen']); return (answers.addOpen as MeshAck) ?? ok; },
  addClose: async () => { calls.push(['addClose']); return ok; },
  cancelMove: async () => ok,
  addDecide: async (a, q) => { calls.push(q ? ['addDecide', a, q] : ['addDecide', a]); return (answers.addDecide as MeshAck) ?? ok; },
  join: async (c) => { calls.push(['join', c]); return (answers.join as MeshAck) ?? ok; },
  joinDecide: async (a, n) => { calls.push(n === undefined ? ['joinDecide', a] : ['joinDecide', a, n]); return ok; },
  joinCancel: async () => { calls.push(['joinCancel']); return ok; },
  removePreview: async (d) => {
    calls.push(['removePreview', d]);
    const all = current.devices ?? [];
    const device = all.find((x) => x.id === d)!;
    return { ok: true, preview: { device, added: all.filter((x) => x.addedBy === device.name) } };
  },
  remove: async (ds) => { calls.push(['remove', ds]); return (answers.remove as never) ?? { ok: true, removed: ds, pending: [] }; },
  staleAnswer: async (d, r) => { calls.push(['staleAnswer', d, r]); return ok; },
  notices: async () => noticesNow,
  ackNotices: async (keys) => { calls.push(['ackNotices', keys]); noticesNow = noticesNow.filter((n) => !n.keys.every((k) => keys.includes(k))); return ok; },
  unsent: async () => [],
  chats: async () => [], openChat: async () => ({ ok: false, reason: 'not-available' }), continueHere: async () => ({ ok: false, failure: { reason: 'error' } }), moveFacts: async () => ({ ok: false, failure: { reason: 'error' } }), moveChat: async () => ({ ok: false, failure: { reason: 'error' } }),
  onNoticesChanged: (cb) => { listeners.add(cb); pushNotice = pushAll; return () => { listeners.delete(cb); if (!listeners.size) pushNotice = null; }; },
};
beforeEach(() => { forgetMeshAnswer(); noticesNow = []; listeners.clear(); pushNotice = null; resetFloatingNotices(); calls.length = 0; answers = {}; (window as unknown as { claude: unknown }).claude = { mesh: bridge }; });
afterEach(() => { cleanup(); delete (window as unknown as { claude?: unknown }).claude; });

/** Show the row and open the popup. */
async function openDevices(): Promise<void> {
  render(<MeshDevicesRow />);
  fireEvent.click(await screen.findByText('Devices'));
  await waitFor(() => expect(screen.queryByText(/Loading devices/)).toBeNull());
}
const names = (): string[] => calls.map((c) => c[0]);

describe('the Settings row', () => {
  it('is not there at all while the Mesh switch is off', async () => {
    current = { on: false };
    render(<MeshDevicesRow />);
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByText('Devices')).toBeNull();
  });
  it('turns into "Devices couldn\'t start" when the Mesh goes down while the popup is open', async () => {
    current = state([DESKTOP], { joining: { stage: 'adding' } });
    await openDevices();
    current = { on: true, startFailed: true };
    act(() => { pushNotice?.(); });
    expect(await screen.findByText("Devices couldn't start")).toBeInTheDocument();
  });
  it('is not there when the host has no Mesh bridge (an old phone shim)', async () => {
    delete (window as unknown as { claude: { mesh?: unknown } }).claude.mesh;
    render(<MeshDevicesRow />);
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByText('Devices')).toBeNull();
  });
  it('says how many other devices there are', async () => {
    current = state([DESKTOP, PHONE, LAPTOP, HOME]);
    render(<MeshDevicesRow />);
    expect(await screen.findByText('This device and 3 others')).toBeInTheDocument();
  });
  it('says "This device only" for a set of one and "Not paired" for a device in no set', async () => {
    current = state([DESKTOP]);
    const { unmount } = render(<MeshDevicesRow />);
    expect(await screen.findByText('This device only')).toBeInTheDocument();
    unmount();
    current = state([], { inSet: false });
    render(<MeshDevicesRow />);
    expect(await screen.findByText(W.rowNone)).toBeInTheDocument();
  });
});

describe('the background-running ask after pairing a phone (design-2 S-1)', () => {
  const battery = { available: true, on: false, shown: false };
  beforeEach(() => {
    Object.assign(battery, { available: true, on: false, shown: false });
    Object.assign(bridge, {
      batteryExemptionStatus: async () => ({ available: battery.available, on: battery.on }),
      batteryAskShown: async () => ({ shown: battery.shown }),
      setBatteryAskShown: async (v: boolean) => { calls.push(['setBatteryAskShown', v]); battery.shown = v; return ok; },
      batteryExemptionRequest: async () => { calls.push(['batteryExemptionRequest']); return ok; },
    });
  });
  afterEach(() => { for (const k of ['batteryExemptionStatus', 'batteryAskShown', 'setBatteryAskShown', 'batteryExemptionRequest']) delete (bridge as unknown as Record<string, unknown>)[k]; });
  const justPaired = () => state([DESKTOP, PHONE], { joining: { stage: 'done' } });
  it('asks once right after a pairing, and Not now marks it asked without asking Android', async () => {
    current = justPaired();
    await openDevices();
    fireEvent.click(await screen.findByRole('button', { name: 'Not now' }));
    await waitFor(() => expect(calls).toContainEqual(['setBatteryAskShown', true]));
    expect(calls.some((c) => c[0] === 'batteryExemptionRequest')).toBe(false);
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Allow' })).toBeNull());
  });
  it('Allow marks it asked, opens Android\'s question, and re-reads when the app comes back: off says so plainly', async () => {
    current = justPaired();
    await openDevices();
    fireEvent.click(await screen.findByRole('button', { name: 'Allow' }));
    await waitFor(() => expect(calls).toContainEqual(['batteryExemptionRequest']));
    expect(calls).toContainEqual(['setBatteryAskShown', true]);
    document.dispatchEvent(new Event('visibilitychange'));
    expect(await screen.findByText(/Syncing may still pause/)).toBeInTheDocument();
  });
  it('Allow then back with it on: the popup is simply gone', async () => {
    current = justPaired();
    await openDevices();
    fireEvent.click(await screen.findByRole('button', { name: 'Allow' }));
    await waitFor(() => expect(calls).toContainEqual(['batteryExemptionRequest']));
    battery.on = true;
    document.dispatchEvent(new Event('visibilitychange'));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Allow' })).toBeNull());
  });
  it.each([
    ['not a phone', { available: false }],
    ['already allowed', { on: true }],
    ['already asked', { shown: true }],
  ])('is not shown when %s', async (_n, over) => {
    Object.assign(battery, over);
    current = justPaired();
    await openDevices();
    await new Promise((r) => setTimeout(r, 30)); // settle: nothing is expected to appear
    expect(screen.queryByRole('button', { name: 'Allow' })).toBeNull();
  });
  it('can be turned on later from a row under the device lists, on a phone only', async () => {
    battery.shown = true; current = state([DESKTOP, PHONE]);
    await openDevices();
    fireEvent.click(await screen.findByRole('switch', { name: 'Keep syncing when the app is closed' }));
    await waitFor(() => expect(calls).toContainEqual(['batteryExemptionRequest']));
    cleanup(); battery.available = false;
    await openDevices();
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByRole('switch', { name: 'Keep syncing when the app is closed' })).toBeNull();
  });
  it('is not shown on a plain list with no pairing just done', async () => {
    current = state([DESKTOP, PHONE]);
    await openDevices();
    await new Promise((r) => setTimeout(r, 30)); // settle: nothing is expected to appear
    expect(screen.queryByRole('button', { name: 'Allow' })).toBeNull();
  });
});

// the system's name is cached for the page's life, so the test names it through the platform module itself
let osNow = 'linux';
vi.mock('../src/renderer/platform', async (orig) => { const m = await orig<typeof import('../src/renderer/platform')>(); return { ...m, useCurrentPlatform: () => osNow }; });
describe('the same-wifi switch (design-2 S-4 / S-5)', () => {
    const set = vi.fn(async (enabled: boolean) => ({ enabled, available: true }));
  beforeEach(() => {
    osNow = 'linux'; set.mockClear();
    Object.assign(bridge, { directSet: set });
  });
  afterEach(() => { delete (bridge as unknown as Record<string, unknown>).directSet; });
  const sw = () => screen.getByRole('switch', { name: 'Connect directly on home wifi' });
  it('is hidden unless the engine says it is available', async () => {
    current = state([DESKTOP, PHONE], { direct: { enabled: true, available: false } });
    await openDevices();
    expect(screen.queryByText('Connect directly on home wifi')).toBeNull();
  });
  it('on Linux it turns on and off at once, with no window', async () => {
    current = state([DESKTOP, PHONE], { direct: { enabled: false, available: true } });
    await openDevices();
    fireEvent.click(sw());
    await waitFor(() => expect(set).toHaveBeenCalledWith(true));
    expect(screen.queryByText('Allow YouCoded on your network?')).toBeNull();
  });
  it.each(['win32', 'darwin'])('on %s, turning it ON shows the window first: Cancel leaves it off, Continue turns it on; turning OFF asks nothing', async (name) => {
    osNow = name;
    current = state([DESKTOP, PHONE], { direct: { enabled: false, available: true } });
    await openDevices();
    await new Promise((r) => setTimeout(r, 20)); // settle: the system name arrives asynchronously
    fireEvent.click(sw());
    expect(await screen.findByText('Allow YouCoded on your network?')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByText('Allow YouCoded on your network?')).toBeNull());
    expect(set).not.toHaveBeenCalled();
    fireEvent.click(sw());
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(set).toHaveBeenCalledWith(true));
    cleanup();
    set.mockClear();
    current = state([DESKTOP, PHONE], { direct: { enabled: true, available: true } });
    await openDevices();
    await new Promise((r) => setTimeout(r, 20)); // settle
    fireEvent.click(sw());
    await waitFor(() => expect(set).toHaveBeenCalledWith(false));
    expect(screen.queryByText('Allow YouCoded on your network?')).toBeNull();
  });
});

describe('the first same-wifi window (design-2 S-5, needsAsk)', () => {
  const setShown = vi.fn(async () => ({ shown: true }));
  const directSet = vi.fn(async (enabled: boolean) => ({ enabled, available: true }));
  beforeEach(() => { setShown.mockClear(); directSet.mockClear(); Object.assign(bridge, { setDirectAskShown: setShown, directSet }); });
  afterEach(() => { delete (bridge as unknown as Record<string, unknown>).setDirectAskShown; delete (bridge as unknown as Record<string, unknown>).directSet; });
  const needs = () => state([DESKTOP, PHONE], { direct: { enabled: true, available: true, needsAsk: true } });
  it('shows by itself, Continue records the answer and leaves the setting on', async () => {
    forgetDirectAsk();
    current = needs();
    render(<MeshNoticeGate />);
    expect(await screen.findByText('Allow YouCoded on your network?')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await waitFor(() => expect(setShown).toHaveBeenCalledWith(true));
    expect(directSet).not.toHaveBeenCalled();
  });
  it('Cancel records the answer and turns the setting off; and it is not shown a second time this start', async () => {
    forgetDirectAsk();
    current = needs();
    const { unmount } = render(<MeshNoticeGate />);
    fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(directSet).toHaveBeenCalledWith(false));
    expect(setShown).toHaveBeenCalledWith(true);
    unmount();
    render(<MeshNoticeGate />);
    await new Promise((r) => setTimeout(r, 30)); // settle: nothing is expected to appear a second time
    expect(screen.queryByText('Allow YouCoded on your network?')).toBeNull();
  });
  it('appears right after pairing: not while there is nothing to ask, then at the change that brings a second device', async () => {
    forgetDirectAsk();
    current = state([DESKTOP], { direct: { enabled: true, available: true } });
    render(<MeshNoticeGate />);
    await new Promise((r) => setTimeout(r, 30)); // settle: nothing is expected to appear
    expect(screen.queryByText('Allow YouCoded on your network?')).toBeNull();
    current = needs();
    act(() => pushAll());
    expect(await screen.findByText('Allow YouCoded on your network?')).toBeInTheDocument();
  });
  it('is not shown when nothing is waiting for the answer', async () => {
    forgetDirectAsk();
    current = state([DESKTOP, PHONE], { direct: { enabled: true, available: true } });
    render(<MeshNoticeGate />);
    await new Promise((r) => setTimeout(r, 30)); // settle: nothing is expected to appear
    expect(screen.queryByText('Allow YouCoded on your network?')).toBeNull();
  });
});

describe('this phone must be paired again (design-2 S-2)', () => {
  it('a red box replaces this device\'s own row, Pair again inside opens the existing join flow, and nothing shows without the flag', async () => {
    current = state([DESKTOP, PHONE], { needsRepair: true });
    await openDevices();
    expect(screen.getByText('Desktop · Unavailable - please re-pair your device.')).toBeInTheDocument();
    expect(screen.queryByText('This device · Windows computer')).toBeNull();
    expect(screen.getByTestId('repair-dot')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Pair again' }));
    expect(await screen.findByLabelText('Code')).toBeInTheDocument();
    cleanup();
    current = state([DESKTOP, PHONE]);
    await openDevices();
    expect(screen.queryByText(/Unavailable/)).toBeNull();
    expect(screen.getByText('This device · Windows computer')).toBeInTheDocument();
  });
  it('opening the app shows Pair again / Later once per start; Pair again asks Settings to open Devices', async () => {
    current = state([DESKTOP, PHONE], { needsRepair: true });
    const asked = vi.fn();
    window.addEventListener('youcoded:open-devices', asked);
    render(<><FloatingNotices /><MeshNoticeGate /></>);
    expect(await screen.findByText('Pair this phone again')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Pair again' }));
    expect(asked).toHaveBeenCalled();
    expect(takeOpenJoin()).toBe(true); // straight into pairing, not the list
    takeOpenDevices(); // the request is remembered for the next Devices row; this test answers it so later tests start clean
    await waitFor(() => expect(screen.queryByText('Pair this phone again')).toBeNull());
    window.removeEventListener('youcoded:open-devices', asked);
    cleanup();
    render(<><FloatingNotices /><MeshNoticeGate /></>);
    await new Promise((r) => setTimeout(r, 30)); // settle: nothing is expected to appear a second time
    expect(screen.queryByText('Pair this phone again')).toBeNull();
  });
});

describe('a wrong clock (design-2 S-6)', () => {
  it('the box at the top of Devices says which device and roughly how far, honestly by sign, and is gone when the gap is cleared', async () => {
    current = state([DESKTOP, PHONE, LAPTOP], { clockSkew: { peer: 'laptop', peerName: 'Laptop', seconds: -300 } });
    await openDevices();
    expect(screen.getByText("Clocks don't match")).toBeInTheDocument();
    expect(screen.getByText(/Laptop's clock is about 5 minutes behind this device's, so direct connections at home are paused\. Turn on automatic date and time on both devices\./)).toBeInTheDocument();
    cleanup();
    current = state([DESKTOP, PHONE, LAPTOP], { clockSkew: { peer: 'laptop', peerName: null, seconds: 7200 } });
    await openDevices();
    expect(screen.getByText(clockWords.line({ peerName: null, seconds: 7200 }), { exact: false })).toBeInTheDocument();
    cleanup();
    current = state([DESKTOP, PHONE, LAPTOP]);
    await openDevices();
    expect(screen.queryByText("Clocks don't match")).toBeNull();
  });
  it('the words: minutes under an hour, hours after, one is singular', () => {
    expect([clockWords.gap(-130), clockWords.gap(60 * 61), clockWords.gap(3600 * 3)]).toEqual(['about 2 minutes', 'about 1 hour', 'about 3 hours']);
  });
});

describe('how a connected device is reached (design-2 S-4)', () => {
  it('direct says "Direct local connection", relay says it goes through the YouCoded mesh relay, and no path keeps the plain Connected', async () => {
    current = state([DESKTOP, { ...PHONE, path: 'direct' }, { ...HOME, path: 'relay' }, { ...LAPTOP, path: 'offline' }]);
    await openDevices();
    expect(screen.getByText('Direct local connection · Android device')).toBeInTheDocument();
    expect(screen.getByText('Connected via YouCoded mesh relay · Linux computer')).toBeInTheDocument();
    expect(screen.getByText('Last on 2 days ago · Mac computer')).toBeInTheDocument();
    expect(screen.queryByText(/^Online/)).toBeNull();
  });
});

describe('the list (plain rows)', () => {
  it('shows this device first, then the others: online, last on, kind; Remove only on the others', async () => {
    current = state([DESKTOP, PHONE, LAPTOP, HOME]);
    await openDevices();
    expect(screen.getByText('This device · Windows computer')).toBeInTheDocument();
    expect(screen.getByText('Connected · Android device')).toBeInTheDocument();
    expect(screen.getByText('Last on 2 days ago · Mac computer')).toBeInTheDocument();
    expect(screen.getByText('Connected · Linux computer')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Remove Desktop' })).toBeNull();
    expect(screen.getAllByRole('button', { name: /^Remove / })).toHaveLength(3);
    expect(screen.getByRole('button', { name: 'Add a device' })).toBeInTheDocument();
  });
  it('an offline device never heard says Offline; one that never finished joining says so', async () => {
    current = state([DESKTOP, dev('x', 'Slate', 'android'), dev('y', 'Pad', 'android', { pending: true })]);
    await openDevices();
    expect(screen.getByText('Offline · Android device')).toBeInTheDocument();
    expect(screen.getByText('Not finished joining · Android device')).toBeInTheDocument();
  });
  it('one device: only "This device" and the Add button; no other-devices heading', async () => {
    current = state([DESKTOP]);
    await openDevices();
    expect(screen.queryByText('Paired devices')).toBeNull();
    expect(screen.getByRole('button', { name: 'Add a device' })).toBeInTheDocument();
  });
  it('a device in no set can only join', async () => {
    current = state([], { inSet: false });
    await openDevices();
    expect(screen.queryByRole('button', { name: 'Add a device' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Join an existing network' })).toBeInTheDocument();
  });
});

describe('Add a device (code and QR together)', () => {
  it('opens a code, shows it with its QR and when it stops working', async () => {
    current = state([DESKTOP, PHONE], { hosting: { stage: 'waiting', code: CODE, expiresAtMs: NOW + 4 * 60_000 } });
    await openDevices();
    fireEvent.click(screen.getByRole('button', { name: 'Add a device' }));
    expect(await screen.findByText(CODE)).toBeInTheDocument();
    expect(names()).toContain('addOpen');
    expect(screen.getByText(/Codes reset in [1-4]m\./)).toBeInTheDocument();
    expect(document.querySelector('svg[viewBox]')).not.toBeNull(); // the QR
  });
  it('a code that ran out is replaced on its own: no "stopped working", no button, the old one closed and a new one opened', async () => {
    // Destin, devices built-screens deck, R-3, 2026-12-07
    current = state([DESKTOP, PHONE], { hosting: { stage: 'waiting', code: CODE, expiresAtMs: NOW + 4 * 60_000 } });
    await openDevices();
    fireEvent.click(screen.getByRole('button', { name: 'Add a device' }));
    expect(await screen.findByText(CODE)).toBeInTheDocument();
    const NEW = 'ABCD-EFGH-JKLM-NPQR-STU';
    // the engine's clock reaches the end: it reports 'closed'; the next addOpen yields a fresh code
    answers.addOpen = ok;
    const before = names().filter((n) => n === 'addOpen').length;
    const open = bridge.addOpen;
    bridge.addOpen = async () => { current = state([DESKTOP, PHONE], { hosting: { stage: 'waiting', code: NEW, expiresAtMs: NOW + 9 * 60_000 } }); return open(); };
    current = state([DESKTOP, PHONE], { hosting: { stage: 'closed', code: '', expiresAtMs: NOW - 1000 } });
    expect(await screen.findByText(NEW)).toBeInTheDocument();
    bridge.addOpen = open;
    expect(names().filter((n) => n === 'addOpen')).toHaveLength(before + 1);
    expect(screen.queryByText(/stopped working/)).toBeNull();
    expect(screen.queryByRole('button', { name: 'Get a new code' })).toBeNull();
    expect(document.querySelector('svg[viewBox]')).not.toBeNull();
  });
  it('a failure while making the next code is shown with Try again, and nothing retries by itself', async () => {
    current = state([DESKTOP, PHONE], { hosting: { stage: 'closed', code: '', expiresAtMs: NOW - 1000 } });
    await openDevices();
    answers.addOpen = { ok: false, failure: { reason: 'relay-not-ready' } };
    fireEvent.click(screen.getByRole('button', { name: 'Add a device' }));
    expect(await screen.findByRole('button', { name: 'Try again' })).toBeInTheDocument();
    const n = names().filter((x) => x === 'addOpen').length;
    // settle: nothing more may happen (a negative check)
    await new Promise((r) => setTimeout(r, 1700));
    expect(names().filter((x) => x === 'addOpen')).toHaveLength(n);
  });
  it('a failure to make a code is named and offers Try again', async () => {
    answers.addOpen = { ok: false, failure: { reason: 'relay-not-ready' } };
    current = state([DESKTOP]);
    await openDevices();
    fireEvent.click(screen.getByRole('button', { name: 'Add a device' }));
    expect(await screen.findByText(/Connect to the internet/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });
});

describe('Join an existing network', () => {
  it('a computer with no camera opens on the typing screen; the code is sent as typed; the back arrow returns to the list', async () => {
    current = state([], { inSet: false });
    await openDevices();
    fireEvent.click(screen.getByRole('button', { name: 'Join an existing network' }));
    const box = await screen.findByLabelText('Code');
    fireEvent.change(box, { target: { value: 'K7M2-X9QD-4TPA-W6RB-3HN' } });
    fireEvent.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(calls).toContainEqual(['join', 'K7M2-X9QD-4TPA-W6RB-3HN']));
    fireEvent.click(screen.getByRole('button', { name: /back/i }));
    expect(await screen.findByRole('button', { name: 'Join an existing network' })).toBeInTheDocument();
  });
  it('a device that already has companions types the code and joins; its one confirmation is the combine question', async () => {
    current = state([DESKTOP, PHONE]);
    await openDevices();
    expect(screen.getByText('Paired devices')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Join another set of devices' }));
    fireEvent.change(await screen.findByLabelText('Code'), { target: { value: CODE } });
    fireEvent.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(calls).toContainEqual(['join', CODE]));
  });
  it('a wrong code is named under the box and the box keeps what was typed', async () => {
    answers.join = { ok: false, failure: { reason: 'bad-code' } };
    current = state([], { inSet: false });
    await openDevices();
    fireEvent.click(screen.getByRole('button', { name: 'Join an existing network' }));
    const box = await screen.findByLabelText('Code');
    fireEvent.change(box, { target: { value: 'K7QD4M' } });
    fireEvent.click(screen.getByRole('button', { name: 'Join' }));
    expect(await screen.findByText(/19 letters and digits/)).toBeInTheDocument();
    expect(screen.getByLabelText('Code')).toHaveValue('K7QD4M');
  });
  it('a pasted QR string loses its prefix', async () => {
    current = state([], { inSet: false });
    await openDevices();
    fireEvent.click(screen.getByRole('button', { name: 'Join an existing network' }));
    fireEvent.change(await screen.findByLabelText('Code'), { target: { value: `youcoded-pair:${CODE}` } });
    fireEvent.click(screen.getByRole('button', { name: 'Join' }));
    await waitFor(() => expect(calls).toContainEqual(['join', CODE]));
  });
  it('the joining device shows the number and waits; Cancel gives up', async () => {
    current = state([], { inSet: false, joining: { stage: 'number', number: '47 29' } });
    await openDevices();
    expect(screen.getByText('47 29')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Pair' })).toBeDisabled(); // no name known: the button waits under its own word
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(names()).toContain('joinCancel'));
  });
  it('shows connecting before a number exists', async () => {
    current = state([], { inSet: false, joining: { stage: 'connecting' } });
    await openDevices();
    expect(screen.getByText('Connecting to the other device')).toBeInTheDocument();
  });
  it('a failed join names what the engine said and offers Try again, which clears it', async () => {
    current = state([], { inSet: false, joining: { stage: 'failed', failure: { reason: 'wrong-code' } } });
    await openDevices();
    expect(screen.getByText(said('wrong-code'), { exact: false })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(names()).toContain('joinCancel'));
  });
  it('an unknown failure is general with Report bug, claiming no cause', async () => {
    current = state([], { inSet: false, joining: { stage: 'failed', failure: { reason: 'error' } } });
    await openDevices();
    expect(screen.getByText('Something went wrong')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Report bug' })).toBeInTheDocument();
  });
  it('two sets joining: the joiner sees both counts and what happens; Combine says yes, Cancel says no', async () => {
    const combine = { together: [{ name: 'Desktop' }, { name: 'Laptop' }], theirs: { chats: 630, projects: 9 }, mine: { chats: 212, projects: 4 } };
    current = state([DESKTOP], { joining: { stage: 'combine', number: '47 29', combine } });
    await openDevices();
    expect(calls.filter((c) => c[0] === 'joinDecide')).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Pair' })); // the number first, then what each side holds
    expect(screen.getByText('212 chats, 4 projects')).toBeInTheDocument();
    expect(screen.getByText('630 chats, 9 projects')).toBeInTheDocument();
    expect(screen.queryByText(/Together:|shows once|keeps both/)).toBeNull(); // Destin, devices built-screens deck, R-6, 2026-12-07
    fireEvent.click(screen.getByRole('button', { name: 'Combine everything' }));
    await waitFor(() => expect(calls).toContainEqual(['joinDecide', true, '47 29'])); // ONE tap, naming the number shown
    expect(screen.queryByText(/Confirm it is you/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(calls).toContainEqual(['joinDecide', false]));
  });
  // WHY (owner's decision 2026-12-22): the new device confirms the number itself, so no screen ever answers for the person.
  it('the new device shows the number and waits for this person: yes answers for that number, nothing is answered by itself', async () => {
    current = state([DESKTOP], { joining: { stage: 'confirm', number: '47 29' } });
    await openDevices();
    expect(await screen.findByLabelText('Matching number 47 29')).toBeTruthy();
    expect(calls.filter((c) => c[0] === 'joinDecide')).toEqual([]);
    fireEvent.click(screen.getByRole('button', { name: 'Pair' }));
    await waitFor(() => expect(calls).toContainEqual(['joinDecide', true, '47 29']));
  });
  it('the adding device keeps the number up while the new device is asked', async () => {
    current = state([DESKTOP], { hosting: { stage: 'waiting-agree', code: '', expiresAtMs: Date.now() + 60_000, who: { name: 'Phone', platform: 'android' }, number: '47 29' } });
    await openDevices();
    expect(await screen.findByLabelText('Matching number 47 29')).toBeTruthy();
    expect(screen.getByText('Pair this device?')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Waiting for Phone/ })).toBeDisabled();
  });
  it('a side that was not counted is asked about, never skipped', async () => {
    const combine = { together: [{ name: 'Desktop' }], theirs: { chats: 5, projects: 0 }, mine: null };
    current = state([DESKTOP], { joining: { stage: 'combine', number: '47 29', combine } });
    await openDevices();
    fireEvent.click(screen.getByRole('button', { name: 'Pair' }));
    expect(screen.getByText('Combine your devices?')).toBeInTheDocument();
    expect(calls.filter((c) => c[0] === 'joinDecide')).toHaveLength(0);
  });

});

describe('the device that is asked "Pair this device?"', () => {
  const asking = (more = {}) => state([DESKTOP, PHONE], { hosting: { stage: 'asking', code: CODE, expiresAtMs: NOW + 1e5, who: { name: 'Tablet', platform: 'android' }, number: '47 29', id: 'q1', ...more } });
  it('shows the new device\'s name and the number; Cancel (numbers do not match) says no and adds nothing', async () => {
    current = asking();
    await openDevices();
    expect(screen.getByText('Tablet')).toBeInTheDocument();
    expect(screen.getByText('47 29')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(calls).toContainEqual(['addDecide', false]));
    expect(calls).not.toContainEqual(['addDecide', true]);
  });
  it('Pair is ONE tap: the yes is sent at once, naming the pairing and the number shown, and no other screen comes first', async () => {
    current = asking();
    await openDevices();
    fireEvent.click(screen.getByRole('button', { name: 'Pair' }));
    await waitFor(() => expect(calls).toContainEqual(['addDecide', true, { id: 'q1', number: '47 29' }]));
    expect(screen.queryByText(/Confirm it is you/)).toBeNull();
    expect(calls.filter((c) => c[0] === 'addDecide')).toHaveLength(1);
  });
  it('two sets joining: Pair shows the counts first, and Combine everything is the one yes', async () => {
    const combine = { together: [{ name: 'Tablet' }, { name: 'Slate' }], theirs: { chats: 212, projects: 4 }, mine: { chats: 630, projects: 9 } };
    current = asking({ combine });
    await openDevices();
    fireEvent.click(screen.getByRole('button', { name: 'Pair' }));
    expect(await screen.findByText('630 chats, 9 projects')).toBeInTheDocument();
    expect(calls).not.toContainEqual(['addDecide', true, { id: 'q1', number: '47 29' }]);
    fireEvent.click(screen.getByRole('button', { name: 'Combine everything' }));
    await waitFor(() => expect(calls).toContainEqual(['addDecide', true, { id: 'q1', number: '47 29' }]));
    expect(calls.filter((c) => c[0] === 'addDecide')).toHaveLength(1);
  });
  it('two sets joining with nothing on either side: Pair adds at once, with no counts step', async () => {
    current = asking({ combine: { together: [{ name: 'Tablet' }], theirs: { chats: 0, projects: 0 }, mine: { chats: 0, projects: 0 } } });
    await openDevices();
    fireEvent.click(screen.getByRole('button', { name: 'Pair' }));
    await waitFor(() => expect(calls).toContainEqual(['addDecide', true, { id: 'q1', number: '47 29' }]));
    expect(screen.queryByText('Combine your devices?')).toBeNull();
  });
  it('a yes for a question that has changed is refused by the engine and said in words', async () => {
    answers.addDecide = { ok: false, failure: { reason: 'question-changed' } };
    current = asking();
    await openDevices();
    fireEvent.click(screen.getByRole('button', { name: 'Pair' }));
    expect(await screen.findByText(said('question-changed'))).toBeInTheDocument();
  });
  it('after the other person agrees, says the device was added; Done closes the invitation', async () => {
    current = state([DESKTOP, PHONE], { hosting: { stage: 'added', code: CODE, expiresAtMs: NOW + 1e5, who: { name: 'Tablet', platform: 'android' } } });
    await openDevices();
    expect(screen.getByText('Tablet was paired.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(names()).toContain('addClose'));
  });
});

describe('removing a device', () => {
  it('Remove opens a popup naming what happens; Cancel goes back; the Remove button is the one confirmation', async () => {
    current = state([DESKTOP, PHONE, LAPTOP]);
    await openDevices();
    fireEvent.click(screen.getByRole('button', { name: 'Remove Laptop' }));
    expect(await screen.findByText('Remove Laptop?')).toBeInTheDocument();
    expect(screen.getByText(/stops getting new chats/)).toBeInTheDocument();
    expect(screen.getByText(W.removeKeeps(), { exact: false })).toBeInTheDocument();
    expect(screen.queryByText(/also added these devices/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(await screen.findByRole('button', { name: 'Remove Laptop' })).toBeInTheDocument();
    expect(names()).not.toContain('remove');
    fireEvent.click(screen.getByRole('button', { name: 'Remove Laptop' }));
    await screen.findByText('Remove Laptop?');
    fireEvent.click(screen.getByRole('button', { name: 'Remove Laptop' }));
    await waitFor(() => expect(calls).toContainEqual(['remove', ['laptop']]));
    expect(screen.queryByText(/Confirm it is you/)).toBeNull();
    expect(calls.filter((c) => c[0] === 'remove')).toHaveLength(1);
  });
  it('the devices it added are listed UNTICKED with the reason; removing with none ticked removes only that device', async () => {
    current = state([DESKTOP, PHONE, LAPTOP, dev('tablet', 'Tablet', 'android', { lastSeenMs: NOW - 9 * D, addedBy: 'Phone' })]);
    await openDevices();
    fireEvent.click(screen.getByRole('button', { name: 'Remove Phone' }));
    expect(await screen.findByText('Phone also added these devices')).toBeInTheDocument();
    expect(screen.getByText(/lost or stolen/)).toBeInTheDocument();
    const boxes = screen.getAllByRole('checkbox');
    expect(boxes).toHaveLength(2);
    for (const b of boxes) expect(b).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Remove Phone' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remove Phone' }));
    await waitFor(() => expect(calls).toContainEqual(['remove', ['phone']]));
  });
  it('ticking one adds it to the same removal and to the button\'s count', async () => {
    current = state([DESKTOP, PHONE, LAPTOP, dev('tablet', 'Tablet', 'android', { addedBy: 'Phone' })]);
    await openDevices();
    fireEvent.click(screen.getByRole('button', { name: 'Remove Phone' }));
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Also remove Laptop' }));
    expect(screen.getByRole('button', { name: 'Remove 2 devices' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Remove 2 devices' }));
    await waitFor(() => expect(calls).toContainEqual(['remove', ['phone', 'laptop']]));
  });
  it('a removal the relay has not confirmed says so on the list', async () => {
    answers.remove = { ok: true, removed: [], pending: ['laptop'] };
    current = state([DESKTOP, LAPTOP]);
    await openDevices();
    fireEvent.click(screen.getByRole('button', { name: 'Remove Laptop' }));
    await screen.findByText('Remove Laptop?');
    fireEvent.click(screen.getByRole('button', { name: 'Remove Laptop' }));
    expect(await screen.findByText(W.removePending, { exact: false })).toBeInTheDocument();
  });
  it('a refused removal stays on the popup with the reason', async () => {
    answers.remove = { ok: false, failure: { reason: 'not-an-active-device' }, removed: [], pending: [], notRemoved: ['laptop'] };
    current = state([DESKTOP, LAPTOP]);
    await openDevices();
    fireEvent.click(screen.getByRole('button', { name: 'Remove Laptop' }));
    await screen.findByText('Remove Laptop?');
    fireEvent.click(screen.getByRole('button', { name: 'Remove Laptop' }));
    expect(await screen.findByText(said('not-an-active-device'), { exact: false })).toBeInTheDocument();
    expect(screen.getByText('Remove Laptop?')).toBeInTheDocument();
  });
});

describe('the 30-day popup', () => {
  const stale = { id: 'tablet', name: 'Tablet', platform: 'android', days: 34 };
  it('draws nothing while the Mesh is off or no device qualifies', async () => {
    current = { on: false };
    render(<MeshStaleOffer active />);
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByText(/Not on for/)).toBeNull();
    cleanup();
    current = state([DESKTOP]);
    render(<MeshStaleOffer active />);
    await new Promise((r) => setTimeout(r, 30));
    expect(screen.queryByText(/Not on for/)).toBeNull();
  });
  it('names the device and the days; Keep it answers "keep" and closes; nothing is removed', async () => {
    current = state([DESKTOP, dev('tablet', 'Tablet', 'android')], { stale });
    render(<MeshStaleOffer active />);
    expect(await screen.findByText('Not on for 34 days')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Keep it' }));
    await waitFor(() => expect(calls).toContainEqual(['staleAnswer', 'tablet', false]));
    expect(screen.queryByText(/Not on for/)).toBeNull();
    expect(names()).not.toContain('remove');
  });
  it('Remove Tablet is the one confirmation: one answer, no other screen', async () => {
    current = state([DESKTOP, dev('tablet', 'Tablet', 'android')], { stale });
    render(<MeshStaleOffer active />);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Tablet' }));
    await waitFor(() => expect(calls).toContainEqual(['staleAnswer', 'tablet', true]));
    expect(screen.queryByText(/Confirm it is you/)).toBeNull();
    expect(calls.filter((c) => c[0] === 'staleAnswer')).toHaveLength(1);
  });
});

describe('a removal that stops half way', () => {
  it('goes back to the list and says which devices were removed and which were not, with the failure above', async () => {
    answers.remove = { ok: false, failure: { reason: 'error' }, removed: ['phone'], pending: [], notRemoved: ['laptop'] };
    current = state([DESKTOP, PHONE, LAPTOP, dev('tablet', 'Tablet', 'android', { addedBy: 'Phone' })]);
    await openDevices();
    fireEvent.click(screen.getByRole('button', { name: 'Remove Phone' }));
    fireEvent.click(await screen.findByRole('checkbox', { name: 'Also remove Laptop' }));
    fireEvent.click(screen.getByRole('button', { name: 'Remove 2 devices' }));
    expect(await screen.findByText(W.partialRemoved(['Phone'], ['Laptop']))).toBeInTheDocument();
    expect(screen.getByText('Something went wrong')).toBeInTheDocument();
    expect(screen.queryByText('Remove Phone?')).toBeNull(); // no popup still listing a device that is gone
  });
  it('a refusal with nothing removed stays on the popup', async () => {
    answers.remove = { ok: false, failure: { reason: 'not-in-preview' }, removed: [], pending: [], notRemoved: ['laptop'] };
    current = state([DESKTOP, LAPTOP]);
    await openDevices();
    fireEvent.click(screen.getByRole('button', { name: 'Remove Laptop' }));
    await screen.findByText('Remove Laptop?');
    fireEvent.click(screen.getByRole('button', { name: 'Remove Laptop' }));
    expect(await screen.findByText(said('not-in-preview'), { exact: false })).toBeInTheDocument();
    expect(screen.getByText('Remove Laptop?')).toBeInTheDocument();
  });
});

describe('Cancel is only offered while it is true', () => {
  it('is dimmed on the joining device once it is finishing, and on the host once it has said yes; both keep the same window', async () => {
    current = state([DESKTOP], { joining: { stage: 'adding', number: '47 29', hostName: 'Laptop', network: ['Laptop', 'Phone', 'Desktop'] } });
    await openDevices();
    const sameWindow = (who: string) => {
      expect(screen.getByText('Pair this device?')).toBeInTheDocument();
      expect(screen.getByLabelText('Matching number 47 29')).toBeInTheDocument();
      expect(screen.getByText(/unify additional paired devices/)).toBeInTheDocument();
      expect(screen.getByRole('button', { name: new RegExp(`Waiting for ${who}`) })).toBeDisabled();
      expect(screen.getByRole('button', { name: 'Cancel' })).toBeDisabled();
    };
    sameWindow('Laptop');
    cleanup(); forgetMeshAnswer();
    current = state([DESKTOP, PHONE], { hosting: { stage: 'waiting-agree', code: '', expiresAtMs: NOW + 1e5, who: { name: 'Tablet', platform: 'android' }, number: '47 29', network: ['Desktop', 'Phone', 'Tablet'] } });
    await openDevices();
    sameWindow('Tablet');
  });
});

describe('an invitation left open by a reload', () => {
  it('is closed when the Devices popup opens on its list', async () => {
    current = state([DESKTOP, PHONE], { hosting: { stage: 'waiting', code: CODE, expiresAtMs: NOW + 1e5 } });
    await openDevices();
    await waitFor(() => expect(names()).toContain('addClose'));
  });
});

describe('the 30-day popup asks again later, never decides by itself', () => {
  const stale = { id: 'tablet', name: 'Tablet', platform: 'android', days: 34 };
  it('Escape means ask me later: nothing is answered, and it shows again the next time Settings opens', async () => {
    current = state([DESKTOP, dev('tablet', 'Tablet', 'android')], { stale });
    const { rerender } = render(<MeshStaleOffer active />);
    await screen.findByText('Not on for 34 days');
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: /close/i }));
    await waitFor(() => expect(screen.queryByText(/Not on for/)).toBeNull());
    expect(names()).not.toContain('staleAnswer');
    rerender(<MeshStaleOffer active={false} />);
    rerender(<MeshStaleOffer active />);
    expect(await screen.findByText('Not on for 34 days')).toBeInTheDocument();
  });
  it('is never drawn while Settings is not open', async () => {
    current = state([DESKTOP, dev('tablet', 'Tablet', 'android')], { stale });
    render(<MeshStaleOffer active={false} />);
    await new Promise((r) => setTimeout(r, 40));
    expect(screen.queryByText(/Not on for/)).toBeNull();
  });
  it('a refusal from the engine at the last moment is shown in words', async () => {
    current = state([DESKTOP, dev('tablet', 'Tablet', 'android')], { stale });
    bridge.staleAnswer = async (d, r) => { calls.push(['staleAnswer', d, r]); return { ok: false, failure: { reason: 'device-is-on' } }; };
    render(<MeshStaleOffer active />);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove Tablet' }));
    expect(await screen.findByText(said('device-is-on'))).toBeInTheDocument();
    bridge.staleAnswer = async (d, r) => { calls.push(['staleAnswer', d, r]); return ok; };
  });
});

describe('with the Mesh off, the always-loaded gates ask once and load nothing', () => {
  it('one state call for the whole session however many gates mount; no row, no popup', async () => {
    current = { on: false };
    const spy = vi.spyOn(bridge, 'state');
    render(<><MeshRowGate /><MeshStaleGate active /><MeshRowGate /></>);
    await vi.waitFor(() => expect(spy).toHaveBeenCalled());
    // settle: a second call, if one were going to be made, would have been by now
    await new Promise((r) => setTimeout(r, 50));
    expect(spy).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('Devices')).toBeNull();
    spy.mockRestore();
  });
  it('the popup gate asks nothing while Settings is closed', async () => {
    current = { on: false };
    const spy = vi.spyOn(bridge, 'state');
    render(<MeshStaleGate active={false} />);
    await new Promise((r) => setTimeout(r, 30));
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
  it('when the Mesh is on the gate shows the row (loaded on demand)', async () => {
    current = state([DESKTOP]);
    render(<MeshRowGate />);
    expect(await screen.findByText('This device only')).toBeInTheDocument();
  });
  it('App and Settings import only the gate, never the screens', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const app = fs.readFileSync(path.join(__dirname, '../src/renderer/App.tsx'), 'utf8');
    const settings = fs.readFileSync(path.join(__dirname, '../src/renderer/components/SettingsBody.tsx'), 'utf8');
    for (const src of [app, settings]) { expect(src).not.toMatch(/mesh\/DevicesFlow|mesh\/DevicesViews|mesh\/CameraScan/); expect(src).toMatch(/mesh\/mesh-gate/); }
  });
});

describe('polling', () => {
  it('never has two state requests open at once, even when an answer is slow', async () => {
    current = state([DESKTOP, PHONE]);
    let open = 0; let most = 0; let total = 0;
    const real = bridge.state;
    bridge.state = async () => { open++; total++; most = Math.max(most, open); await new Promise((r) => setTimeout(r, 2200)); open--; return current; };
    try {
      render(<MeshDevicesRow />);
      fireEvent.click(await screen.findByText('Devices', {}, { timeout: 4000 }));
      await vi.waitFor(() => expect(total).toBeGreaterThan(1), { timeout: 9000 });
      expect(most).toBe(1);
    } finally { bridge.state = real; }
  }, 20000);
});

describe('words', () => {
  it('turns times, counts and kinds into plain words', () => {
    expect(agoText(NOW - 30_000, NOW)).toBe('just now');
    expect(agoText(NOW - 2 * 3600_000, NOW)).toBe('2 hours ago');
    expect(agoText(NOW - 3 * D, NOW)).toBe('3 days ago');
    expect(agoText(NOW - 21 * D, NOW)).toBe('3 weeks ago');
    expect(holdingsText({ chats: 1, projects: 1 })).toBe('1 chat, 1 project');
    expect(holdingsText({ chats: 5, projects: null })).toBe('5 chats');
    expect(holdingsText(null)).toBe('not counted yet');
    expect(kindLabel('darwin')).toBe('Mac computer');
    expect(kindLabel('freebsd')).toBe('freebsd');
  });
  it('every named failure has words that name a cause only the engine reported; only "error" is general', () => {
    const reasons: MeshFailure['reason'][] = ['off', 'not-in-set', 'relay-not-ready', 'joining-another', 'hosting-invite', 'removed-device', 'bad-code', 'wrong-code', 'code-closed', 'busy', 'declined', 'declined-here', 'meeting-ended', 'cannot-reach', 'too-many-devices', 'same-set', 'refused-other', 'question-changed', 'not-an-active-device', 'removal-pending'];
    for (const reason of reasons) { const w = failureWords({ reason }); expect('message' in w && w.message.length > 5, reason).toBe(true); }
    expect(failureWords({ reason: 'error' })).toEqual({ general: true });
  });
});

describe('the "added by" / "removed by" notice', () => {
  const shown = (): string[] => getFloatingNotices().needsYou.map((n) => n.message);
  it('is the app\'s notice that stays until closed, says who did it, and is acknowledged only once shown', async () => {
    current = state([DESKTOP, PHONE]);
    noticesNow = [{ keys: ['laptop'], kind: 'added', names: ['Laptop'], by: 'Phone' }, { keys: ['removed:tablet'], kind: 'removed', names: ['Tablet', 'Home server'], by: 'Phone' }];
    render(<><FloatingNotices /><MeshNoticeGate /></>);
    await waitFor(() => expect(shown()).toEqual(['Laptop was paired by Phone.', 'Tablet and Home server were removed by Phone.']));
    expect(calls).toEqual([['ackNotices', ['laptop']], ['ackNotices', ['removed:tablet']]]);
    expect(noticesNow).toEqual([]);
  });
  it('tells a removed device, once, in one sentence naming the device that removed it', async () => {
    current = state([DESKTOP, PHONE]);
    noticesNow = [{ keys: ['removed:desktop'], kind: 'removed-here', names: ['Desktop'], by: 'Phone' }];
    render(<><FloatingNotices /><MeshNoticeGate /></>);
    await waitFor(() => expect(shown()).toEqual(['This device was removed from your devices by Phone.']));
    expect(calls).toEqual([['ackNotices', ['removed:desktop']]]);
  });
  it('asks again when told there may be something new, and shows each notice once', async () => {
    current = state([DESKTOP, PHONE]);
    render(<><FloatingNotices /><MeshNoticeGate /></>);
    await waitFor(() => expect(pushNotice).not.toBeNull());
    expect(shown()).toEqual([]);
    noticesNow = [{ keys: ['laptop'], kind: 'added', names: ['Laptop'], by: 'Phone' }];
    pushNotice!(); pushNotice!();
    await waitFor(() => expect(shown()).toEqual(['Laptop was paired by Phone.']));
    await waitFor(() => expect(calls.filter((c) => c[0] === 'ackNotices')).toHaveLength(1));
  });
  it('a wrong clock is a notice that stays (shown once, not again every poke), and closes itself when the gap is gone', async () => {
    current = state([DESKTOP, PHONE, LAPTOP], { clockSkew: { peer: 'laptop', peerName: 'Laptop', seconds: -300 } });
    render(<><FloatingNotices /><MeshNoticeGate /></>);
    const line = "Laptop's clock is about 5 minutes behind this device's, so direct connections at home are paused. Turn on automatic date and time on both devices.";
    await waitFor(() => expect(shown()).toEqual([line]));
    pushNotice!(); pushNotice!();
    await new Promise((r) => setTimeout(r, 30)); // settle: nothing new is expected, so there is nothing to wait for
    expect(shown()).toEqual([line]);
    current = state([DESKTOP, PHONE, LAPTOP]);
    pushNotice!();
    await waitFor(() => expect(shown()).toEqual([]));
  });
  it('draws nothing, asks for nothing and loads nothing while the Mesh is off', async () => {
    current = { on: false };
    noticesNow = [{ keys: ['laptop'], kind: 'added', names: ['Laptop'], by: 'Phone' }];
    render(<><FloatingNotices /><MeshNoticeGate /></>);
    await new Promise((r) => setTimeout(r, 30)); // settle: nothing is expected to happen
    expect(shown()).toEqual([]);
    expect(calls).toEqual([]);
    expect(pushNotice).toBeNull();
  });
  it('a notice that could not be asked for is not lost: nothing is acknowledged', async () => {
    current = state([DESKTOP, PHONE]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const orig = bridge.notices;
    bridge.notices = async () => { throw new Error('nope'); };
    render(<><FloatingNotices /><MeshNoticeGate /></>);
    await waitFor(() => expect(warn).toHaveBeenCalled());
    expect(calls).toEqual([]);
    bridge.notices = orig; warn.mockRestore();
  });
  it('the Settings row follows a change pushed while the app is open, with no reload', async () => {
    current = state([DESKTOP, PHONE]);
    render(<MeshDevicesRow />);
    expect(await screen.findByText('This device and 1 other')).toBeInTheDocument();
    current = state([DESKTOP, PHONE, LAPTOP]);
    pushNotice!();
    expect(await screen.findByText('This device and 2 others')).toBeInTheDocument();
  });
});

// Super-host, phase 1 (screens only): the approved cog-menu, confirm, tag, quiet and warn pictures.
describe('the super-host screens', () => {
  const ME = { ...DESKTOP, canBeSuperHost: true };
  const HOLDER = { ...HOME, name: 'Home computer', superHost: true };
  const cogItems = async (): Promise<string[]> => {
    fireEvent.click(await screen.findByRole('button', { name: 'This device settings' }));
    return screen.getAllByRole('menuitem').map((e) => e.textContent ?? '');
  };
  it('a computer with a second device offers Rename and Make super-host', async () => {
    current = state([ME, { ...HOME, name: 'Home computer' }]);
    await openDevices();
    expect(await cogItems()).toEqual(['Rename', 'Make super-host']);
  });
  it('a phone offers Rename only, and so does a lone computer', async () => {
    current = state([{ ...PHONE, isThis: true, canBeSuperHost: false }, LAPTOP]);
    await openDevices();
    expect(await cogItems()).toEqual(['Rename']);
    cleanup();
    current = state([ME]);
    await openDevices();
    expect(await cogItems()).toEqual(['Rename']);
  });
  it('the device holding the role offers Stop being super-host instead of Make', async () => {
    current = state([{ ...ME, superHost: true }, { ...HOME, name: 'Home computer' }]);
    await openDevices();
    expect(await cogItems()).toEqual(['Rename', 'Stop being super-host']);
  });
  it('the tag sits on the right of the card, before Remove, and the old grey "Always on" words are gone', async () => {
    current = state([ME, HOLDER]);
    await openDevices();
    const tag = screen.getByText('Super-host');
    const remove = screen.getByRole('button', { name: 'Remove Home computer' });
    expect(tag.compareDocumentPosition(remove) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(tag.parentElement).toBe(remove.parentElement);
    expect(screen.queryByText(/Always on/)).toBeNull();
  });
  it('the warning box shows at one hour unreachable and not at 59 minutes', async () => {
    const MIN = 60_000;
    current = state([ME, { ...HOLDER, online: false, unreachableMs: 59 * MIN }]);
    await openDevices();
    expect(screen.getByText(/^Not reachable since /)).toBeInTheDocument();
    expect(screen.queryByText(W.holdingBox)).toBeNull();
    cleanup();
    // with cloud caching off the server holds nothing, so the box only asks to check the super-host
    current = state([ME, { ...HOLDER, online: false, unreachableMs: 60 * MIN }], { cloudCaching: false });
    await openDevices();
    expect(screen.queryByText(W.holdingBox)).toBeNull();
    expect(screen.getByText(W.holdingCheck)).toBeInTheDocument();
    cleanup();
    current = state([ME, { ...HOLDER, online: false, unreachableMs: 60 * MIN }], { cloudCaching: true });
    await openDevices();
    expect(screen.getByText(W.holdingBox)).toBeInTheDocument();
  });
  it('the confirm names the current holder, asks nothing twice, and Make calls the stub once', async () => {
    const made = vi.fn(async () => ok);
    (bridge as { makeSuperHost?: () => Promise<MeshAck> }).makeSuperHost = made;
    try {
      current = state([ME, HOLDER]);
      await openDevices();
      await cogItems();
      fireEvent.click(screen.getByRole('menuitem', { name: 'Make super-host' }));
      expect(await screen.findByText(W.makeMove('Home computer'))).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Make super-host' }));
      await waitFor(() => expect(made).toHaveBeenCalledTimes(1));
    } finally { delete (bridge as { makeSuperHost?: unknown }).makeSuperHost; }
  });
  it('with no holder yet the confirm shows the three plain lines, and Rename sends the typed name', async () => {
    const renamed = vi.fn(async (_n: string) => ok);
    (bridge as { renameDevice?: (n: string) => Promise<MeshAck> }).renameDevice = renamed;
    try {
      current = state([ME, { ...HOME, name: 'Home computer' }]);
      await openDevices();
      await cogItems();
      fireEvent.click(screen.getByRole('menuitem', { name: 'Make super-host' }));
      expect(await screen.findByText(W.makeFirst[2])).toBeInTheDocument();
      fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
      await cogItems();
      fireEvent.click(screen.getByRole('menuitem', { name: 'Rename' }));
      fireEvent.change(await screen.findByLabelText('Name'), { target: { value: 'Study PC' } });
      fireEvent.click(screen.getByRole('button', { name: 'Save' }));
      await waitFor(() => expect(renamed).toHaveBeenCalledWith('Study PC'));
    } finally { delete (bridge as { renameDevice?: unknown }).renameDevice; }
  });
});
