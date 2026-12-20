// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const engine = vi.hoisted(() => ({ status: { available: true, voices: [{ id: 'v-a', name: 'Alice', lang: 'en-US' }, { id: 'v-b', name: 'Bob', lang: 'en-GB' }] } as any }));
const fakeStore = vi.hoisted(() => {
  const f: any = { start: vi.fn(async () => {}), stop: vi.fn(async () => {}), state: { phase: 'idle', key: null, error: null } as any, listeners: new Set<() => void>() };
  f.api = { start: f.start, stop: f.stop, get: () => f.state, subscribe: (l: () => void) => { f.listeners.add(l); return () => f.listeners.delete(l); }, readingKey: () => null };
  return f;
});
vi.mock('../src/renderer/components/read-aloud/instance', () => ({
  deviceVoiceEngine: () => ({ status: async () => engine.status, speak: vi.fn(), stop: vi.fn(), prime: vi.fn(), onEvent: () => () => {} }),
  readAloud: () => fakeStore.api, // WHY one object: the real store is one per window, and the card's cleanup effect depends on it staying the same
}));

// jsdom in this suite ships no localStorage (same gap buddy-helper-states.test.tsx documents); a phone browser keeps its choice in it.
const mem = new Map<string, string>();
const localStorageShim = { getItem: (k: string) => (mem.has(k) ? mem.get(k)! : null), setItem: (k: string, v: string) => { mem.set(k, String(v)); }, removeItem: (k: string) => { mem.delete(k); }, clear: () => { mem.clear(); }, key: (i: number) => [...mem.keys()][i] ?? null, get length() { return mem.size; } };
for (const target of [globalThis, window]) Object.defineProperty(target, 'localStorage', { value: localStorageShim, configurable: true, writable: true });

// jsdom has no scrollIntoView; the picker scrolls its chosen row into view when it opens.
Element.prototype.scrollIntoView = () => {};

import ReadAloudVoice from '../src/renderer/components/assistant-settings/ReadAloudVoice';

type Setup = { mode?: any; owner?: boolean; accounts?: boolean; builtin?: any; builtinVoice?: number | null };
function install(o: Setup = {}) {
  const owner = o.owner ?? true;
  const state = { builtin: o.builtin === undefined ? { state: 'ready' } : o.builtin };
  const remove = vi.fn(async () => { state.builtin = { state: 'needs-download', sizeMb: 104 }; return { ok: true }; });
  const prefsSet = vi.fn(async (p: any) => ({ readAloud: { mode: o.mode ?? null, makerId: null, voice: null, builtinVoice: o.builtinVoice ?? null, deviceVoice: null, ...p } }));
  const accounts = o.accounts ?? true;
  localStorage.clear();
  (window as any).claude = {
    capabilities: { mediaOwner: owner },
    media: owner ? { prefsGet: async () => ({ readAloud: { mode: o.mode ?? null, makerId: null, voice: null, builtinVoice: o.builtinVoice ?? null, deviceVoice: null } }), prefsSet } : {},
    tts: { remove, status: async () => ({ settings: { mode: null }, builtin: state.builtin, cloud: { ready: accounts, makerLabel: 'x', service: 'Google', voice: 'Kore' },
      makers: [{ id: 'gemini-voice', service: 'Google', label: 'Google voice', voices: ['Kore', 'Puck'], defaultVoice: 'Kore', hasAccount: accounts }] }),
      speak: vi.fn(async () => ({ ok: true, via: 'cloud', audio: { mime: 'audio/wav', base64: 'AAAA' }, from: 0, to: 0, done: true, voiceLabel: 'Kore' })) },
  };
  return Object.assign(prefsSet, { remove });
}
beforeEach(() => { engine.status = { available: true, voices: [{ id: 'v-a', name: 'Alice', lang: 'en-US' }, { id: 'v-b', name: 'Bob', lang: 'en-GB' }] }; fakeStore.state = { phase: 'idle', key: null, error: null }; fakeStore.start.mockClear(); });

