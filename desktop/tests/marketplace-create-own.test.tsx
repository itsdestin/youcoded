// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';

const refresh = vi.fn(async () => {});
vi.mock('../src/renderer/state/marketplace-context', () => ({ useMarketplace: () => ({ refresh }) }));
import CreateOwnButton from '../src/renderer/components/marketplace/CreateOwnButton';

afterEach(cleanup);

describe('Create your own', () => {
  it('asks for a name, and says why when it cannot', async () => {
    const createOwn = vi.fn(async () => ({ ok: false, error: 'You already have something with that name. Choose another.' }));
    (window as any).claude = { skills: { createOwn } };
    render(<CreateOwnButton id="x" name="Inbox" />);
    fireEvent.click(screen.getByText('Create your own'));
    expect((screen.getByLabelText('Name') as HTMLInputElement).value).toBe('My Inbox');
    fireEvent.click(screen.getByText('Create'));
    await waitFor(() => expect(createOwn).toHaveBeenCalledWith('x', 'My Inbox'));
    expect(await screen.findByText(/already have something/)).toBeTruthy();
  });
});
