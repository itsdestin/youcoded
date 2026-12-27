// @vitest-environment jsdom
// A chat that runs on another device (Mesh watching; owner's watching deck W-1..W-9 and chats-3 O-2): the status-bar device chip and the thin strip above the message box.
// What is proved: the chip sits directly right of the model chip and says the right device (a chat running here reads this device; an off device reads "Phone (offline)"),
// shows only once this device is paired with another and is the button that opens the device menu; the strip says one short line per state the engine reports, "Continue here" runs the
// engine's takeover with the standard busy strip and the standard error box with Try again, nothing shows when everything is normal, and with the Mesh off nothing
// is drawn, nothing is asked and the new code is only ever loaded lazily.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render as rtlRender, screen, waitFor, within } from '@testing-library/react';
import type { ReactElement } from 'react';
import '@testing-library/jest-dom/vitest';
import StatusBar from '../src/renderer/components/StatusBar';
import { MeshWatchStripGate, forgetMeshAnswer } from '../src/renderer/components/mesh/mesh-gate';
import { applyWatchState, resetWatchStates } from '../src/renderer/state/watch-state';
import { noteNotSent, resetNotSent } from '../src/renderer/state/watch-not-sent';
import { noteEnded, noteStarted } from '../src/renderer/state/chat-draft';
import { resetReach } from '../src/renderer/components/mesh/reach';
import { makeStoreWrapper } from './helpers/chat-store-harness';
import type { MeshContinueResult, MeshDeviceRow, MeshState } from '../src/shared/mesh-devices-types';
import { watchWords, failureWords } from '../src/renderer/components/mesh/mesh-words';

/** The named reason's sentence, from the screens' own table. */
const said = (reason: string, device?: string): string => (failureWords({ reason } as never, device) as { message: string }).message;

const dev = (id: string, name: string, o: Partial<MeshDeviceRow> = {}): MeshDeviceRow => ({ id, name, platform: 'linux', isThis: false, online: true, lastSeenMs: null, addedBy: null, pending: false, alwaysOn: false, ...o });
const DESKTOP = dev('desktop', 'Desktop', { isThis: true, online: false });
const PHONE = dev('phone', 'Phone');
const LAPTOP = dev('laptop', 'Laptop', { online: false });
const on = (devices: MeshDeviceRow[], more: Partial<MeshState> = {}): MeshState => ({ on: true, inSet: true, relay: 'ready', devices, hosting: null, joining: null, stale: null, ...more });

let mesh: MeshState;
let continueHere: (v: string) => Promise<MeshContinueResult>;
let moveFacts: () => Promise<unknown> = async () => ({ ok: true, facts: { chatId: 'c1', targetName: 'Desktop', chatIsHere: false, projectNotShared: false, targetRefuses: null, replyRunning: false, runtime: 'claude-code' } });
const asked: string[] = [];
const TARGET = { projectSlug: '-home-me-proj', projectPath: '/home/me/proj', provider: 'claude' as const, model: 'claude-opus-4-5' };
const placed: MeshContinueResult = { ok: true, sessionId: 'resumed-id', resume: TARGET };
// What App.tsx does with the resume request: answer whether the local chat started. A test sets `resumeStarts` to false to play a resume that failed.
let resumeStarts = true;
const resumeRequests: Array<Record<string, unknown>> = [];
const onResumeRequest = (e: Event) => { const d = (e as CustomEvent).detail; resumeRequests.push(d); d.onResult(resumeStarts); };
const SID = 's1';
const render = (ui: ReactElement) => rtlRender(ui, { wrapper: makeStoreWrapper([SID]).wrapper });
const statusData = { usage: null, updateStatus: null, announcement: null, contextPercent: null, gitBranch: null, sessionStats: null, syncWarnings: [] } as never;
const watch = (state: string, hostDevice = 'phone') => act(() => { applyWatchState({ sessionId: SID, hostDevice, version: 'ab12', state }); });

