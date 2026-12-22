// @vitest-environment jsdom
// The pickers' "keep what the theme does" choice is named "Theme" everywhere ("Auto" reads as the app
// picking for you).
import '@testing-library/jest-dom/vitest';
import { expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { GlassSettings, LayoutSettings, LookSettings } from '../src/renderer/components/appearance/LookSettings';

const wallpaper = { background: { type: 'image', value: 'x.png' }, layout: { 'chrome-style': 'float' } } as any;

it('names the theme\'s-own choice "Theme", never "Auto"', () => {
  render(<>
    <LayoutSettings />
    <LookSettings />
    <GlassSettings active={wallpaper} raw={wallpaper} look={{}} set={() => {}} reducedEffects={false} />
  </>);
  expect(screen.getAllByText('Theme').length).toBeGreaterThan(0);
  expect(screen.queryByText('Auto')).toBeNull();
  expect(document.body.textContent).not.toMatch(/\bAuto\b/);
});