describe('the Read-aloud voice card: three tiers', () => {
  it('a computer that never chose shows the three tiers with Built-in selected, and the built-in voice picker defaulting to Sarah', async () => {
    install();
    render(<ReadAloudVoice />);
    await screen.findByText('A natural-sounding voice that runs on this computer. Free, and nothing is sent anywhere.');
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['This device', 'Built-in', 'Cloud']);
    expect(screen.getByRole('tab', { name: 'Built-in' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByLabelText('Built-in voice speaker').textContent).toContain('Sarah (American)');
    expect(screen.queryByText('Service')).toBeNull();
  });
  it('choosing a different built-in speaker saves its number', async () => {
    const set = install();
    render(<ReadAloudVoice />);
    fireEvent.click(await screen.findByLabelText('Built-in voice speaker'));
    fireEvent.click(await screen.findByText('George (British)'));
    await waitFor(() => expect(set).toHaveBeenCalledWith({ builtinVoice: 9 }));
  });
  it('choosing "This device" saves it and shows this device\'s own voices, with the engine\'s default first', async () => {
    const set = install();
    render(<ReadAloudVoice />);
    await waitFor(() => expect((screen.getByRole('tab', { name: 'This device' }) as HTMLButtonElement).disabled).toBe(false)); // waits for the voice list
    fireEvent.click(screen.getByRole('tab', { name: 'This device' }));
    await waitFor(() => expect(set).toHaveBeenCalledWith({ mode: 'device' }));
    await screen.findByText('Uses the voice that came with this device, however it sounds. Free, and nothing is sent anywhere.');
    fireEvent.click(await screen.findByLabelText('Device voice'));
    expect((await screen.findAllByText('Device default')).length).toBeGreaterThan(1); // the shown choice and the list's first row
    fireEvent.click(await screen.findByText('Bob (en-GB)'));
    await waitFor(() => expect(set).toHaveBeenCalledWith({ deviceVoice: 'v-b' }));
  });
  it('draws the tabs and the built-in picker without waiting for the device engine to answer (it can take over a second on Linux)', async () => {
    engine.status = new Promise(() => {}) as any; // never answers
    install();
    render(<ReadAloudVoice />);
    await screen.findByLabelText('Built-in voice speaker');
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['This device', 'Built-in', 'Cloud']);
  });
  it('says plainly when this device has no voice at all', async () => {
    engine.status = { available: false, reason: 'This device has no voices installed.', voices: [] };
    install({ mode: 'device' });
    render(<ReadAloudVoice />);
    await screen.findByText('This device has no voices installed.');
    expect(screen.queryByLabelText('Device voice')).toBeNull();
    expect(screen.queryByRole('button', { name: /Play a sample/ })).toBeNull();
  });
  it('with no voices on this device, the This device tab stays but cannot be chosen, and its reason is shown on the card', async () => {
    engine.status = { available: false, reason: 'This device has no voices installed.', voices: [] };
    const set = install({ mode: 'builtin' });
    render(<ReadAloudVoice />);
    await screen.findByText('This device has no voices installed.');
    const tab = screen.getByRole('tab', { name: 'This device' }) as HTMLButtonElement;
    expect(tab.disabled).toBe(true);
    fireEvent.click(tab);
    expect(set).not.toHaveBeenCalledWith({ mode: 'device' });
    expect(screen.getByRole('tab', { name: 'Built-in' }).getAttribute('aria-selected')).toBe('true');
  });
  it('while the device voice list is still loading, the This device tab cannot be chosen yet (no save on a stale empty list)', async () => {
    engine.status = new Promise(() => {}) as any;
    const set = install({ mode: 'builtin' });
    render(<ReadAloudVoice />);
    await screen.findByLabelText('Built-in voice speaker');
    const tab = screen.getByRole('tab', { name: 'This device' }) as HTMLButtonElement;
    expect(tab.disabled).toBe(true);
    fireEvent.click(tab);
    expect(set).not.toHaveBeenCalled();
  });
  it('a Built-in voice that cannot run here shows its reason on the card and cannot be chosen', async () => {
    const set = install({ mode: 'device', builtin: { state: 'unavailable', reason: 'The speech engine is missing.' } });
    render(<ReadAloudVoice />);
    await screen.findByText('The speech engine is missing.');
    const tab = screen.getByRole('tab', { name: 'Built-in' }) as HTMLButtonElement;
    expect(tab.disabled).toBe(true);
    fireEvent.click(tab);
    expect(set).not.toHaveBeenCalledWith({ mode: 'builtin' });
  });
  it('when the saved choice is the unusable This device, the tab row can still be reached by keyboard (the active tab is not disabled)', async () => {
    engine.status = { available: false, reason: 'This device has no voices installed.', voices: [] };
    install({ mode: 'device' });
    render(<ReadAloudVoice />);
    await screen.findByText('This device has no voices installed.');
    const tab = screen.getByRole('tab', { name: 'This device' }) as HTMLButtonElement;
    expect(tab.disabled).toBe(false);
    expect(tab.tabIndex).toBe(0);
  });
  it('says "Checking this device…" instead of nothing while the device voices are still loading on the This device tab', async () => {
    engine.status = new Promise(() => {}) as any;
    install({ mode: 'device' });
    render(<ReadAloudVoice />);
    await screen.findByText('Checking this device…');
    expect((screen.getByRole('tab', { name: 'This device' }) as HTMLButtonElement).disabled).toBe(false); // the loading frame is reachable too
  });
  it('a saved Built-in on the Android app or a phone browser shows its reason, not an empty card or the computer-only description', async () => {
    install({ mode: 'builtin', builtin: null });
    render(<ReadAloudVoice />);
    await screen.findByText("The built-in voice needs a computer, so it isn't offered on this phone. Choose another voice above.");
    expect(screen.queryByText(/natural-sounding voice that runs on this computer/)).toBeNull();
  });
  it('Play a sample on the device tier reads a sample through the same path as a real reading', async () => {
    install({ mode: 'device' });
    render(<ReadAloudVoice />);
    fireEvent.click(await screen.findByRole('button', { name: /Play a sample/ }));
    await waitFor(() => expect(fakeStore.start).toHaveBeenCalledWith('read-aloud-sample', 'Hello, this is how I sound.'));
  });
  it('the Android app and a phone browser are not offered the built-in voice, and the card says why in one line', async () => {
    install({ owner: true, builtin: null });
    const { unmount } = render(<ReadAloudVoice />);
    await screen.findByText("The built-in voice needs a computer, so it isn't offered on this phone.");
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['This device', 'Cloud']);
    expect(screen.getByRole('tab', { name: 'This device' }).getAttribute('aria-selected')).toBe('true'); // the device default
    unmount();
    install({ owner: false, builtin: null });
    render(<ReadAloudVoice />);
    await screen.findByText("The built-in voice runs on the computer, so it isn't offered in this browser.");
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['This device', 'Cloud']);
  });
  it('a browser on another device keeps its own choice in itself (not on the computer), and uses the computer\'s cloud voice', async () => {
    const set = install({ owner: false, builtin: null });
    render(<ReadAloudVoice />);
    fireEvent.click(await screen.findByRole('tab', { name: 'Cloud' }));
    await screen.findByText('Uses the cloud voice set up on your computer. It costs a little each time.');
    expect(set).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem('youcoded-read-aloud-prefs')!)).toMatchObject({ mode: 'cloud' });
    expect(screen.queryByText('Service')).toBeNull();
  });
  it('choosing Cloud saves the choice and shows the service and voice pickers', async () => {
    const set = install();
    render(<ReadAloudVoice />);
    fireEvent.click(await screen.findByRole('tab', { name: 'Cloud' }));
    await waitFor(() => expect(set).toHaveBeenCalledWith({ mode: 'cloud' }));
    await screen.findByText('Service');
    expect(screen.getByText('Charged to your Google account.')).toBeTruthy();
  });
  it('says to connect a key when no Google, OpenAI or OpenRouter account is saved', async () => {
    install({ mode: 'cloud', accounts: false });
    render(<ReadAloudVoice />);
    await screen.findByText('No cloud voice is connected. Connect a Google, OpenAI or OpenRouter key in Cloud providers.');
  });
  it('offers Remove voice on the Built-in tier when the voice is on this computer, and asks in place before deleting', async () => {
    const set: any = install({ mode: 'builtin' });
    render(<ReadAloudVoice />);
    fireEvent.click(await screen.findByRole('button', { name: 'Remove voice' }));
    expect(set.remove).not.toHaveBeenCalled();
    await screen.findByText('Remove the voice from this computer? You can download it again later.');
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(set.remove).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole('button', { name: 'Remove voice' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Remove' }));
    await waitFor(() => expect(set.remove).toHaveBeenCalledTimes(1));
    await screen.findByText('The voice is not on this computer. It downloads the first time you use Read aloud (about 104 MB).');
    expect(screen.queryByRole('button', { name: 'Remove voice' })).toBeNull();
  });
  it('has no Remove voice, and no sample, when the voice is not downloaded', async () => {
    install({ mode: 'builtin', builtin: { state: 'needs-download', sizeMb: 104 } });
    render(<ReadAloudVoice />);
    await screen.findByText('The voice is not on this computer. It downloads the first time you use Read aloud (about 104 MB).');
    expect(screen.queryByRole('button', { name: 'Remove voice' })).toBeNull();
    expect(screen.queryByRole('button', { name: /Play a sample/ })).toBeNull();
  });
});
