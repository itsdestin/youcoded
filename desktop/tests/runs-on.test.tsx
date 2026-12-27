// @vitest-environment jsdom
// Starting a chat on another of the person's devices from the new-chat form: what they can pick, and that one press
// never starts two chats.
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import RunsOn, { fitTo } from '../src/renderer/components/mesh/RunsOn';
import { useNewSessionForm } from '../src/renderer/components/NewSessionForm';
import { warnedKey } from '../src/renderer/components/first-time-warnings';
import { resetReach } from '../src/renderer/components/mesh/reach';
import { watchWords, failureWords } from '../src/renderer/components/mesh/mesh-words';

/** The named reason's sentence, from the screens' own table. */
const said = (reason: string, device?: string): string => (failureWords({ reason } as never, device) as { message: string }).message;

const offer = {
  projects: [{ path: '/home/sam/garden', name: 'garden' }, { path: '/home/sam/recipes', name: 'recipes' }],
  kinds: [{ kind: 'claude-code' as const, refusal: null }, { kind: 'native' as const, refusal: null }, { kind: 'antigravity' as const, refusal: 'agy-missing' as const }],
  claudeModels: ['sonnet', 'opus'], nativeModels: { providers: [], catalog: [] }, agyModels: [], defaults: { effort: 'medium', fast: false },
};
const row = (id: string, name: string, o: object = {}) => ({ id, name, platform: 'linux', isThis: false, online: true, lastSeenMs: null, addedBy: null, pending: false, alwaysOn: false, ...o });
let devices: unknown[];
let mesh: Record<string, ReturnType<typeof vi.fn>>;
const local = vi.fn();
const started = vi.fn();

beforeEach(() => {
  resetReach();
  devices = [row('me', 'Desk', { isThis: true }), row('lap', 'Laptop'), row('old', 'Attic', { online: false })];
  mesh = {
    state: vi.fn(async () => ({ on: true, inSet: true, devices })),
    newChatOffer: vi.fn(async () => ({ ok: true, offer })),
    startChatOn: vi.fn(async () => ({ ok: true, chatId: 'c', sessionId: 's1' })),
  };
  (window as any).claude = {
    mesh, folders: { list: vi.fn(async () => []) }, syncSpaces: { status: vi.fn(async () => null), onEvent: vi.fn(() => () => {}) },
    providers: { list: vi.fn(async () => []), catalog: vi.fn(async () => []) }, models: {}, on: {}, off: vi.fn(),
  };
  local.mockClear(); started.mockClear();
});
afterEach(() => { cleanup(); vi.useRealTimers(); delete (window as any).__PLATFORM__; });

function Form() {
  const form = useNewSessionForm({ active: true });
  return (
    <>
      <RunsOn form={form}><div>this device's rows</div></RunsOn>
      <button type="button" disabled={form.createBlocked} onClick={() => form.create(local, undefined, started)}>Create session</button>
    </>
  );
}
const settle = () => act(async () => { await Promise.resolve(); });
async function mount() { render(<Form />); await settle(); }
async function pick(name: string) {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Runs on' })); });
  await act(async () => { fireEvent.click(screen.getByRole('option', { name })); });
  await settle();
}
const press = async () => { await act(async () => { fireEvent.click(screen.getByText('Create session')); }); await settle(); };

