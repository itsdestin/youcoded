import { describe, it, expect } from 'vitest';
import { STOCK_PRESETS } from '../src/renderer/utils/sounds';

// Selecting a preset must make a sound (selection IS the audition, with no separate play button). The check is
// the ast-grep rule select-preset-calls-playpreview.

describe('sound presets', () => {
  it('every stock preset carries a description', () => {
    expect(STOCK_PRESETS.length).toBeGreaterThan(10);
    for (const preset of STOCK_PRESETS) {
      expect(preset.desc, `${preset.id} needs a desc`).toBeTruthy();
    }
  });
});
