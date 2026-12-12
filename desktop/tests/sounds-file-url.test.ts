import { describe, it, expect } from 'vitest';
import { fileUrlFromPath } from '../src/renderer/utils/sounds';

describe('fileUrlFromPath', () => {
  it('keeps # and ? as part of the file name', () => {
    for (const name of ['Track #1.mp3', 'what?.wav']) {
      const u = new URL(fileUrlFromPath(`/home/u/Sounds/${name}`));
      expect(u.hash).toBe('');
      expect(u.search).toBe('');
      expect(decodeURIComponent(u.pathname)).toBe(`/home/u/Sounds/${name}`);
    }
  });
  it('still handles spaces and windows paths', () => {
    expect(fileUrlFromPath('C:\\a b\\c.wav')).toBe('file:///C:/a%20b/c.wav');
  });
});
