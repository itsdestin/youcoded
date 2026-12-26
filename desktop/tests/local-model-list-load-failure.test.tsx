// @vitest-environment jsdom
// An unreadable installed or recommended list must say so, or downloaded models look gone.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, fireEvent, act, screen, waitFor } from '@testing-library/react';
import { LocalModelBrowser } from '../src/renderer/components/LocalModelBrowser';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('Local models list when a read fails', () => {
  it('says the list did not load, offers Try again, and does not say no models match', async () => {
    const installed = vi.fn()
      .mockRejectedValueOnce(new Error('disk unreadable'))
      .mockResolvedValue([]);
    (globalThis as any).window.claude = {
      native: { supported: true },
      models: {
        installed,
        curated: vi.fn().mockResolvedValue([]),
        onDownloadProgress: vi.fn().mockReturnValue(() => {}),
      },
    };
    render(<LocalModelBrowser />);
    await waitFor(() => expect(screen.getByRole('alert')).toBeTruthy()); // the list-failed notice, with Try again
    expect(screen.queryByText(/No models match/)).toBeNull();
    await act(async () => { fireEvent.click(screen.getByText('Try again')); });
    await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
    expect(installed).toHaveBeenCalledTimes(2);
  });
});
