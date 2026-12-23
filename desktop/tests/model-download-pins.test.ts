// A pinned size and digest only holds for an address that cannot change. Voice typing's model was fetched from
// the upstream's `main`; upstream replaced the files and no new install could finish the download.
import { describe, it, expect } from 'vitest';
import { VOICE_MODEL_FILES } from '../src/main/voice/voice-pin';
import { packFileSet } from '../src/main/voice/tts-pin';

describe('model downloads with a pinned digest', () => {
  it('voice typing fetches every model file from one fixed upstream commit', () => {
    for (const f of VOICE_MODEL_FILES) {
      expect(f.url).toMatch(/^https:\/\/huggingface\.co\/[^/]+\/[^/]+\/resolve\/[0-9a-f]{40}\//);
    }
  });

  it('no read-aloud download follows a moving branch', () => {
    for (const lang of ['es', 'fr', 'de', 'it', 'pt', 'ru', 'hi'] as const) {
      for (const f of packFileSet('/u', lang).files) expect(f.url).toMatch(/\/resolve\/[0-9a-f]{40}\//);
    }
  });
});
