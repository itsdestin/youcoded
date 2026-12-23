// @vitest-environment jsdom
// The window's one Read aloud store and the real bridge wrapper around it (instance.ts), which the
// store's own tests replace with a fake.
import { describe, it, expect, vi } from 'vitest';
import { readAloud, quietForMic } from '../src/renderer/components/read-aloud/instance';
import { queueBrowserStorage } from './helpers/queue-browser-storage';

describe('the Read aloud bridge wrapper', () => {
  it('Download asks for the voice in the language on the card, not always English', async () => {
    Object.defineProperty(window, 'localStorage', { value: queueBrowserStorage(), configurable: true });
    localStorage.setItem('youcoded-read-aloud-prefs', JSON.stringify({ mode: 'basic', basicVoice: 'es/sofia' }));
    const download = vi.fn().mockResolvedValue({ ok: false, error: 'no network' });
    (window as any).claude = { tts: {
      status: vi.fn().mockResolvedValue({ basic: { state: 'ready' }, basicLangs: { es: { state: 'needs-download', sizeMb: 90 } }, defaultTier: 'basic', cloud: { ready: false, reason: 'none' } }),
      download, speak: vi.fn(), stop: vi.fn().mockResolvedValue({ ok: true }), ack: vi.fn(), onEvent: () => () => {},
    } };
    await readAloud().start('m1', 'Hola, ¿cómo estás? Todo está muy bien por aquí.');
    expect(readAloud().get().offer?.lang).toBe('es');
    await readAloud().download();
    expect(download).toHaveBeenCalledWith('es');
  });
});

describe('the microphone opens while the voice is still downloading', () => {
  it('the message is not read into the open mic when the download finishes', async () => {
    Object.defineProperty(window, 'localStorage', { value: queueBrowserStorage(), configurable: true });
    localStorage.setItem('youcoded-read-aloud-prefs', JSON.stringify({ mode: 'basic', basicVoice: 'es/sofia' }));
    let arrive!: (r: { ok: boolean }) => void;
    const speak = vi.fn().mockResolvedValue({ ok: true, via: 'builtin' });
    Object.assign((window as any).claude.tts, { download: vi.fn(() => new Promise((r) => { arrive = r; })), speak });
    await readAloud().start('m2', 'Hola, ¿cómo estás? Todo está muy bien por aquí.');
    const done = readAloud().download();
    quietForMic();
    arrive({ ok: true });
    await done;
    expect(speak).not.toHaveBeenCalled();
    expect(readAloud().get().phase).toBe('idle');
  });
});
