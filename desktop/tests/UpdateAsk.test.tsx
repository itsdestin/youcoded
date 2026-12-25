// @vitest-environment jsdom
// An update that adds an ability, or replaces the person's own changes, asks first; "Update all"
// leaves those alone.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor } from '@testing-library/react';

const update = vi.fn(async (id: string, _kind: string, confirmed?: boolean) => (id === 'bold' && !confirmed
  ? { ok: false, needsOk: { id, name: 'Bold', kind: 'skill', abilities: ['Connects to the internet'] } }
  : { ok: true }));
vi.mock('../src/renderer/state/marketplace-context', async (importOriginal) => ({
  ...await importOriginal<typeof import('../src/renderer/state/marketplace-context')>(),
  useMarketplace: () => ({ update }),
}));

import UpdateButton from '../src/renderer/components/marketplace/UpdateButton';
import UpdateAll from '../src/renderer/components/marketplace/UpdateAll';
import { resetUpdatesForTests } from '../src/renderer/state/updates-store';

beforeEach(() => {
  resetUpdatesForTests();
  update.mockClear();
  (window as any).claude = { skills: { updates: async () => ({ updates: [
    { id: 'plain', name: 'Plain', kind: 'skill' },
    { id: 'bold', name: 'Bold', kind: 'skill', abilities: ['Connects to the internet'] },
    { id: 'mine', name: 'Mine', kind: 'skill', changed: true },
  ] }) } };
});
afterEach(cleanup);

describe('asking before an update', () => {
  it('updates at once when nothing new is asked', async () => {
    render(<UpdateButton id="plain" kind="skill" />);
    fireEvent.click(screen.getByText('Update'));
    await waitFor(() => expect(update).toHaveBeenCalledWith('plain', 'skill'));
  });

  it('says what the new version can do and waits for a yes', async () => {
    render(<><UpdateButton id="bold" kind="skill" /><UpdateAll /></>);
    await screen.findByText(/Bold, Mine need your OK/);
    fireEvent.click(screen.getByText('Update'));
    expect(await screen.findByText('Connects to the internet')).toBeTruthy();
    fireEvent.click(screen.getByText('Keep mine'));
    expect(update).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByText('Update'));
    await screen.findByText('Connects to the internet');
    fireEvent.click(screen.getAllByText('Update').at(-1)!);
    await waitFor(() => expect(update).toHaveBeenCalledWith('bold', 'skill', true));
  });

  it('Update all skips the ones that need a yes', async () => {
    render(<UpdateAll />);
    fireEvent.click(await screen.findByText('Update all'));
    await waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(update).toHaveBeenCalledWith('plain', 'skill');
  });
});
