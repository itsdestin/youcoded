// @vitest-environment jsdom
// A chosen sound file that was moved or deleted: the chime still sounds (the default), and Settings says
// the file could not be played.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import { queueBrowserStorage } from './helpers/queue-browser-storage';

vi.mock('../src/renderer/platform', () => ({ getCapabilities: () => ({ openInOs: true }), isAndroid: () => false, isRemoteMode: () => false, getPlatform: () => 'desktop', deviceNoun: () => 'computer' }));

const oscillators = vi.fn();
class FakeCtx {
  currentTime = 0; destination = {}; state = 'running';
  createGain() { return { connect() {}, gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} } }; }
  createOscillator() { oscillators(); return { type: '', frequency: { value: 0 }, connect() {}, start() {}, stop() {} }; }
  decodeAudioData = async () => ({ duration: 1 });
  resume = async () => {}; suspend = async () => {}; close = vi.fn();
}
class GoneAudio {
  volume = 1; onerror: (() => void) | null = null; onloadedmetadata: (() => void) | null = null;
  constructor() { setTimeout(() => this.onerror?.(), 0); }
  play = async () => { throw new Error('no such file'); };
}

beforeEach(() => {
  vi.resetModules(); oscillators.mockClear();
  Object.defineProperty(window, 'localStorage', { value: queueBrowserStorage(), configurable: true });
  vi.stubGlobal('AudioContext', FakeCtx);
  vi.stubGlobal('Audio', GoneAudio);
  vi.stubGlobal('fetch', async () => { throw new TypeError('Failed to fetch'); });
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

async function choose() {
  const sounds = await import('../src/renderer/utils/sounds');
  sounds.setSelectedPresetId('attention', sounds.CUSTOM_SOUND_ID);
  sounds.setCustomSoundPath('attention', '/home/u/Sounds/gone.mp3');
  return sounds;
}

describe('a custom sound that can no longer be read', () => {
  it('still chimes, with the default sound', async () => {
    const sounds = await choose();
    sounds.playSound('attention');
    await vi.waitFor(() => expect(oscillators).toHaveBeenCalled());
  });
  it('is marked in Sound settings', async () => {
    await choose();
    const { SoundCategorySection } = await import('../src/renderer/components/SoundSettings');
    render(<SoundCategorySection category="attention" label="Needs attention" description="d" />);
    expect(await screen.findByText('Couldn’t play this file')).toBeInTheDocument();
  });
});
