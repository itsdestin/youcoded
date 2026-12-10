// @vitest-environment jsdom
// A chat that runs on another device (Mesh watching; owner's watching deck W-1..W-9 and chats-3 O-2): the status-bar device chip and the thin strip above the message box.
// What is proved: the chip sits directly right of the model chip and says the right device (a chat running here reads this device; an off device reads "Phone (offline)"),
// shows only once this device is paired with another and is the button that opens the device menu; the strip says one short line per state the engine reports, "Continue here" runs the
// engine's takeover with the standard busy strip and the standard error box with Try again, nothing shows when everything is normal, and with the Mesh off nothing
// is drawn, nothing is asked and the new code is only ever loaded lazily.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render as rtlRender, screen, waitFor } from '@testing-library/react';
import type { ReactElement } from 'react';
import '@testing-library/jest-dom/vitest';
import StatusBar from '../src/renderer/components/StatusBar';
import { MeshDeviceChipGate, MeshWatchStripGate, forgetMeshAnswer } from '../src/renderer/components/mesh/mesh-gate';
import { applyWatchState, resetWatchStates } from '../src/renderer/state/watch-state';
import { noteNotSent, resetNotSent } from '../src/renderer/state/watch-not-sent';
import { makeStoreWrapper } from './helpers/chat-store-harness';
import type { MeshContinueResult, MeshDeviceRow, MeshState } from '../src/shared/mesh-devices-types';

const dev = (id: string, name: string, o: Partial<MeshDeviceRow> = {}): MeshDeviceRow => ({ id, name, platform: 'linux', isThis: false, online: true, lastSeenMs: null, addedBy: null, pending: false, alwaysOn: false, ...o });
const DESKTOP = dev('desktop', 'Desktop', { isThis: true, online: false });
const PHONE = dev('phone', 'Phone');
const LAPTOP = dev('laptop', 'Laptop', { online: false });
const on = (devices: MeshDeviceRow[], more: Partial<MeshState> = {}): MeshState => ({ on: true, inSet: true, relay: 'ready', devices, hosting: null, joining: null, stale: null, ...more });

