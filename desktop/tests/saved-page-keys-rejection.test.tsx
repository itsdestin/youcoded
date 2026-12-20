// @vitest-environment jsdom
import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { SavedPageKeys } from '../src/renderer/components/pages/SavedPageKeys';

const key = { service: 'svc', address: 'a.com', usedBy: [] };
afterEach(() => { cleanup(); delete (window as any).claude; });

describe('SavedPageKeys rejections', () => {
  it('does not leak an unhandled rejection when loading fails', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    (window as any).claude = { pages: { savedKeys: () => Promise.reject(new Error('unsupported')) } };
    render(<SavedPageKeys />);
    // settle: negative — an unhandled rejection would surface a tick or two after the failed load.
    await new Promise((r) => setTimeout(r, 20));
    process.off('unhandledRejection', unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });
  it('closes the confirmation when delete rejects', async () => {
    (window as any).claude = { pages: { savedKeys: () => Promise.resolve([key]), deleteSavedKey: () => Promise.reject(new Error('drop')) } };
    render(<SavedPageKeys />);
    fireEvent.click(await screen.findByText('Delete'));
    fireEvent.click(screen.getByText('Delete key'));
    await waitFor(() => expect(screen.queryByText('Delete key')).toBeNull());
    expect(screen.getByText('Delete')).toBeTruthy();
  });
});