beforeEach(() => {
  forgetMeshAnswer(); resetReach(); resetWatchStates(); resetNotSent(); asked.length = 0; resumeRequests.length = 0; resumeStarts = true; window.addEventListener('youcoded:resume-here', onResumeRequest);
  mesh = on([DESKTOP, PHONE, LAPTOP]);
  moveFacts = async () => ({ ok: true, facts: { chatId: 'c1', targetName: 'Desktop', chatIsHere: false, projectNotShared: false, targetRefuses: null, replyRunning: false, runtime: 'claude-code' } });
  continueHere = async (v) => { asked.push(v); return placed; };
  (window as any).localStorage = { _s: {} as Record<string, string>, getItem(k: string) { return this._s[k] ?? null; }, setItem(k: string, v: string) { this._s[k] = v; }, removeItem(k: string) { delete this._s[k]; } };
  (window as any).claude = {
    tags: { list: async () => [] }, session: { getMeta: async () => ({}) }, on: { tagsChanged: () => () => {}, sessionMetaChanged: () => () => {} },
    mesh: { state: async () => mesh, continueHere: (r: { version?: string }) => continueHere(r.version ?? ''), moveFacts: () => moveFacts() },
  };
});
afterEach(() => { window.removeEventListener('youcoded:resume-here', onResumeRequest); cleanup(); vi.useRealTimers(); });

describe('the device chip in the status bar', () => {
  const bar = () => render(<StatusBar statusData={statusData} provider="claude" sessionId={SID} model={{ kind: 'native', modelId: 'm1', label: 'Model One' } as never} />);

  it('sits directly to the right of the model chip, and a chat running here reads This computer', async () => {
    bar();
    const chip = await screen.findByText('This computer');
    const model = screen.getByText('Model One');
    // the very next chip after the model chip in the row (nothing between them)
    const modelChip = model.closest('[data-model-chip]')!;
    // (the chip is the trigger of the shared Menu, whose wrapper is what sits in the row)
    expect(modelChip.nextElementSibling).toBe(chip.closest('[data-device-chip]')!.parentElement);
  });
  it('names no device for a tab whose chat moved away (it must not read This computer)', async () => {
    bar();
    await screen.findByText('This computer');
    act(() => { noteEnded(SID); });
    expect(screen.queryByText('This computer')).not.toBeInTheDocument();
    act(() => { noteStarted(SID); });
    expect(screen.getByText('This computer')).toBeInTheDocument();
  });
  it('names the device a watched chat runs on', async () => {
    watch('live');
    bar();
    expect(await screen.findByText('Phone')).toBeInTheDocument();
  });
  it('an off device reads just its name: the bar above the box already says it is offline', async () => {
    watch('host-offline');
    bar();
    expect(await screen.findByText('Phone')).toBeInTheDocument();
    expect(screen.queryByText('Phone (offline)')).toBeNull();
  });
  it('is a button that opens the menu of devices (watching deck 2, T-3)', async () => {
    bar();
    const chip = (await screen.findByText('This computer')).closest('[data-device-chip]')!;
    expect(chip.tagName).toBe('BUTTON');
    expect(chip.getAttribute('aria-haspopup')).toBe('menu');
  });
  it('is hidden while this device is paired with nobody (one device, or the others have not finished joining)', async () => {
    mesh = on([DESKTOP]);
    const { container, unmount } = bar();
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    expect(container.querySelector('[data-device-chip]')).toBeNull();
    unmount();
    forgetMeshAnswer();
    mesh = on([DESKTOP, dev('tablet', 'Tablet', { pending: true })]);
    const second = bar();
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    expect(second.container.querySelector('[data-device-chip]')).toBeNull();
  });
  it('is hidden, and nothing is asked, while the Mesh is off', async () => {
    mesh = { on: false };
    const state = vi.fn(async () => mesh);
    (window as any).claude.mesh = { state };
    const { container } = bar();
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    expect(container.querySelector('[data-device-chip]')).toBeNull();
    expect(state).toHaveBeenCalledTimes(1); // only the one cheap "is it on" question
  });
  it('is hidden when the host has no Mesh bridge at all', async () => {
    delete (window as any).claude.mesh;
    const { container } = bar();
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    expect(container.querySelector('[data-device-chip]')).toBeNull();
  });
});

