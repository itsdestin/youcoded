// @vitest-environment jsdom
// A viewer whose code never arrived stays failed until the page is reloaded (React.lazy keeps the rejection).
import { describe, it, expect, vi, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ViewerErrorBoundary } from '../src/renderer/components/artifact-views/ViewerErrorBoundary';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const failWith = (message: string) => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const Broken = () => { throw new Error(message); };
  render(<ViewerErrorBoundary path="a.pdf"><Broken /></ViewerErrorBoundary>);
};

describe('ViewerErrorBoundary', () => {
  it.each([
    'Failed to fetch dynamically imported module: http://host/assets/PdfView-abc.js',
    'error loading dynamically imported module: http://host/assets/PdfView-abc.js',
    'Importing a module script failed.',
  ])('reloads the page when the viewer’s code failed to load (%s)', async (message) => {
    const reload = vi.fn();
    vi.stubGlobal('location', { reload });
    failWith(message);
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  });

  it('keeps the app on screen when the computer cannot be reached', async () => {
    const reload = vi.fn();
    const fetched = vi.fn().mockRejectedValue(new TypeError('offline'));
    vi.stubGlobal('location', { reload, protocol: 'http:', href: 'http://host/' });
    vi.stubGlobal('fetch', fetched);
    failWith('Importing a module script failed.');
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    await waitFor(() => expect(fetched).toHaveBeenCalled());
    await new Promise((r) => setTimeout(r, 0));
    expect(reload).not.toHaveBeenCalled();
  });

  it('offers Try again for any other crash', () => {
    failWith('boom');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Reload' })).toBeNull();
  });
});
