// @vitest-environment jsdom
// A failed read of the search options must say so, not drop the Tavily and Exa rows silently.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, fireEvent, act, screen, waitFor } from '@testing-library/react';
import { SearchProvidersBlock } from '../src/renderer/components/ModelProviderBlocks';

afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('Web search options when the read fails', () => {
  it('says it could not load, offers Try again, and brings the rows back after it', async () => {
    const list = vi.fn()
      .mockRejectedValueOnce(new Error('service down'))
      .mockResolvedValue([{ id: 'tavily', label: 'Tavily', hasKey: false }]);
    (globalThis as any).window.claude = { search: { list } };
    render(<SearchProvidersBlock />);
    await waitFor(() => expect(screen.getByText(/Couldn't load the search options/)).toBeTruthy());
    await act(async () => { fireEvent.click(screen.getByText('Try again')); });
    await waitFor(() => expect(screen.getByText('Tavily')).toBeTruthy());
    expect(screen.queryByText(/Couldn't load the search options/)).toBeNull();
  });
});

it('a key that cannot be stored says why, without the bridge wrapper', async () => {
  (globalThis as any).window.claude = { search: {
    list: async () => [{ id: 'tavily', label: 'Tavily', hasKey: false }],
    test: async () => ({ ok: true, message: 'ok' }),
    setKey: async () => { throw new Error("Error invoking remote method 'search:set-key': Error: Secure key storage is currently unavailable."); },
  } };
  render(<SearchProvidersBlock />);
  fireEvent.click(await screen.findByRole('button', { name: 'Add key' }));
  fireEvent.change(screen.getByLabelText('Tavily API key'), { target: { value: 'tvly-x' } });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
  expect(screen.getByText('Secure key storage is currently unavailable.')).toBeTruthy();
});
