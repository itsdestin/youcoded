// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';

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

import { EscCloseProvider } from '../src/renderer/hooks/use-esc-close';
import ReadAloudVoice from '../src/renderer/components/assistant-settings/ReadAloudVoice';

type Setup = { mode?: any; owner?: boolean; accounts?: boolean; basic?: any; defaultTier?: 'basic' | 'device'; ua?: string; langs?: any; byLang?: any; voice?: string; speed?: number; takesSpeed?: boolean };
const WIN = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130 Safari/537.36';
function install(o: Setup = {}) {
  const owner = o.owner ?? true;
  Object.defineProperty(navigator, 'userAgent', { value: o.ua ?? WIN, configurable: true });
  const prefsSet = vi.fn(async (p: any) => ({ readAloud: { mode: o.mode ?? null, makerId: null, voice: null, deviceVoice: null, basicVoice: null, speed: o.speed ?? 1.75, ...p } }));
  const accounts = o.accounts ?? true;
  const status = async () => ({ settings: { mode: null }, basic: o.basic === undefined ? { state: 'ready' } : o.basic, basicLangs: o.langs ?? null, defaultTier: o.defaultTier ?? 'basic',
    cloud: { ready: accounts, makerLabel: 'x', service: 'Google', voice: 'Kore' },
    makers: [{ id: 'gemini-voice', service: 'Google', label: 'Google voice', voices: ['Kore', 'Puck'], defaultVoice: 'Kore', hasAccount: accounts, takesSpeed: o.takesSpeed ?? false }] });
  localStorage.clear();
  (window as any).claude = {
    capabilities: { mediaOwner: owner },
    media: owner ? { prefsGet: async () => ({ readAloud: { mode: o.mode ?? null, makerId: null, voice: null, deviceVoice: null, basicVoice: o.voice ?? null, basicByLang: o.byLang ?? {}, speed: o.speed ?? 1.75 } }), prefsSet } : {},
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
    await screen.findByLabelText('Read-aloud voice', { selector: 'button' });
    expect(screen.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Built-in voices', 'Cloud voices']);
    expect(screen.queryByRole('button', { name: /^Play a sample$/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Remove voice' })).toBeNull();
    expect(screen.queryByLabelText('Device voice')).toBeNull();
    expect(screen.queryByLabelText('Built-in voice speaker')).toBeNull();
    expect(screen.queryByText(/Kokoro/)).toBeNull();
  });
  it('has no descriptive grey line under the list, whichever voice is picked', async () => {
    for (const mode of ['basic', 'device', 'builtin'] as const) {
      install({ mode });
      const { unmount } = render(<ReadAloudVoice />);
      await screen.findByLabelText('Read-aloud voice', { selector: 'button' });
      for (const gone of [/Quick and clear/, /Natural-sounding/, /Free and built into this device/]) expect(screen.queryByText(gone)).toBeNull();
      unmount();
    }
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
  it('groups the voices under a heading per engine, rows show only the voice name, each with its own play button', async () => {
    install();
    render(<ReadAloudVoice />);
    await screen.findByLabelText('Read-aloud voice', { selector: 'button' });
    await waitFor(() => expect(engine.status.available).toBe(true));
    await openList();
    const groups = await screen.findAllByRole('group');
    await waitFor(() => expect(screen.getAllByRole('group').map((g) => g.getAttribute('aria-labelledby') && document.getElementById(g.getAttribute('aria-labelledby')!)!.textContent)).toEqual(['YouCoded basic · English', 'Windows voices']));
    expect(groups.length).toBe(2);
    expect(screen.queryByText('Kokoro')).toBeNull();
    for (const name of ['Bella (woman)', 'Leo (man)', 'Alice (en-US)', 'Bob (en-GB)']) {
      await screen.findByLabelText(`Play a sample of ${name}`, { selector: 'button' });
      expect(screen.getByRole('option', { name })).toBeTruthy(); // the row says only the voice, never "YouCoded basic · …"
    }
  });
  it('choosing a row saves its engine and voice together', async () => {
    const set = install();
    render(<ReadAloudVoice />);
    await openList();
    fireEvent.click(await screen.findByRole('option', { name: 'Leo (man)' }));
    await waitFor(() => expect(set).toHaveBeenCalledWith({ mode: 'basic', basicVoice: '6', basicByLang: { en: '6' } }));
    await openList();
    fireEvent.click(await screen.findByRole('option', { name: 'Bob (en-GB)' }));
    await waitFor(() => expect(set).toHaveBeenCalledWith({ mode: 'device', deviceVoice: 'v-b' }));
  });
  it('a row\'s play button plays THAT voice\'s sample, saves nothing, and playing another goes through the same one-reading store (which stops the first)', async () => {
    const set = install();
    render(<ReadAloudVoice />);
    await openList();
    fireEvent.click(await screen.findByLabelText('Play a sample of Jasper (man)', { selector: 'button' }));
    expect(fakeStore.start).toHaveBeenLastCalledWith('read-aloud-sample', 'Hello, this is how I sound.', null, { mode: 'basic', basicVoice: '0' });
    fireEvent.click(screen.getByLabelText('Play a sample of Kiki (woman)', { selector: 'button' }));
    expect(fakeStore.start).toHaveBeenLastCalledWith('read-aloud-sample', 'Hello, this is how I sound.', null, { mode: 'basic', basicVoice: '7' });
    expect(set).not.toHaveBeenCalled();
  });
  it('the playing row\'s button offers Stop', async () => {
    install();
    render(<ReadAloudVoice />);
    await openList();
    fireEvent.click(await screen.findByLabelText('Play a sample of Leo (man)', { selector: 'button' }));
    fakeStore.state = { phase: 'reading', key: 'read-aloud-sample', error: null };
    fakeStore.listeners.forEach((l: () => void) => l());
    fireEvent.click(await screen.findByLabelText('Stop the sample', { selector: 'button' }));
    expect(fakeStore.stop).toHaveBeenCalled();
  });
  it('draws the list without waiting for the device engine (it can take over a second on Linux)', async () => {
    engine.status = new Promise(() => {}) as any;
    install();
    render(<ReadAloudVoice />);
    await screen.findByLabelText('Read-aloud voice', { selector: 'button' });
    await openList();
    await screen.findByText('checking…');
  });
  it('a device with no voices shows its row disabled, with the reason in the row, and it cannot be chosen', async () => {
    engine.status = { available: false, reason: 'This device has no voices installed.', voices: [] };
    const set = install();
    render(<ReadAloudVoice />);
    await openList();
    const row = await screen.findByText('none installed');
    expect(row.closest('[role="option"]')!.getAttribute('aria-disabled')).toBe('true');
    expect(row.closest('[role="option"]')!.querySelector('button')).toBeNull();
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
  it('the basic voice that is not downloaded keeps its rows, with a Download icon and the size on its heading; the chosen voice still gets a Download button under the closed list, and nothing downloads until one is pressed', async () => {
    install({ mode: 'basic', basic: { state: 'needs-download', sizeMb: 64 } });
    render(<ReadAloudVoice />);
    await screen.findByText('Not downloaded yet (about 64 MB).');
    expect(fakeStore.download).not.toHaveBeenCalled();
    await openList();
    await screen.findByText('About 64 MB to download');
    expect(screen.getAllByLabelText(/^Download: YouCoded basic · English voices/, { selector: 'button' }).length).toBe(8);
    expect(screen.queryByLabelText('Play a sample of Bella (woman)', { selector: 'button' })).toBeNull(); // not downloaded: Download, not Play
    expect(fakeStore.download).not.toHaveBeenCalled();
  });
  it('pressing Download asks for a sample of the picked voice, which offers the download, then downloads it', async () => {
    install({ mode: 'basic', basic: { state: 'needs-download', sizeMb: 64 } });
    fakeStore.start.mockImplementation(async () => { fakeStore.state = { phase: 'offer', key: 'read-aloud-sample', error: null }; });
    render(<ReadAloudVoice />);
    fireEvent.click(await screen.findByRole('button', { name: 'Download' }));
    await waitFor(() => expect(fakeStore.download).toHaveBeenCalled());
    expect(fakeStore.start).toHaveBeenCalledWith('read-aloud-sample', 'Hello, this is how I sound.', null, { mode: 'basic', basicVoice: '1' });
    fakeStore.start.mockImplementation(async () => {});
  });
  // A saved 'builtin' voice reads as the basic voice (Bella) via the normal not-downloaded path, never a
  // silent switch.
  it("a choice saved as 'builtin' (Kokoro) shows YouCoded basic · Bella, and when that voice is not downloaded says so with its size and a Download button", async () => {
    install({ mode: 'builtin', basic: { state: 'needs-download', sizeMb: 64 } });
    render(<ReadAloudVoice />);
    expect((await screen.findByLabelText('Read-aloud voice', { selector: 'button' })).textContent).toContain('YouCoded basic · Bella (woman)');
    await screen.findByText('Not downloaded yet (about 64 MB).');
    expect(screen.getByRole('button', { name: 'Download' })).toBeTruthy();
    expect(screen.queryByText(/Kokoro/)).toBeNull();
  });
  it('the basic voice says its own small size before it is downloaded', async () => {
    install({ mode: 'basic', basic: { state: 'needs-download', sizeMb: 64 } });
    render(<ReadAloudVoice />);
    await screen.findByText('Not downloaded yet (about 64 MB).');
    await openList();
    await screen.findByText('About 64 MB to download');
  });
  it('a voice that cannot run on this computer is shown with its reason and cannot be chosen', async () => {
    const set = install({ mode: 'device', basic: { state: 'unavailable', reason: 'The speech engine is missing.' } });
    render(<ReadAloudVoice />);
    await openList();
    const row = (await screen.findByText('Bella (woman)')).closest('[role="option"]')!;
    expect(row.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(row);
    expect(set).not.toHaveBeenCalledWith(expect.objectContaining({ mode: 'basic' }));
  });
  it('the Android app and a phone browser list only the device\'s own voices, and a saved basic voice says why it cannot run, without switching', async () => {
    const set = install({ owner: true, basic: null, defaultTier: 'device' });
    const { unmount } = render(<ReadAloudVoice />);
    await openList();
    await screen.findByText('Alice (en-US)');
    expect(screen.queryByText(/^YouCoded basic/)).toBeNull();
    unmount();
    install({ owner: true, mode: 'basic', basic: null, defaultTier: 'device' });
    render(<ReadAloudVoice />);
    await screen.findByText("The built-in voices need a computer, so they aren't offered on this phone. Choose another voice from the list.");
    expect(set).not.toHaveBeenCalled();
  });
  it('a browser on another device keeps its own choice in itself (not on the computer)', async () => {
    const set = install({ owner: false, basic: null, defaultTier: 'device' });
    render(<ReadAloudVoice />);
    await openList();
    fireEvent.click(await screen.findByRole('option', { name: 'Bob (en-GB)' }));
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
    install({ owner: false, basic: null, defaultTier: 'device' });
    render(<ReadAloudVoice />);
    fireEvent.click(await screen.findByRole('tab', { name: 'Cloud voices' }));
    await screen.findByText('Uses the cloud voice set up on your computer. It costs a little each time.');
    expect(screen.queryByText('Service')).toBeNull();
  });
});

describe('review follow-ups (card 267)', () => {
  const push = (st: any) => { fakeStore.state = st; fakeStore.listeners.forEach((l: () => void) => l()); };
  it('Download for the picked voice never takes over a pending offer for another voice', async () => {
    install({ mode: 'basic', basic: { state: 'needs-download', sizeMb: 64 } });
    fakeStore.start.mockImplementation(async () => { push({ phase: 'offer', key: 'read-aloud-sample', sessionId: null, error: null, downloadFailed: false, offer: { engine: 'basic', lang: 'en', sizeMb: 64, instead: null } }); });
    render(<ReadAloudVoice />);
    // a stale offer (from a sample of the voice the person had pressed Play on) is waiting, then the person picks another row
    push({ phase: 'offer', key: 'read-aloud-sample', sessionId: null, error: null, downloadFailed: false, offer: { engine: 'basic', lang: 'en', sizeMb: 64, instead: null } });
    await openList();
    fireEvent.click(await screen.findByRole('option', { name: 'Leo (man)' }));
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
});

describe('the grouped list: headings, progress, download turning to play, keys', () => {
  const push = (st: any) => { fakeStore.state = st; fakeStore.listeners.forEach((l: () => void) => l()); };
  it('a family that is downloading says so on its heading and every one of its rows shows the ring, not a button', async () => {
    install({ basic: { state: 'downloading', percent: 42 } });
    render(<ReadAloudVoice />);
    await openList();
    await screen.findByText('Downloading 42%');
    expect(screen.getAllByRole('progressbar', { hidden: true }).length).toBe(8); // the basic voice's eight rows
    expect(screen.queryByLabelText('Play a sample of Bella (woman)', { selector: 'button' })).toBeNull();
  });
  it('the Download icon turns into Play on EVERY row of the family once it is downloaded', async () => {
    const o: any = { mode: 'basic', basic: { state: 'needs-download', sizeMb: 64 } };
    install(o);
    fakeStore.start.mockImplementation(async () => { push({ phase: 'offer', key: 'read-aloud-sample', sessionId: null, error: null, downloadFailed: false, offer: { engine: 'basic', lang: 'en', sizeMb: 64, instead: null } }); });
    fakeStore.download.mockImplementation(async () => { o.basic = { state: 'ready' }; push({ phase: 'idle', key: null, error: null }); });
    render(<ReadAloudVoice />);
    await openList();
    await screen.findByText('About 64 MB to download');
    expect(screen.getAllByLabelText(/^Download: YouCoded basic · English voices/, { selector: 'button' }).length).toBe(8);
    fireEvent.click(screen.getAllByLabelText(/^Download: YouCoded basic · English voices/, { selector: 'button' })[3]); // any row's icon, not the first
    for (const n of ['Jasper (man)', 'Bella (woman)', 'Kiki (woman)']) await screen.findByLabelText(`Play a sample of ${n}`, { selector: 'button' });
    expect(screen.queryByText('About 64 MB to download')).toBeNull();
    expect(screen.queryByLabelText(/^Download: YouCoded basic · English voices/, { selector: 'button' })).toBeNull();
    fakeStore.start.mockImplementation(async () => {}); fakeStore.download.mockImplementation(async () => {});
  });
  it('keys: arrows step over the headings, Enter chooses, Right Arrow plays, Escape closes', async () => {
    const set = install({ mode: 'basic' });
    render(<EscCloseProvider><ReadAloudVoice /></EscCloseProvider>);
    await waitFor(() => expect(engine.status.available).toBe(true));
    const trigger = await screen.findByLabelText('Read-aloud voice', { selector: 'button' });
    fireEvent.keyDown(trigger, { key: 'Enter' }); // opens on the chosen voice (Bella)
    await screen.findByRole('listbox');
    const active = () => document.querySelector('[role="option"][data-active="true"]')!.textContent;
    expect(active()).toBe('Bella (woman)');
    for (let i = 0; i < 6; i++) fireEvent.keyDown(trigger, { key: 'ArrowDown' }); // Bella to Kiki is 6 steps: Bruno, Luna, Hugo, Rosie, Leo, Kiki
    expect(active()).toBe('Kiki (woman)');
    fireEvent.keyDown(trigger, { key: 'ArrowDown' }); // crosses the "Windows voices" heading
    expect(active()).toBe('Default');
    fireEvent.keyDown(trigger, { key: 'ArrowRight' });
    expect(fakeStore.start).toHaveBeenLastCalledWith('read-aloud-sample', expect.anything(), null, { mode: 'device', deviceVoice: null });
    expect(set).not.toHaveBeenCalled();
    fireEvent.keyDown(trigger, { key: 'ArrowDown' }); fireEvent.keyDown(trigger, { key: 'Enter' });
    await waitFor(() => expect(set).toHaveBeenCalledWith({ mode: 'device', deviceVoice: 'v-a' }));
    expect(screen.queryByRole('listbox')).toBeNull();
    fireEvent.keyDown(trigger, { key: 'Enter' });
    await screen.findByRole('listbox');
    fireEvent.keyDown(trigger, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('listbox')).toBeNull());
  });
  it('opens scrolled to the chosen voice, and hovering a row never scrolls the list', async () => {
    const calls: Element[] = [];
    Element.prototype.scrollIntoView = function (this: Element) { calls.push(this); };
    install({ mode: 'basic' });
    render(<ReadAloudVoice />);
    await openList();
    await screen.findByRole('listbox');
    await waitFor(() => expect(calls.map((c) => c.textContent)).toContain('Bella (woman)'));
    const n = calls.length;
    fireEvent.mouseEnter(screen.getByRole('option', { name: 'Leo (man)' }));
    expect(calls.length).toBe(n);
    Element.prototype.scrollIntoView = () => {};
  });
});

describe('talking speed', () => {
  it('is a slider from 0.5x to 3x that starts at 1.75x when nothing was ever saved', async () => {
    install({ owner: false, basic: null, defaultTier: 'device' });
    render(<ReadAloudVoice />);
    const slider = await screen.findByRole('slider', { name: 'Talking speed' }) as HTMLInputElement;
    expect([slider.min, slider.max, slider.step]).toEqual(['0.5', '3', '0.25']);
    expect(slider.value).toBe('1.75');
    expect(screen.getByText('1.75x')).toBeTruthy();
  });
  const full = (speed: number) => ({ readAloud: { mode: null, makerId: null, voice: null, deviceVoice: null, basicVoice: null, speed } });
  it('does not save while the thumb moves; it saves once, on release', async () => {
    const set = install({ speed: 1.75 });
    render(<ReadAloudVoice />);
    const slider = await screen.findByRole('slider', { name: 'Talking speed' });
    for (const v of ['2', '2.25', '2.5']) fireEvent.change(slider, { target: { value: v } });
    await screen.findByText('2.5x'); // the number follows the thumb at once
    expect(set).not.toHaveBeenCalled();
    fireEvent.pointerUp(slider);
    await waitFor(() => expect(set).toHaveBeenCalledTimes(1));
    expect(set).toHaveBeenCalledWith({ speed: 2.5 });
  });
  it('saves a keyboard change when the arrow key is let go', async () => {
    const set = install({ speed: 1.75 });
    render(<ReadAloudVoice />);
    const slider = await screen.findByRole('slider', { name: 'Talking speed' });
    fireEvent.change(slider, { target: { value: '2' } });
    expect(set).not.toHaveBeenCalled();
    fireEvent.keyUp(slider, { key: 'ArrowRight' });
    await waitFor(() => expect(set).toHaveBeenCalledWith({ speed: 2 }));
  });
  it('a late reply to an older save does not move the slider back', async () => {
    install({ speed: 1.75 });
    const pending: Array<(r: any) => void> = [];
    (window as any).claude.media.prefsSet = vi.fn(() => new Promise((res) => { pending.push(res); }));
    render(<ReadAloudVoice />);
    const slider = await screen.findByRole('slider', { name: 'Talking speed' }) as HTMLInputElement;
    fireEvent.change(slider, { target: { value: '2' } }); fireEvent.pointerUp(slider);
    fireEvent.change(slider, { target: { value: '3' } }); fireEvent.pointerUp(slider);
    pending[1](full(3)); pending[0](full(2)); // the newer answer comes first, the older one last
    // settle: the stale reply must change NOTHING, so wait a moment and check the slider stayed put (a negative assertion).
    await new Promise((r) => setTimeout(r, 20));
    expect(slider.value).not.toBe('2');
    expect(slider.value).toBe('3');
    expect(screen.getAllByText('3x').length).toBeGreaterThan(0);
  });
  it('a failed save goes back to the last value that WAS saved, with the plain notice', async () => {
    install({ speed: 1.75 });
    let n = 0;
    (window as any).claude.media.prefsSet = vi.fn(async () => { if (++n === 1) return full(2); throw new Error('file busy'); });
    render(<ReadAloudVoice />);
    const slider = await screen.findByRole('slider', { name: 'Talking speed' });
    fireEvent.change(slider, { target: { value: '2' } }); fireEvent.pointerUp(slider);
    await waitFor(() => expect(n).toBe(1)); await new Promise((r) => setTimeout(r, 10));
    fireEvent.change(slider, { target: { value: '3' } }); fireEvent.pointerUp(slider);
    await screen.findByText('That choice could not be saved.');
    expect(screen.getByText('2x')).toBeTruthy(); // not 1.75x (the value when the screen opened)
  });
  it('is not there for a cloud voice that cannot change speed, and comes back with a built-in voice', async () => {
    install({ mode: 'cloud' });
    render(<ReadAloudVoice />);
    await screen.findByLabelText('Service that reads aloud', { selector: 'button' });
    expect(screen.queryByRole('slider', { name: 'Talking speed' })).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'Built-in voices' }));
    await screen.findByRole('slider', { name: 'Talking speed' });
  });
  it('is there for a cloud voice that can', async () => {
    install({ mode: 'cloud', takesSpeed: true });
    render(<ReadAloudVoice />);
    await screen.findByRole('slider', { name: 'Talking speed' });
  });
});

describe('a device with a very long voice list (stress pin, renderer-lists.md)', () => {
  it('draws one chunk of rows, not 1,200, and still opens on the chosen voice far down the list', async () => {
    // jsdom has no IntersectionObserver, and without one the reveal hook draws everything (by design); a quiet one lets the bound show.
    (globalThis as any).IntersectionObserver = class { observe() {} disconnect() {} unobserve() {} };
    engine.status = { available: true, voices: Array.from({ length: 1200 }, (_, i) => ({ id: `v${i}`, name: `Voice ${i}`, lang: 'en-US' })) };
    install({ mode: 'device', defaultTier: 'device' });
    (window as any).claude.media.prefsGet = async () => ({ readAloud: { mode: 'device', makerId: null, voice: null, deviceVoice: 'v900', basicVoice: null, speed: 1.75 } });
    render(<ReadAloudVoice />);
    await waitFor(() => expect(screen.getByLabelText('Read-aloud voice', { selector: 'button' }).textContent).toContain('Voice 900'));
    await openList();
    await screen.findByRole('listbox');
    const drawn = screen.getAllByRole('option').length;
    expect(drawn).toBeLessThan(1200);
    expect(drawn).toBeLessThanOrEqual(920); // the chosen row's chunk, never the whole list
    expect(screen.getByRole('option', { name: 'Voice 900 (en-US)' }).getAttribute('aria-selected')).toBe('true');
    delete (globalThis as any).IntersectionObserver;
  });
});

describe('download started from a chat (review 3 F3)', () => {
  it('shows live progress in the list heading and does not start a second download', async () => {
    install({ basic: { state: 'needs-download', sizeMb: 64 } });
    const { readAloud } = await import('../src/renderer/components/read-aloud/instance');
    const store = readAloud();
    const real = store.get;
    // WHY a stand-in state: the chat's card owns the store; the list must read the same download.
    const fake = { ...real(), key: 'chat-msg-1', phase: 'downloading', percent: 42, offer: { engine: 'basic', lang: 'en', sizeMb: 64, instead: null } } as any; // one stable object: the store is read by useSyncExternalStore
    const spy = vi.spyOn(store, 'get').mockImplementation(() => fake);
    try {
      render(<ReadAloudVoice />);
      await openList();
      await screen.findByText(/Downloading 42%/);
    } finally { spy.mockRestore(); }
  });
});

describe('voice list accessibility (review 3 F5)', () => {
  it('the trigger points at the listbox with aria-controls, and the row buttons are hidden from screen readers while the option says the action', async () => {
    install({ basic: { state: 'ready' } });
    render(<ReadAloudVoice />);
    await openList();
    const trigger = await screen.findByLabelText('Read-aloud voice', { selector: 'button' });
    const list = await screen.findByRole('listbox');
    expect(trigger.getAttribute('aria-controls')).toBe(list.id);
    const btn = await screen.findByLabelText('Play a sample of Jasper (man)', { selector: 'button' });
    expect(btn.getAttribute('aria-hidden')).toBe('true');
    expect(btn.closest('[role=option]')!.getAttribute('aria-description')).toMatch(/Play a sample of Jasper \(man\)\. Press Right Arrow/);
  });
});

describe('voices in other languages', () => {
  const langs = { en: { state: 'ready' }, es: { state: 'ready' }, fr: { state: 'needs-download', sizeMb: 20 }, de: { state: 'needs-download', sizeMb: 20 } };
  it('has a heading per language with its own download, and a sample speaks that language', async () => {
    install({ mode: 'basic', langs });
    render(<ReadAloudVoice />);
    await openList();
    expect(screen.getAllByRole('group').map((g) => document.getElementById(g.getAttribute('aria-labelledby')!)!.textContent).slice(0, 4))
      .toEqual(['YouCoded basic · English', 'YouCoded basic · Spanish', 'YouCoded basic · FrenchAbout 20 MB to download', 'YouCoded basic · GermanAbout 20 MB to download']);
    fireEvent.click(screen.getByLabelText('Play a sample of Sofia (woman)', { selector: 'button' }));
    expect(fakeStore.start).toHaveBeenLastCalledWith('read-aloud-sample', 'Hola, así es como sueno.', null, { mode: 'basic', basicVoice: 'es/sofia' });
    fireEvent.click(screen.getAllByLabelText(/^Download: YouCoded basic · French/, { selector: 'button' })[2]);
    await waitFor(() => expect(fakeStore.start).toHaveBeenLastCalledWith('read-aloud-sample', 'Bonjour, voici ma voix.', null, { mode: 'basic', basicVoice: 'fr/juliette' }));
  });
  it('choosing a Spanish voice keeps the English one for English messages, and the closed field names the language', async () => {
    const set = install({ mode: 'basic', voice: '6', langs });
    render(<ReadAloudVoice />);
    await openList();
    fireEvent.click(screen.getByText('Pablo (man)'));
    await waitFor(() => expect(set).toHaveBeenCalledWith({ mode: 'basic', basicVoice: 'es/pablo', basicByLang: { en: '6', es: 'es/pablo' } }));
    expect((await screen.findByLabelText('Read-aloud voice', { selector: 'button' })).textContent).toContain('YouCoded basic · Pablo (man) · Spanish');
  });
  it('while one language downloads, only it shows progress and the others wait', async () => {
    fakeStore.state = { phase: 'downloading', key: 'x', percent: 42, error: null, offer: { engine: 'basic', lang: 'fr', sizeMb: 20, instead: null } };
    install({ mode: 'basic', langs });
    render(<ReadAloudVoice />);
    await openList();
    expect(screen.getAllByText('Downloading 42%')).toHaveLength(1);
    expect(screen.getByText('About 20 MB, after this download')).toBeTruthy();
    expect(screen.queryByLabelText(/^Download: YouCoded basic · German/, { selector: 'button' })).toBeNull();
  });
});

describe('a download already running when the card opens', () => {
  it('its bar moves and the voice turns ready, from the download events', async () => {
    install({ mode: 'basic', basic: { state: 'downloading', percent: 30 } });
    let emit!: (e: any) => void;
    (window as any).claude.tts.onEvent = (cb: (e: any) => void) => { emit = cb; return () => {}; };
    render(<ReadAloudVoice />);
    await openList();
    await screen.findByText(/Downloading 30%/);
    act(() => emit({ type: 'readiness', lang: 'en', state: { state: 'downloading', percent: 60 } }));
    expect(await screen.findByText(/Downloading 60%/)).toBeTruthy();
    act(() => emit({ type: 'readiness', lang: 'en', state: { state: 'ready' } }));
    expect(screen.queryByText(/Downloading/)).toBeNull();
  });
});