let mesh: MeshState;
let continueHere: (v: string) => Promise<MeshContinueResult>;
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
  forgetMeshAnswer(); resetWatchStates(); resetNotSent(); asked.length = 0; resumeRequests.length = 0; resumeStarts = true; window.addEventListener('youcoded:resume-here', onResumeRequest);
  mesh = on([DESKTOP, PHONE, LAPTOP]);
  continueHere = async (v) => { asked.push(v); return placed; };
  (window as any).localStorage = { _s: {} as Record<string, string>, getItem(k: string) { return this._s[k] ?? null; }, setItem(k: string, v: string) { this._s[k] = v; }, removeItem(k: string) { delete this._s[k]; } };
  (window as any).claude = {
    tags: { list: async () => [] }, session: { getMeta: async () => ({}) }, on: { tagsChanged: () => () => {}, sessionMetaChanged: () => () => {} },
    mesh: { state: async () => mesh, continueHere: (r: { version?: string }) => continueHere(r.version ?? '') },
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
  it('names the device a watched chat runs on', async () => {
    watch('live');
    bar();
    expect(await screen.findByText('Phone')).toBeInTheDocument();
  });
  it('an off device reads "Phone (offline)"', async () => {
    watch('host-offline');
    bar();
    expect(await screen.findByText('Phone (offline)')).toBeInTheDocument();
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
    expect(await screen.findByText('Phone did not confirm it got your message.')).toBeInTheDocument();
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
  it('the other states are one short plain line each', async () => {
    watch('update-needed');
    const a = strip();
    expect(await screen.findByText('Update YouCoded to keep using this chat.')).toBeInTheDocument();
    expect(screen.queryByRole('button')).toBeNull();
    a.unmount();
    watch('not-hosted');
    strip();
    expect(await screen.findByText('Phone no longer has this chat open.')).toBeInTheDocument();
    // a chat that was not marked complete stays, with the offer to run it on this device (main closes the tab of one that was: mesh/move-integration.test.ts)
    expect(screen.getByRole('button', { name: 'Continue here' })).toBeInTheDocument();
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
    it('asks the engine to take the chat over, naming the version this window shows', async () => {
      watch('host-offline', 'laptop');
      strip();
      fireEvent.click(await screen.findByRole('button', { name: 'Continue here' }));
      await screen.findByText('Now continuing on this device.');
      expect(asked).toEqual(['ab12']);
    });
    it('then switches this window to the chat now running here: resumed locally under the returned id with the chat\'s own model, closing the watched copy', async () => {
      watch('host-offline', 'laptop');
      strip();
      fireEvent.click(await screen.findByRole('button', { name: 'Continue here' }));
      await screen.findByText('Now continuing on this device.');
      expect(resumeRequests).toHaveLength(1);
      expect(resumeRequests[0]).toMatchObject({ claudeSessionId: 'resumed-id', projectSlug: '-home-me-proj', projectPath: '/home/me/proj', provider: 'claude', model: 'opus[1m]', replaceSessionId: SID });
    });
    it('does not claim the switch when the local resume did not start: back to Continue here', async () => {
      resumeStarts = false;
      watch('host-offline', 'laptop');
      strip();
      fireEvent.click(await screen.findByRole('button', { name: 'Continue here' }));
      await waitFor(() => expect(resumeRequests).toHaveLength(1));
      expect(screen.queryByText('Now continuing on this device.')).toBeNull();
      expect(await screen.findByRole('button', { name: 'Continue here' })).toBeInTheDocument();
    });
    it('a chat that names no project folder is a plain failure, not a claimed switch', async () => {
      continueHere = async () => ({ ok: true, sessionId: 'x' });
      watch('host-offline', 'laptop');
      strip();
      fireEvent.click(await screen.findByRole('button', { name: 'Continue here' }));
      expect(await screen.findByText('Something went wrong')).toBeInTheDocument();
      expect(resumeRequests).toHaveLength(0);
    });
    it('shows the standard busy strip while it runs, with no button to press twice', async () => {
      let done!: (a: MeshContinueResult) => void;
      continueHere = (v) => { asked.push(v); return new Promise<MeshContinueResult>((r) => { done = r; }); };
      watch('host-offline', 'laptop');
      strip();
      fireEvent.click(await screen.findByRole('button', { name: 'Continue here' }));
      expect(await screen.findByText('Opening this chat on this device…')).toBeInTheDocument();
      expect(screen.queryByRole('button')).toBeNull();
      await act(async () => { done(placed); });
      expect(await screen.findByText('Now continuing on this device.')).toBeInTheDocument();
    });
    it('a refusal turns the strip into the standard error with Try again, in words that name only what is known', async () => {
      continueHere = async (v) => { asked.push(v); return { ok: false, failure: { reason: 'chat-unreachable' } }; };
      watch('host-offline', 'laptop');
      strip();
      fireEvent.click(await screen.findByRole('button', { name: 'Continue here' }));
      expect(await screen.findByText('This chat is stored on Laptop, which is offline. It will open when Laptop is on.')).toBeInTheDocument();
      // Try again asks again, and a second answer of yes ends well
      continueHere = async (v) => { asked.push(v); return placed; };
      fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
      await screen.findByText('Now continuing on this device.');
      expect(asked).toEqual(['ab12', 'ab12']);
    });
    it('an unknown failure never invents a cause', async () => {
      continueHere = async () => { throw new Error('boom: secret detail'); };
      watch('host-offline', 'laptop');
      const { container } = strip();
      fireEvent.click(await screen.findByRole('button', { name: 'Continue here' }));
      expect(await screen.findByText('Something went wrong')).toBeInTheDocument();
      expect(container.textContent).not.toContain('boom');
      expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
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
