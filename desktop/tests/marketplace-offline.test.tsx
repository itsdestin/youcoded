// @vitest-environment jsdom
// With no internet the marketplace still shows what was saved, so Install must not look (or act) as if it works.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';
import InstallFavoriteCorner from '../src/renderer/components/marketplace/InstallFavoriteCorner';
import UpdateButton from '../src/renderer/components/marketplace/UpdateButton';
import UpdateAll from '../src/renderer/components/marketplace/UpdateAll';

const update = vi.fn();
vi.mock('../src/renderer/state/marketplace-context', () => ({ useMarketplace: () => ({ update }) }));
vi.mock('../src/renderer/state/updates-store', () => ({ useUpdates: () => [{ id: 'x', kind: 'skill', name: 'X' }] }));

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

describe('the Update button', () => {
  it('is greyed while offline: an update is a download too', () => {
    vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false);
    render(<UpdateButton id="x" kind="skill" variant="button" />);
    const button = screen.getByRole('button', { name: 'Update' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(button);
    expect(update).not.toHaveBeenCalled();
  });
});

describe('Update all', () => {
  it('is greyed while offline', () => {
    vi.spyOn(window.navigator, 'onLine', 'get').mockReturnValue(false);
    render(<UpdateAll />);
    expect((screen.getByRole('button', { name: 'Update all' }) as HTMLButtonElement).disabled).toBe(true);
  });
});
