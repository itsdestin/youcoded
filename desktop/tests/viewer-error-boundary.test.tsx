// @vitest-environment jsdom
// A viewer whose code never arrived stays failed until the page is reloaded (React.lazy keeps the rejection).
import { describe, it, expect, vi, afterEach } from 'vitest';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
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
  ])('reloads the page when the viewer’s code failed to load (%s)', (message) => {
    const reload = vi.fn();
    vi.stubGlobal('location', { reload });
    failWith(message);
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it('offers Try again for any other crash', () => {
    failWith('boom');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Reload' })).toBeNull();
  });
});
