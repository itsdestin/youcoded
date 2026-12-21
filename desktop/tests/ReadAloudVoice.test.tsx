// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';

const engine = vi.hoisted(() => ({ status: { available: true, voices: [{ id: 'v-a', name: 'Alice', lang: 'en-US' }, { id: 'v-b', name: 'Bob', lang: 'en-GB' }] } as any }));
const fakeStore = vi.hoisted(() => {
  const f: any = { start: vi.fn(async () => {}), stop: vi.fn(async () => {}), download: vi.fn(async () => {}), retry: vi.fn(async () => {}), dismissOffer: vi.fn(), state: { phase: 'idle', key: null, error: null } as any, listeners: new Set<() => void>() };
  f.api = { start: f.start, stop: f.stop, download: f.download, retry: f.retry, dismissOffer: f.dismissOffer, get: () => f.state, subscribe: (l: () => void) => { f.listeners.add(l); return () => f.listeners.delete(l); }, readingKey: () => null };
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

type Setup = { mode?: any; owner?: boolean; accounts?: boolean; builtin?: any; basic?: any; defaultTier?: 'basic' | 'device'; builtinVoice?: number | null; ua?: string };
const WIN = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130 Safari/537.36';
function install(o: Setup = {}) {
  const owner = o.owner ?? true;
  Object.defineProperty(navigator, 'userAgent', { value: o.ua ?? WIN, configurable: true });
  const prefsSet = vi.fn(async (p: any) => ({ readAloud: { mode: o.mode ?? null, makerId: null, voice: null, builtinVoice: o.builtinVoice ?? null, deviceVoice: null, basicVoice: null, speed: 1, ...p } }));
  const accounts = o.accounts ?? true;
  const status = async () => ({ settings: { mode: null }, builtin: o.builtin === undefined ? { state: 'ready' } : o.builtin, basic: o.basic === undefined ? { state: 'ready' } : o.basic, defaultTier: o.defaultTier ?? 'basic',
    cloud: { ready: accounts, makerLabel: 'x', service: 'Google', voice: 'Kore' },
    makers: [{ id: 'gemini-voice', service: 'Google', label: 'Google voice', voices: ['Kore', 'Puck'], defaultVoice: 'Kore', hasAccount: accounts }] });
  localStorage.clear();
  (window as any).claude = {
    capabilities: { mediaOwner: owner },
    media: owner ? { prefsGet: async () => ({ readAloud: { mode: o.mode ?? null, makerId: null, voice: null, builtinVoice: o.builtinVoice ?? null, deviceVoice: null, basicVoice: null, speed: 1 } }), prefsSet } : {},
    tts: { status, speak: vi.fn(async () => ({ ok: true, via: 'cloud', audio: { mime: 'audio/wav', base64: 'AAAA' }, from: 0, to: 0, done: true, voiceLabel: 'Kore' })) },
  };
  return prefsSet;
}
const openList = async () => { fireEvent.click(await screen.findByLabelText('Read-aloud voice', { selector: 'button' })); };
beforeEach(() => { engine.status = { available: true, voices: [{ id: 'v-a', name: 'Alice', lang: 'en-US' }, { id: 'v-b', name: 'Bob', lang: 'en-GB' }] }; fakeStore.state = { phase: 'idle', key: null, error: null }; fakeStore.start.mockClear(); fakeStore.stop.mockClear(); fakeStore.download.mockClear(); });

describe('the Read-aloud voice card: two tabs, one list', () => {
  it('has the two tabs, one dropdown, and none of the old controls', async () => {
    install();
    render(<ReadAloudVoice />);
    await screen.findByText('Quick and clear. Works on most computers, even a slow or busy one.');
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Built-in voices', 'Cloud voices']);
    expect(screen.queryByRole('button', { name: /^Play a sample$/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Remove voice' })).toBeNull();
    expect(screen.queryByLabelText('Device voice')).toBeNull();
    expect(screen.queryByLabelText('Built-in voice speaker')).toBeNull();
  });
  it('a Linux computer that never chose shows the YouCoded basic voice picked', async () => {
    install({ defaultTier: 'basic' });
    render(<ReadAloudVoice />);
    expect((await screen.findByLabelText('Read-aloud voice', { selector: 'button' })).textContent).toContain('YouCoded basic · Bella (woman)');
  });
  it('a Windows computer that never chose shows its own voices picked, named for the system', async () => {
    install({ defaultTier: 'device' });
    render(<ReadAloudVoice />);
    await waitFor(() => expect(screen.getByLabelText('Read-aloud voice', { selector: 'button' }).textContent).toContain('Windows voices · Default'));
  });
  it('lists every voice as its own row, labelled with its engine, each with its own play button', async () => {
    install();
    render(<ReadAloudVoice />);
    await screen.findByText('Quick and clear. Works on most computers, even a slow or busy one.');
    await waitFor(() => expect(engine.status.available).toBe(true));
    await openList();
    for (const name of ['YouCoded basic · Bella (woman)', 'YouCoded basic · Leo (man)', 'Windows voices · Alice (en-US)', 'Windows voices · Bob (en-GB)', 'Kokoro · Sarah (American)', 'Kokoro · George (British)']) {
      await screen.findByRole('button', { name: `Play a sample of ${name}` });
    }
  });
  it('choosing a row saves its engine and voice together', async () => {
    const set = install();
    render(<ReadAloudVoice />);
    await openList();
    fireEvent.click(await screen.findByText('Kokoro · George (British)'));
    await waitFor(() => expect(set).toHaveBeenCalledWith({ mode: 'builtin', builtinVoice: 9 }));
    await openList();
    fireEvent.click(await screen.findByText('YouCoded basic · Leo (man)'));
    await waitFor(() => expect(set).toHaveBeenCalledWith({ mode: 'basic', basicVoice: '6' }));
    await openList();
    fireEvent.click(await screen.findByText('Windows voices · Bob (en-GB)'));
    await waitFor(() => expect(set).toHaveBeenCalledWith({ mode: 'device', deviceVoice: 'v-b' }));
  });
  it('a row\'s play button plays THAT voice\'s sample, saves nothing, and playing another goes through the same one-reading store (which stops the first)', async () => {
    const set = install();
    render(<ReadAloudVoice />);
    await openList();
    fireEvent.click(await screen.findByRole('button', { name: 'Play a sample of Kokoro · Nicole (American)' }));
    expect(fakeStore.start).toHaveBeenLastCalledWith('read-aloud-sample', 'Hello, this is how I sound.', null, { mode: 'builtin', builtinVoice: 2 });
    fireEvent.click(screen.getByRole('button', { name: 'Play a sample of YouCoded basic · Kiki (woman)' }));
    expect(fakeStore.start).toHaveBeenLastCalledWith('read-aloud-sample', 'Hello, this is how I sound.', null, { mode: 'basic', basicVoice: '7' });
    expect(set).not.toHaveBeenCalled();
  });
  it('the playing row\'s button offers Stop', async () => {
    install();
    render(<ReadAloudVoice />);
    await openList();
    fireEvent.click(await screen.findByRole('button', { name: 'Play a sample of YouCoded basic · Leo (man)' }));
    fakeStore.state = { phase: 'reading', key: 'read-aloud-sample', error: null };
    fakeStore.listeners.forEach((l: () => void) => l());
    fireEvent.click(await screen.findByRole('button', { name: 'Stop the sample' }));
    expect(fakeStore.stop).toHaveBeenCalled();
  });
  it('draws the list without waiting for the device engine (it can take over a second on Linux)', async () => {
    engine.status = new Promise(() => {}) as any;
    install();
    render(<ReadAloudVoice />);
    await screen.findByText('Quick and clear. Works on most computers, even a slow or busy one.');
    await openList();
    await screen.findByText('Windows voices · checking…');
  });
  it('a device with no voices shows its row disabled, with the reason in the row, and it cannot be chosen', async () => {
    engine.status = { available: false, reason: 'This device has no voices installed.', voices: [] };
    const set = install();
    render(<ReadAloudVoice />);
    await openList();
    const row = await screen.findByText('Windows voices · none installed');
    expect(row.closest('[role="option"]')!.getAttribute('aria-disabled')).toBe('true');
    expect(screen.queryByRole('button', { name: /Play a sample of Windows voices/ })).toBeNull();
    fireEvent.click(row);
    expect(set).not.toHaveBeenCalledWith(expect.objectContaining({ mode: 'device' }));
  });
  it('a saved device voice that no longer works is still shown as the pick, with its reason below and no switch to another voice', async () => {
    engine.status = { available: false, reason: 'This device has no voices installed.', voices: [] };
    const set = install({ mode: 'device' });
    render(<ReadAloudVoice />);
    await screen.findByText('This device has no voices installed. Choose another voice from the list.');
    expect(screen.getByLabelText('Read-aloud voice', { selector: 'button' }).textContent).toContain('Windows voices');
    expect(set).not.toHaveBeenCalled();
  });
  it('Kokoro that is not downloaded still lists its rows; the line under the list gives its size and a Download button, and nothing downloads until it is pressed', async () => {
    install({ mode: 'builtin', builtin: { state: 'needs-download', sizeMb: 104 } });
    render(<ReadAloudVoice />);
    await screen.findByText('Not downloaded yet (about 104 MB).');
    expect(fakeStore.download).not.toHaveBeenCalled();
    await openList();
    await screen.findByRole('button', { name: 'Play a sample of Kokoro · Sarah (American)' });
    fireEvent.keyDown(screen.getByLabelText('Read-aloud voice', { selector: 'button' }), { key: 'Escape' });
  });
  it('pressing Download asks for a sample of the picked voice, which offers the download, then downloads it', async () => {
    install({ mode: 'builtin', builtin: { state: 'needs-download', sizeMb: 104 } });
    fakeStore.start.mockImplementation(async () => { fakeStore.state = { phase: 'offer', key: 'read-aloud-sample', error: null }; });
    render(<ReadAloudVoice />);
    fireEvent.click(await screen.findByRole('button', { name: 'Download' }));
    await waitFor(() => expect(fakeStore.download).toHaveBeenCalled());
    expect(fakeStore.start).toHaveBeenCalledWith('read-aloud-sample', 'Hello, this is how I sound.', null, { mode: 'builtin', builtinVoice: 3 });
    fakeStore.start.mockImplementation(async () => {});
  });
  it('the basic voice says its own small size before it is downloaded', async () => {
    install({ mode: 'basic', basic: { state: 'needs-download', sizeMb: 64 } });
    render(<ReadAloudVoice />);
    await screen.findByText('Not downloaded yet (about 64 MB).');
  });
  it('a voice that cannot run on this computer is shown with its reason and cannot be chosen', async () => {
    const set = install({ mode: 'device', builtin: { state: 'unavailable', reason: 'The speech engine is missing.' } });
    render(<ReadAloudVoice />);
    await openList();
    const row = (await screen.findByText('Kokoro · Sarah (American)')).closest('[role="option"]')!;
    expect(row.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(row);
    expect(set).not.toHaveBeenCalledWith(expect.objectContaining({ mode: 'builtin' }));
  });
  it('the Android app and a phone browser list only the device\'s own voices, and a saved built-in voice says why it cannot run, without switching', async () => {
    const set = install({ owner: true, builtin: null, basic: null, defaultTier: 'device' });
    const { unmount } = render(<ReadAloudVoice />);
    await openList();
    await screen.findByText('Windows voices · Alice (en-US)');
    expect(screen.queryByText(/Kokoro ·/)).toBeNull(); expect(screen.queryByText(/YouCoded basic ·/)).toBeNull();
    unmount();
    install({ owner: true, mode: 'builtin', builtin: null, basic: null, defaultTier: 'device' });
    render(<ReadAloudVoice />);
    await screen.findByText("The built-in voices need a computer, so they aren't offered on this phone. Choose another voice from the list.");
    expect(set).not.toHaveBeenCalled();
  });
  it('a browser on another device keeps its own choice in itself (not on the computer)', async () => {
    const set = install({ owner: false, builtin: null, basic: null, defaultTier: 'device' });
    render(<ReadAloudVoice />);
    await openList();
    fireEvent.click(await screen.findByText('Windows voices · Bob (en-GB)'));
    await waitFor(() => expect(JSON.parse(localStorage.getItem('youcoded-read-aloud-prefs')!)).toMatchObject({ mode: 'device', deviceVoice: 'v-b' }));
    expect(set).not.toHaveBeenCalled();
  });
  it('a failed sample shows the real reason with Try again', async () => {
    install();
    fakeStore.state = { phase: 'failed', key: 'read-aloud-sample', error: 'The basic voice could not be loaded: boom' };
    render(<ReadAloudVoice />);
    await screen.findByText('The basic voice could not be loaded: boom');
    fireEvent.click(screen.getByRole('button', { name: /Try again/ }));
    expect(fakeStore.retry).toHaveBeenCalled();
  });
});

describe('the Cloud voices tab', () => {
  it('choosing it saves the choice and shows the service and voice pickers, with the old sample button', async () => {
    const set = install();
    render(<ReadAloudVoice />);
    fireEvent.click(await screen.findByRole('tab', { name: 'Cloud voices' }));
    await waitFor(() => expect(set).toHaveBeenCalledWith({ mode: 'cloud' }));
    await screen.findByText('Service');
    expect(screen.getByText('Charged to your Google account.')).toBeTruthy();
    expect(screen.getByRole('button', { name: /Play a sample/ })).toBeTruthy();
  });
  it('coming back to Built-in voices lands on the default engine\'s voice', async () => {
    const set = install({ mode: 'cloud', defaultTier: 'basic' });
    render(<ReadAloudVoice />);
    await waitFor(() => expect(engine.status.available).toBe(true));
    fireEvent.click(await screen.findByRole('tab', { name: 'Built-in voices' }));
    await waitFor(() => expect(set).toHaveBeenCalledWith({ mode: 'basic' }));
  });
  it('says to connect a key when no Google, OpenAI or OpenRouter account is saved', async () => {
    install({ mode: 'cloud', accounts: false });
    render(<ReadAloudVoice />);
    await screen.findByText('No cloud voice is connected. Connect a Google, OpenAI or OpenRouter key in Cloud providers.');
  });
  it('a browser on another device uses the computer\'s cloud voice', async () => {
    install({ owner: false, builtin: null, basic: null, defaultTier: 'device' });
    render(<ReadAloudVoice />);
    fireEvent.click(await screen.findByRole('tab', { name: 'Cloud voices' }));
    await screen.findByText('Uses the cloud voice set up on your computer. It costs a little each time.');
    expect(screen.queryByText('Service')).toBeNull();
  });
});

describe('review follow-ups (card 267)', () => {
  const push = (st: any) => { fakeStore.state = st; fakeStore.listeners.forEach((l: () => void) => l()); };
  it('play on a voice that is not downloaded shows THAT voice\'s size and a Download button under the list, and Download fetches that one', async () => {
    install({ mode: 'basic', builtin: { state: 'needs-download', sizeMb: 104 } });
    render(<ReadAloudVoice />);
    await openList();
    fireEvent.click(await screen.findByRole('button', { name: 'Play a sample of Kokoro · Sarah (American)' }));
    push({ phase: 'offer', key: 'read-aloud-sample', sessionId: null, error: null, downloadFailed: false, offer: { engine: 'builtin', sizeMb: 104 } });
    await screen.findByText('Kokoro is not downloaded yet (about 104 MB).');
    fireEvent.click(screen.getByRole('button', { name: 'Download' }));
    await waitFor(() => expect(fakeStore.download).toHaveBeenCalled());
    expect(fakeStore.start).not.toHaveBeenCalledWith('read-aloud-sample', expect.anything(), null, { mode: 'basic', basicVoice: '1' });
  });
  it('Download for the picked voice never takes over a pending offer for another voice', async () => {
    install({ mode: 'basic', basic: { state: 'needs-download', sizeMb: 64 } });
    fakeStore.start.mockImplementation(async () => { push({ phase: 'offer', key: 'read-aloud-sample', sessionId: null, error: null, downloadFailed: false, offer: { engine: 'basic', sizeMb: 64 } }); });
    render(<ReadAloudVoice />);
    // a stale offer for Kokoro is waiting, then the person picks the basic voice
    push({ phase: 'offer', key: 'read-aloud-sample', sessionId: null, error: null, downloadFailed: false, offer: { engine: 'builtin', sizeMb: 104 } });
    await openList();
    fireEvent.click(await screen.findByRole('option', { name: /YouCoded basic · Leo \(man\)$/ }));
    expect(fakeStore.dismissOffer).toHaveBeenCalled();
    push({ phase: 'idle', key: null, error: null });
    fireEvent.click(await screen.findByRole('button', { name: 'Download' }));
    await waitFor(() => expect(fakeStore.start).toHaveBeenCalled());
    expect(fakeStore.start.mock.calls.at(-1)![3]).toMatchObject({ mode: 'basic' });
    fakeStore.start.mockImplementation(async () => {});
  });
  it('closing the list, switching tab or choosing a row stops a sample that is playing', async () => {
    install({ mode: 'basic' });
    render(<ReadAloudVoice />);
    await openList();
    push({ phase: 'reading', key: 'read-aloud-sample', sessionId: null, error: null });
    fakeStore.stop.mockClear();
    fireEvent.mouseDown(document.body); // an outside click closes the list
    await waitFor(() => expect(fakeStore.stop).toHaveBeenCalled());
    fakeStore.stop.mockClear();
    fireEvent.click(screen.getByRole('tab', { name: 'Cloud voices' }));
    expect(fakeStore.stop).toHaveBeenCalled();
  });
  it('a Linux computer keeps Kokoro for someone who chose it before', async () => {
    install({ mode: 'builtin', defaultTier: 'basic', builtinVoice: 3 });
    render(<ReadAloudVoice />);
    await screen.findByText('Natural-sounding. Needs a reasonably fast computer.');
    expect(screen.getByLabelText('Read-aloud voice', { selector: 'button' }).textContent).toContain('Kokoro · Sarah');
  });
});
