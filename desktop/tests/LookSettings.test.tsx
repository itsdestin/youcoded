// @vitest-environment jsdom
// The pickers' "keep what the theme does" choice is named "Theme" everywhere ("Auto" reads as the app
// picking for you).
import '@testing-library/jest-dom/vitest';
import { expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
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

it('Fine-tune starts from the glass the theme paints and keeps the rest of it when one slider moves', () => {
  cleanup();
  const set = vi.fn();
  render(<GlassSettings active={wallpaper} raw={wallpaper} look={{}} set={set} reducedEffects={false} />);
  fireEvent.click(screen.getByText('Fine-tune glass'));
  fireEvent.change(screen.getByLabelText('Bubble opacity'), { target: { value: '0.8' } });
  // This theme declares no glass, so its panels are solid and unblurred on screen.
  expect(set).toHaveBeenLastCalledWith(expect.objectContaining({
    glassCustom: expect.objectContaining({ 'panels-blur': 0, 'panels-opacity': 1, 'bubble-blur': 0, 'bubble-opacity': 0.8 }),
  }));
});
