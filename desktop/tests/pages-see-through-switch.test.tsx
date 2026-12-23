// @vitest-environment jsdom
// "Show theme background behind pages": when it cannot apply, the switch SHOWS off and disabled (never
// a greyed ON) with a note, and the saved choice is untouched.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';

const theme = vi.hoisted(() => ({ pagesSeeThrough: true, setPagesSeeThrough: vi.fn() }));
// Only the two fields this switch reads are faked; everything else (the page band's colours) stays the real default.
vi.mock('../src/renderer/state/theme-context', async (orig) => {
  const real = await orig<typeof import('../src/renderer/state/theme-context')>();
  return { ...real, useTheme: () => ({ ...real.useTheme(), ...theme }) };
});
import { GlassSettings } from '../src/renderer/components/appearance/LookSettings';
const wallpaper = { background: { type: 'image', value: 'x.png' }, layout: { 'chrome-style': 'float' } } as any;
const framedWallpaper = { background: { type: 'image', value: 'x.png' } } as any;
const plain = { background: { type: 'solid' } } as any;
function glassRow(active: any, raw: any = active) {
  return render(<GlassSettings active={active} raw={raw} look={{}} set={() => {}} reducedEffects={false} />);
}
const sw = () => screen.getByRole('switch', { name: 'Show theme background behind pages' });

describe('the switch when it cannot apply', () => {
  it('shows saved ON as ON where it works', () => {
    theme.pagesSeeThrough = true;
    glassRow(wallpaper);
    expect(sw()).toBeChecked(); expect(sw()).toBeEnabled();
  });
  it('Framed layout: reads OFF and disabled, says what would work, and leaves the saved choice alone', () => {
    theme.pagesSeeThrough = true; theme.setPagesSeeThrough.mockClear();
    glassRow(framedWallpaper);
    expect(sw()).not.toBeChecked(); expect(sw()).toBeDisabled();
    expect(screen.getByText(/Floating bars.*Minimalist/)).toBeInTheDocument();
    expect(theme.setPagesSeeThrough).not.toHaveBeenCalled();
  });
  it('no wallpaper: reads OFF and disabled with the reason', () => {
    theme.pagesSeeThrough = true;
    glassRow(plain);
    expect(sw()).not.toBeChecked(); expect(sw()).toBeDisabled();
    expect(screen.getAllByText(/no wallpaper/i).length).toBeGreaterThan(0);
  });
});

describe('the glass sliders beside the switch', () => {
  it('Fine-tune starts from the glass the theme paints and keeps the rest of it when one slider moves', () => {
    const set = vi.fn();
    render(<GlassSettings active={wallpaper} raw={wallpaper} look={{}} set={set} reducedEffects={false} />);
    fireEvent.click(screen.getByText('Fine-tune glass'));
    fireEvent.change(screen.getByLabelText('Bubble opacity'), { target: { value: '0.8' } });
    // This theme declares no glass, so its panels are solid and unblurred on screen.
    expect(set).toHaveBeenLastCalledWith(expect.objectContaining({
      glassCustom: expect.objectContaining({ 'panels-blur': 0, 'panels-opacity': 1, 'bubble-blur': 0, 'bubble-opacity': 0.8 }),
    }));
  });
});
