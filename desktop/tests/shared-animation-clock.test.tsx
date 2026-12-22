// @vitest-environment jsdom
// Looping marks that appear at different moments must change frame together, or the screen redraws once per mark.
import { describe, it, expect, afterEach } from 'vitest';
import { render, cleanup } from '@testing-library/react';
import { SessionDot } from '../src/renderer/components/header/session-marks';
import BrailleSpinner from '../src/renderer/components/BrailleSpinner';

afterEach(cleanup);

/** jsdom runs no CSS animations: give the element one, then say it started. */
function startFakeAnimation(el: Element) {
  const anim = { startTime: 1234 as number | null };
  (el as unknown as { getAnimations: () => unknown[] }).getAnimations = () => [anim];
  // React picks the prefixed event name where the DOM has no AnimationEvent (jsdom).
  for (const type of ['animationstart', 'webkitAnimationStart']) el.dispatchEvent(new Event(type, { bubbles: true }));
  return anim;
}

describe('shared animation clock', () => {
  it('puts a breathing status dot on the page clock when its pulse starts', () => {
    const r = render(<SessionDot color="green" isActive />);
    expect(startFakeAnimation(r.container.querySelector('.session-dot')!).startTime).toBe(0);
  });

  it('does the same for a spinner, so spinners that started apart stay in step', () => {
    const r = render(<BrailleSpinner />);
    const outer = r.container.querySelector('.braille-spinner')!;
    expect(startFakeAnimation(outer).startTime).toBe(0);
  });
});
