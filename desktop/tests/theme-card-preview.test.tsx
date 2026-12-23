// @vitest-environment jsdom
// The Appearance theme card's picture. Installing a community theme never downloads
// preview.png, so the card tries the theme library's copy before the gradient.
import { describe, it, expect, afterEach } from 'vitest';
import { render, fireEvent, cleanup } from '@testing-library/react';
import { ThemeCard } from '../src/renderer/components/appearance/ThemeCard';
import type { LoadedTheme } from '../src/renderer/themes/theme-types';

afterEach(cleanup);

const tokens = { canvas: '#111111', accent: '#ff0066', fg: '#eeeeee' } as unknown as LoadedTheme['tokens'];
const community = { slug: 'meadow-mist', name: 'Meadow Mist', source: 'community', tokens } as unknown as LoadedTheme;
const LIBRARY = 'https://raw.githubusercontent.com/itsdestin/wecoded-themes/main/themes/meadow-mist/preview.png';

function card(fallbackPreview?: string, previewPending?: boolean) {
  return render(
    <ThemeCard theme={community} active={false} favorite onSelect={() => {}} onToggleFavorite={() => {}} fallbackPreview={fallbackPreview} previewPending={previewPending} />,
  );
}

describe('ThemeCard preview', () => {
  it('shows the theme\'s own preview.png first', () => {
    const { container } = card(LIBRARY);
    expect(container.querySelector('img')?.getAttribute('src')).toBe('theme-asset://meadow-mist/preview.png');
  });

  it('falls back to the theme library\'s copy when the own preview is missing', () => {
    const { container } = card(LIBRARY);
    fireEvent.error(container.querySelector('img')!);
    expect(container.querySelector('img')?.getAttribute('src')).toBe(LIBRARY);
  });

  it('draws the colour gradient only when both pictures fail', () => {
    const { container } = card(LIBRARY);
    fireEvent.error(container.querySelector('img')!);
    fireEvent.error(container.querySelector('img')!);
    expect(container.querySelector('img')).toBeNull();
  });

  // Until the library answers, no gradient flash that its picture would replace.
  it('shows a plain frame, not the gradient, while the library has not answered', () => {
    const { container, rerender } = card(undefined, true);
    fireEvent.error(container.querySelector('img')!);
    const frame = container.querySelector('.aspect-video > div') as HTMLElement;
    expect(frame.style.background).toBe('');
    rerender(<ThemeCard theme={community} active={false} favorite onSelect={() => {}} onToggleFavorite={() => {}} fallbackPreview={LIBRARY} previewPending={false} />);
    expect(container.querySelector('img')?.getAttribute('src')).toBe(LIBRARY);
  });

  it('draws the gradient once the library has answered without a picture', () => {
    const { container } = card(undefined, false);
    fireEvent.error(container.querySelector('img')!);
    const frame = container.querySelector('.aspect-video > div') as HTMLElement;
    expect(frame.style.background).not.toBe(''); // the gradient is drawn (it is empty while the library has not answered)
  });

  it('keeps the star visible without hovering (touch has no hover)', () => {
    const { getByLabelText } = card();
    const star = getByLabelText('Remove Meadow Mist from favorites');
    // Looks (hover-only fade) are judged on the screenshot; here the star is simply present and pressable.
    expect(star).toBeTruthy();
    expect(star.closest('button')?.disabled ?? false).toBe(false);
  });
});
