// @vitest-environment jsdom
// Your own lists: a listing (or one part of it) goes in and out without installing anything.
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';
import ListButton from '../src/renderer/components/marketplace/ListButton';
import { resetListsForTests } from '../src/renderer/state/lists-store';

let stored: Record<string, string[]>;
beforeEach(() => {
  resetListsForTests();
  stored = { School: ['a'] };
  (window as any).claude = { skills: {
    getLists: async () => ({ ...stored }),
    setList: async (name: string, ids: string[] | null) => { if (ids) stored[name] = ids; else delete stored[name]; return { ...stored }; },
  } };
});
afterEach(cleanup);

describe('lists', () => {
  it('adds to an existing list and makes a new one', async () => {
    render(<ListButton itemKey="plugin/skill" />);
    fireEvent.click(await screen.findByLabelText('Add to list'));
    fireEvent.click(screen.getByRole('checkbox', { name: 'School' }));
    await waitFor(() => expect(stored.School).toEqual(['a', 'plugin/skill']));
    fireEvent.change(screen.getByLabelText('New list name'), { target: { value: 'Later' } });
    fireEvent.click(screen.getByText('Create'));
    await waitFor(() => expect(stored.Later).toEqual(['plugin/skill']));
  });

  it('is absent where the computer cannot keep lists', async () => {
    (window as any).claude = { skills: {} };
    render(<ListButton itemKey="x" />);
    await Promise.resolve();
    expect(screen.queryByLabelText('Add to list')).toBeNull();
  });
});
