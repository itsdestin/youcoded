// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { LocalModelSetup } from '../src/renderer/components/first-run/LocalModelSetup';

afterEach(cleanup);

it('offers Try again when the suggested model cannot load, and asks again', async () => {
  // The backend answers null when it could not pick one.
  const localSetup = vi.fn().mockResolvedValueOnce(null).mockReturnValue(new Promise(() => {}));
  (window as any).claude = { firstRun: { localSetup } };
  render(<LocalModelSetup onBack={() => {}} />);
  fireEvent.click(await screen.findByText('Try again'));
  await waitFor(() => expect(localSetup).toHaveBeenCalledTimes(2));
  expect(screen.queryByText('Try again')).toBeNull();
});