describe('the strip above the message box', () => {
  const strip = () => render(<MeshWatchStripGate sessionId={SID} />);
  const none = async (c: HTMLElement) => { await act(async () => { await new Promise((r) => setTimeout(r, 30)); }); expect(c.querySelector('[data-watch-strip]')).toBeNull(); };

  it('shows nothing for a chat this device runs itself, and for a chat that is live', async () => {
    const a = strip(); await none(a.container); a.unmount();
    watch('live');
    const b = strip(); await none(b.container);
  });
  it('shows nothing while the Mesh is off, even for a watched chat', async () => {
    mesh = { on: false }; watch('host-offline');
    const { container } = strip(); await none(container);
  });
  it('a device that is off while you read the chat: "Laptop is offline." and Continue here', async () => {
    watch('host-offline', 'laptop');
    strip();
    expect(await screen.findByText('Laptop is offline.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Continue here' })).toBeInTheDocument();
  });
  it('is the app\'s thin status strip: a dot, one line, the button at the right (no second line)', async () => {
    watch('host-offline', 'laptop');
    const { container } = strip();
    await screen.findByText('Laptop is offline.');
    const s = container.querySelector('.status-strip')!;
    expect(s).toBeTruthy();
    expect(s.querySelector('.rounded-full')).toBeTruthy();
    expect(s.querySelectorAll('button')).toHaveLength(1);
    expect(s.querySelector('.text-3xs')).toBeNull(); // no quieter second line
  });
  it('a message that could not be sent: "Not sent. Phone went offline." and Continue here', async () => {
    watch('host-offline'); noteNotSent(SID, 'host-offline');
    strip();
    expect(await screen.findByText('Not sent. Phone went offline.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Continue here' })).toBeInTheDocument();
  });
  it('an unconfirmed message says only what is known and offers no button', async () => {
    watch('host-offline'); noteNotSent(SID, 'no-answer');
    strip();
    expect(await screen.findByText(watchWords.notConfirmed('Phone'))).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
  });
  it('the note about an unsent message goes away once the device is back', async () => {
    watch('host-offline'); noteNotSent(SID, 'host-offline');
    const { container } = strip();
    await screen.findByText('Not sent. Phone went offline.');
    watch('live');
    await waitFor(() => expect(container.querySelector('[data-watch-strip]')).toBeNull());
    watch('host-offline'); // and a later drop is plain "is offline", not a stale "not sent"
    expect(await screen.findByText('Phone is offline.')).toBeInTheDocument();
  });
  it.each(['gone', 'not-hosted'])('…and once it answers again without running the chat (%s)', async (answer) => {
    watch('host-offline'); noteNotSent(SID, 'host-offline');
    strip();
    await screen.findByText('Not sent. Phone went offline.');
    watch('connecting'); watch(answer);
    await waitFor(() => expect(screen.queryByText('Not sent. Phone went offline.')).toBeNull());
  });
  it('the other states are one short plain line each', async () => {
    watch('update-needed');
    const a = strip();
    expect(await screen.findByText(watchWords.updateNeeded)).toBeInTheDocument();
    const asked = vi.fn(); window.addEventListener('youcoded:open-update', asked);
    fireEvent.click(screen.getByRole('button', { name: 'Update' }));
    expect(asked).toHaveBeenCalled(); window.removeEventListener('youcoded:open-update', asked);
    a.unmount();
  });
  it('a chat its device stopped serving shows no bar: opening it or typing starts it again', async () => {
    watch('gone');
    const { container } = strip();
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
    expect(container.querySelector('[data-watch-strip]')).toBeNull();
  });
  it.each(['gone', 'not-hosted'])('a typed message that could not go to a %s chat is said, with the way to continue here', async (state) => {
    watch(state); strip();
    act(() => { noteNotSent(SID, state); });
    expect(await screen.findByText(watchWords.notConfirmed('Phone'))).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Continue here' })).toBeInTheDocument();
  });
  it('"Connecting to…" for a chat the other device does not run goes away after a minute', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    watch('not-hosted'); const { container } = strip();
    expect(await screen.findByText('Connecting to Phone…')).toBeInTheDocument();
    await act(async () => { await vi.advanceTimersByTimeAsync(61_000); });
    expect(container.querySelector('[data-watch-strip]')).toBeNull();
  });
  it('a chat this device cannot run (Antigravity on a phone) offers no Continue here', async () => {
    act(() => { applyWatchState({ sessionId: SID, hostDevice: 'phone', version: 'ab12', state: 'host-offline', stays: true }); });
    const { container, unmount } = strip();
    await waitFor(() => expect(container.querySelector('[data-watch-strip]')).not.toBeNull());
    await act(async () => { await new Promise((r) => setTimeout(r, 30)); });   // settle
    expect(screen.queryByRole('button', { name: 'Continue here' })).toBeNull();
    unmount();
  });
  it('words never use the engine\'s own vocabulary', async () => {
    for (const st of ['host-offline', 'update-needed', 'not-hosted', 'gone']) {
      watch(st);
      const { container, unmount } = strip();
      await act(async () => { await new Promise((r) => setTimeout(r, 30)); });
      expect(container.textContent ?? '').not.toMatch(/\b(host|relay|roster|engine|proxy)\b/i);
      unmount();
    }
  });
  it('a connection that opens in a blink never flashes a strip; one that takes a while says so', async () => {
    watch('connecting');
    const { container } = strip();
    await act(async () => { await new Promise((r) => setTimeout(r, 200)); });
    expect(container.querySelector('[data-watch-strip]')).toBeNull();
    expect(await screen.findByText('Connecting to Phone…', undefined, { timeout: 3000 })).toBeInTheDocument();
  });

  describe('Continue here', () => {
    // WHY the confirmation first (DECISIONS §4, found in the two-computer test: the strip took the chat over at once): the same popup the device chip opens
    // WHY wait for enabled: the button stays off until this device's own row has loaded
    const press = async () => { const b = await screen.findByRole('button', { name: 'Continue here' }); await waitFor(() => expect(b).not.toBeDisabled()); fireEvent.click(b); };
    const confirm = async () => { const d = await screen.findByRole('dialog'); await waitFor(() => expect(within(d).getByRole('button', { name: 'Continue here' })).not.toBeDisabled()); fireEvent.click(within(d).getByRole('button', { name: 'Continue here' })); };
    it('pressing it takes nothing over: it asks first, with Continue here and Cancel, and Cancel changes nothing', async () => {
      watch('host-offline', 'laptop');
      strip();
      await press();
      const d = await screen.findByRole('dialog');
      expect(within(d).getByRole('button', { name: 'Cancel' })).toBeInTheDocument();
      expect(asked).toEqual([]);
      fireEvent.click(within(d).getByRole('button', { name: 'Cancel' }));
      await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
      expect(asked).toEqual([]);
      expect(resumeRequests).toHaveLength(0);
    });
    it('confirming asks the engine to take the chat over (naming the version) and resumes it here under the returned id, closing the watched copy', async () => {
      watch('host-offline', 'laptop');
      strip();
      await press(); await confirm();
      await waitFor(() => expect(resumeRequests).toHaveLength(1));
      // once to take the chat over, and once more after the window started it, to ask whether it came up
      expect(asked).toEqual(['ab12', 'ab12']);
      expect(resumeRequests[0]).toMatchObject({ claudeSessionId: 'resumed-id', projectSlug: '-home-me-proj', projectPath: '/home/me/proj', provider: 'claude', model: 'opus[1m]', replaceSessionId: SID });
    });
    it('a device without Claude Code is told that, offered the install, and no sign-in', async () => {
      const install = vi.fn(async () => ({ success: true }));
      (window as any).claude.claudeCode = { install };
      moveFacts = async () => ({ ok: true, facts: { chatId: 'c1', targetName: 'Desktop', chatIsHere: false, projectNotShared: false, targetRefuses: 'claude-missing', replyRunning: false, runtime: 'claude-code' } });
      watch('host-offline', 'laptop');
      strip();
      await press();
      expect(await screen.findByText(said('claude-missing'), { exact: false })).toBeInTheDocument();
      expect(screen.queryByRole('button', { name: 'Sign in' })).toBeNull();
      fireEvent.click(screen.getByRole('button', { name: 'Install Claude Code' }));
      await waitFor(() => expect(install).toHaveBeenCalled());
      expect(asked).toEqual([]);
    });
    it('a device with no working sign-in is told so and offered signing in; the chat is not taken over', async () => {
      moveFacts = async () => ({ ok: true, facts: { chatId: 'c1', targetName: 'Desktop', chatIsHere: false, projectNotShared: false, targetRefuses: 'signed-out', replyRunning: false, runtime: 'claude-code' } });
      watch('host-offline', 'laptop');
      strip();
      await press();
      await screen.findByText('Claude isn’t signed in on this computer.'); // (the popup is swapped once the facts arrive, so look the dialog up afterwards)
      const d = screen.getByRole('dialog');
      expect(within(d).queryByRole('button', { name: 'Continue here' })).toBeNull();
      expect(within(d).getByRole('button', { name: 'Sign in' })).toBeInTheDocument();
      expect(asked).toEqual([]);
    });
  });
});

