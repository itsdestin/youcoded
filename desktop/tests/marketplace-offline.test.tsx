// @vitest-environment jsdom
// With no internet the marketplace still shows what was saved, so Install must not look (or act) as if it works.
import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import InstallFavoriteCorner from '../src/renderer/components/marketplace/InstallFavoriteCorner';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

function corner() {
  const onInstall = vi.fn();
  render(<InstallFavoriteCorner installed={false} installing={false} favorited={false} onInstall={onInstall} onToggleFavorite={() => {}} />);
  fireEvent.click(screen.getByRole('button', { name: 'Install' }));
  return onInstall;
}

describe('a tile\'s Install button', () => {
  it('does nothing and reads as unavailable while offline', () => {
    vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false);
    const onInstall = corner();
    expect(onInstall).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Install' }).getAttribute('aria-disabled')).toBe('true');
  });

  it('installs while online', () => {
    expect(corner()).toHaveBeenCalled();
  });
});
