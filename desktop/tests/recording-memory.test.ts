// @vitest-environment jsdom
// Recordings (card 267 task 10, review 2026-12-13 item 6): a long recording must not stay in memory after it is sent.
import { describe, it, expect } from 'vitest';
import { rememberRecording, recentRecording } from '../src/renderer/recording/recent';

describe('the recordings kept for playback', () => {
  it('keeps only the last two, so a few long recordings are never all held in memory', () => {
    for (const n of ['a', 'b', 'c']) rememberRecording(`/p/Recordings/${n}.wav`, new Uint8Array(100));
    expect(recentRecording('/p/Recordings/a.wav')).toBeUndefined();
    expect(recentRecording('/p/Recordings/b.wav')).toBeDefined();
    expect(recentRecording('/p/Recordings/c.wav')).toBeDefined();
  });
  it('does not keep a long one at all (over about 2 MB, a minute of speech); it is read back from its file instead', () => {
    rememberRecording('/p/Recordings/long.wav', new Uint8Array(3 * 1024 * 1024));
    expect(recentRecording('/p/Recordings/long.wav')).toBeUndefined();
  });
});