describe('Runs on', () => {
  it('on a phone lists the super-host first and picks it when it is on', async () => {
    (window as any).__PLATFORM__ = 'android';
    devices = [row('me', 'Pocket', { isThis: true }), row('lap', 'Laptop'), row('home', 'Home server', { superHost: true })];
    await mount();
    expect(screen.queryByText("this device's rows")).toBeNull();   // another device's folder and model rows
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Runs on' })); });
    expect(screen.getAllByRole('option')[0].textContent).toContain('Home server');
    await act(async () => { fireEvent.click(screen.getByRole('option', { name: 'This phone' })); });
    await settle();
    expect(screen.getByText("this device's rows")).toBeTruthy();   // the person's own pick stays
  });

  it('on a phone with the super-host off starts on the phone, the super-host still first', async () => {
    (window as any).__PLATFORM__ = 'android';
    devices = [row('me', 'Pocket', { isThis: true }), row('lap', 'Laptop'), row('home', 'Home server', { superHost: true, online: false })];
    await mount();
    expect(screen.getByText("this device's rows")).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Runs on' })); });
    expect(screen.getAllByRole('option')[0].textContent).toContain('Home server');
  });

  it('is not there with only one device, and the form is as it was', async () => {
    devices = [row('me', 'Desk', { isThis: true })];
    await mount();
    expect(screen.queryByText('Runs on')).toBeNull();
    await press();
    expect(mesh.startChatOn).not.toHaveBeenCalled();
    expect(local).toHaveBeenCalled();
  });

  it('starts on this device until another is picked, and an off device cannot be picked', async () => {
    await mount();
    expect(screen.getByText("this device's rows")).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Runs on' })); });
    expect(screen.getByRole('option', { name: 'Attic (offline)' }).getAttribute('aria-disabled')).toBe('true');
  });

  it('with another device picked, Create starts the chat there, not here', async () => {
    await mount();
    await pick('Laptop');
    expect(screen.queryByText("this device's rows")).toBeNull();
    await press();
    expect(mesh.startChatOn).toHaveBeenCalledTimes(1);
    expect(mesh.startChatOn.mock.calls[0][0]).toMatchObject({ device: 'lap', wish: { kind: 'claude-code', model: 'sonnet', mode: null } });
    expect(local).not.toHaveBeenCalled();
    expect(started).toHaveBeenCalledWith('s1');
  });

  it('still asks on a plain-http page, where the browser has no crypto.randomUUID', async () => {
    const real = crypto.randomUUID;
    Object.defineProperty(crypto, 'randomUUID', { value: undefined, configurable: true });
    try {
      await mount();
      await pick('Laptop');
      await press();
      expect(mesh.startChatOn).toHaveBeenCalledTimes(1);
      expect(JSON.stringify(mesh.startChatOn.mock.calls[0])).toMatch(/"[0-9a-f]{32}"/);
    } finally { Object.defineProperty(crypto, 'randomUUID', { value: real, configurable: true }); }
  });

  it('keeps a press while the other device is busy, asking with the same request', async () => {
    vi.useFakeTimers();
    mesh.startChatOn.mockResolvedValueOnce({ ok: false, reason: 'no-answer' }).mockResolvedValue({ ok: true, chatId: 'c' });
    await mount();
    await pick('Laptop');
    await press();
    await act(async () => { await vi.advanceTimersByTimeAsync(2_100); });
    expect(mesh.startChatOn).toHaveBeenCalledTimes(2);
    expect(mesh.startChatOn.mock.calls[1][0].request).toBe(mesh.startChatOn.mock.calls[0][0].request);
    expect(started).toHaveBeenCalledTimes(1);
  });

  it('a chat that may have started is never asked for under a new request', async () => {
    mesh.startChatOn.mockResolvedValue({ ok: false, reason: 'unknown-result' });
    await mount();
    await pick('Laptop');
    await press();
    expect(screen.getByText(/started on Laptop/)).toBeTruthy();
    await press();
    expect(mesh.startChatOn.mock.calls[1][0].request).toBe(mesh.startChatOn.mock.calls[0][0].request);
  });

  it('choices that changed over there are read again and tried once more, then the general line', async () => {
    mesh.startChatOn.mockResolvedValue({ ok: false, reason: 'project-missing' });
    await mount();
    await pick('Laptop');
    await press();
    expect(mesh.newChatOffer).toHaveBeenCalledTimes(2);
    expect(mesh.startChatOn).toHaveBeenCalledTimes(2);
    expect(screen.getByText("Couldn't start a session.")).toBeTruthy();
  });

  it('a busy device says it is busy with a chat, and the picks stay', async () => {
    vi.useFakeTimers();
    mesh.startChatOn.mockResolvedValue({ ok: false, reason: 'busy' });
    await mount();
    await pick('Laptop');
    await press();
    await act(async () => { await vi.advanceTimersByTimeAsync(40_000); });
    expect(screen.getByText(said('target-busy'))).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Runs on' }).textContent).toContain('Laptop');
  });

  it('keeps the picked project when that device has one of the same name', () => {
    expect(fitTo(offer, 'recipes', { runtime: 'claude', alias: 'opus' })).toEqual({ project: '/home/sam/recipes', choice: { runtime: 'claude', alias: 'opus' } });
    expect(fitTo(offer, 'nowhere', { runtime: 'antigravity' })).toEqual({ project: '/home/sam/garden', choice: { runtime: 'claude', alias: 'sonnet' } });
  });
});

describe('Runs on with no network', () => {
  it('says once why a greyed device cannot be picked, and calls no device offline', async () => {
    vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false);
    mesh.state.mockResolvedValue({ on: true, inSet: true, devices, whoIsOn: 'unknown' });
    await mount();
    expect(screen.getByText(watchWords.offlineHere)).toBeTruthy();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Runs on' })); });
    expect(screen.getByRole('option', { name: 'Attic' }).getAttribute('aria-disabled')).toBe('true');
    vi.restoreAllMocks();
  });
});

describe('Skip permissions for another device', () => {
  it.each([true, false])('the switch is shown only when that device allows it (%s)', async (skipAllowed) => {
    mesh.newChatOffer = vi.fn(async () => ({ ok: true, offer: { ...offer, skipAllowed } }));
    vi.stubGlobal('localStorage', { getItem: (k: string) => (k === warnedKey('skip-permissions') ? '1' : null), setItem: () => {}, removeItem: () => {} });   // the first-time warning has been read
    await mount(); await pick('Laptop');
    expect(!!screen.queryByRole('switch', { name: 'Skip permissions' })).toBe(skipAllowed);
    if (!skipAllowed) return;
    await act(async () => { fireEvent.click(screen.getByRole('switch', { name: 'Skip permissions' })); });
    await press();
    expect(mesh.startChatOn.mock.calls[0][0].wish.mode).toBe('bypass');
  });
});
