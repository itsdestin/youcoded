// WHY: on an iPhone the swipe that closes the phone menu "bounced back open" half the time (Destin, 2026-12-10).
// The release speed was read off the last two finger positions only, and an iPhone often reports a last, still one.
import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import { releaseSpeed } from '../src/renderer/components/header/phone-session-menu';

describe('phone menu swipe: speed at release', () => {
  it('a quick flick still counts when the last report before release is a still finger', () => {
    // 120 px to the left in 80 ms, then one more report at the same place 16 ms later.
    const trail = [{ x: 0, t: 0 }, { x: -40, t: 30 }, { x: -90, t: 60 }, { x: -120, t: 80 }, { x: -120, t: 96 }];
    expect(releaseSpeed(trail, 100)).toBeLessThan(-0.5);
  });
  it('a finger that stopped and rested before letting go has no speed', () => {
    const trail = [{ x: -120, t: 0 }, { x: -120, t: 200 }, { x: -120, t: 260 }];
    expect(releaseSpeed(trail, 300)).toBe(0);
  });
  it('one position alone is no speed', () => {
    expect(releaseSpeed([{ x: -50, t: 95 }], 100)).toBe(0);
  });
  it('the menu keeps sideways touches from the browser inside its own list, but not in sideways scrollers', () => {
    const css = fs.readFileSync(path.join(__dirname, '../src/renderer/styles/globals.css'), 'utf8');
    expect(css).toContain('.session-menu[data-phone-menu] *:not(:is(.scroll-mask-x, .overflow-x-auto, .overflow-x-scroll)):not(:is(.scroll-mask-x, .overflow-x-auto, .overflow-x-scroll) *) { touch-action: pan-y; }');
    const strip = fs.readFileSync(path.join(__dirname, '../src/renderer/components/SessionStrip.tsx'), 'utf8');
    expect(strip).toContain('data-phone-menu=');
  });
});

// The phone menu's slide hint (Destin, 2026-12-14: "sliding the menu open/closed feels a bit stuttery").
describe('the phone menu slide hint', () => {
  const panel = fs.readFileSync(path.join(__dirname, '../src/renderer/components/header/phone-session-menu.tsx'), 'utf8');
  it('tells the browser the panel will move only while it slides', () => {
    expect(panel).toContain("willChange: 'transform'");
    expect(panel).toMatch(/leaving \|\| entry === 'slide' \? \{ willChange/);
  });
});
