// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect } from 'vitest';
import { render } from '@testing-library/react';
import { defaultMascotPaint } from '../src/renderer/components/mascot/default-mascot-paint';
import { DEFAULT_BUDDY_RIG } from '../src/renderer/components/mascot/default-buddy-rig';
import { MascotRig } from '../src/renderer/components/mascot/MascotRig';

// WHY: exact colours are looks and are not pinned here. What is kept is structure: the bundled rig
// keeps every face and catchlight wired to its paint variable, only the bundled rig opts in, and
// community/dark themes keep their own theme tokens instead of the bundled hard colours.
describe('approved default mascot paint', () => {
  it.each(['light', 'creme'])('%s paints body, face and catchlight independently, with a rim only when small', (theme) => {
    const paint = defaultMascotPaint(theme);
    const vals = [paint['--default-mascot-body'], paint['--default-mascot-face'], paint['--default-mascot-catchlight']];
    expect(new Set(vals).size).toBe(3);
    vals.forEach(v => expect(v).not.toContain('var('));
    expect(paint['--default-mascot-rim']).toBe('none');
    expect(defaultMascotPaint(theme, true)['--default-mascot-rim']).toBe(paint['--default-mascot-face']);
  });
  it.each(['dark', 'midnight', 'community'])('preserves %s token mapping', theme => {
    const paint = defaultMascotPaint(theme, true);
    expect(paint['--default-mascot-body']).toContain('var(');
    expect(paint['--default-mascot-face']).toContain('var(');
    expect(paint['--default-mascot-catchlight']).toContain('var(');
    expect(paint['--default-mascot-rim']).toBe('none');
  });
  it('keeps all eight faces and gives every catchlight its own paint variable', () => {
    const doc = new DOMParser().parseFromString(DEFAULT_BUDDY_RIG, 'image/svg+xml');
    expect(doc.querySelectorAll('[id^="rig-face-"]')).toHaveLength(8);
    const catches = [...doc.querySelectorAll('.pupil circle')];
    expect(catches).toHaveLength(18);
    catches.forEach(c => expect(c.getAttribute('fill')).toContain('--default-mascot-catchlight'));
    expect(doc.querySelector('#rig-hand-peek-left rect')?.getAttribute('fill')).toContain('--default-mascot-body');
  });
  it('marks only the bundled rig for the small silhouette rim', () => {
    const { container } = render(<MascotRig svgUrl={null} pose="idle" reducedEffects motionRef={{ current: { vx: 0, vy: 0, dragging: false } }} />);
    expect(container.querySelector('svg')?.getAttribute('data-default-mascot')).toBe('rig');
  });
});