describe('with the Mesh off nothing new is loaded eagerly', () => {
  const src = (p: string) => fs.readFileSync(path.join(__dirname, '../src/renderer', p), 'utf8');
  it('only mesh-gate.tsx names the new screens, and it names them through lazy imports', () => {
    const gate = src('components/mesh/mesh-gate.tsx');
    expect(gate).toMatch(/lazy\(\(\) => import\('\.\/WatchChat'\)/);
    expect(gate).not.toMatch(/^import .*WatchChat/m);
    for (const f of ['components/StatusBar.tsx', 'components/InputBar.tsx', 'App.tsx']) expect(src(f), f).not.toMatch(/mesh\/WatchChat|MonitorIcon|DevicesViews/);
  });
});

// Nothing may call a device off while this device cannot tell: no network (the system's own word), a server that does not answer, or the first moments after launch.
describe('when this device cannot tell who is on', () => {
  const strip = () => render(<MeshWatchStripGate sessionId={SID} />);
  const bar = () => render(<StatusBar statusData={statusData} provider="claude" sessionId={SID} model={{ kind: 'native', modelId: 'm1', label: 'Model One' } as never} />);
  const HERE = 'This device is offline right now.';
  const noNetwork = () => vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false);
  afterEach(() => vi.restoreAllMocks());

  it('no network: the bar above the box names this device, not the other one', async () => {
    noNetwork(); mesh = on([DESKTOP, LAPTOP], { whoIsOn: 'unknown' });
    watch('host-offline', 'laptop'); strip();
    expect(await screen.findByText(HERE)).toBeInTheDocument();
    expect(screen.queryByText('Laptop is offline.')).toBeNull();
  });
  it('server not answering: only "Waiting", and this device is not blamed', async () => {
    mesh = on([DESKTOP, LAPTOP], { whoIsOn: 'unknown' });
    watch('host-offline', 'laptop'); strip();
    expect(await screen.findByText('Waiting')).toBeInTheDocument();
    expect(screen.queryByText(HERE)).toBeNull();
    expect(screen.queryByText('Laptop is offline.')).toBeNull();
  });
  it('just after launch: nothing is said', async () => {
    mesh = on([DESKTOP, LAPTOP], { whoIsOn: 'starting' });
    watch('host-offline', 'laptop'); strip();
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(screen.queryByText(/offline|Waiting/)).toBeNull();
  });
  it('no network: the device menu drops "(offline)" and says why once, under the list title', async () => {
    noNetwork(); mesh = on([DESKTOP, PHONE, LAPTOP], { whoIsOn: 'unknown' });
    bar();
    fireEvent.click((await screen.findByText('This computer')).closest('[data-device-chip]')!);
    const menu = await screen.findByRole('menu');
    expect(await within(menu).findByText(HERE)).toBeInTheDocument();
    expect(within(menu).queryByText(/\(offline\)/)).toBeNull();
    expect(within(menu).getAllByText(HERE)).toHaveLength(1);
  });
});

describe('a chat the other computer could not start', () => {
  it('says so in the strip, in the watched tab, and Try again asks that computer again', async () => {
    const openChat = vi.fn(async () => ({ ok: true, sessionId: SID }));
    (window as any).claude.mesh.openChat = openChat;
    render(<MeshWatchStripGate sessionId={SID} />);
    act(() => { applyWatchState({ sessionId: SID, hostDevice: 'phone', version: 'ab12', chatId: 'claude-code:a', state: 'gone' }); });
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    // the reason arrives after the chat was already shown as gone
    act(() => { applyWatchState({ sessionId: SID, hostDevice: 'phone', version: 'ab12', chatId: 'claude-code:a', state: 'gone', didNotStart: 'exit 1' }); });
    await screen.findByRole('button', { name: 'Try again' });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Try again' })); });
    expect(openChat).toHaveBeenCalledWith('claude-code:a');
  });
});
