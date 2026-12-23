import { describe, it, expect } from 'vitest';
import { BUNDLED_PLUGIN_IDS } from '../src/shared/bundled-plugins';

// One bundled-plugin list (src/shared/bundled-plugins.ts): the phone runs the desktop backend.
describe('bundled plugin list', () => {
  it('includes chatsearch', () => {
    expect([...BUNDLED_PLUGIN_IDS]).toContain('youcoded-chatsearch');
  });
});
