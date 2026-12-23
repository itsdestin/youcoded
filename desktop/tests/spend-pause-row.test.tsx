// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import SpendPauseRow from '../src/renderer/components/assistant-settings/SpendPauseRow';
import type { AvailabilityData } from '../src/renderer/components/model/availability';

const avail = (type: string, pricing?: unknown): AvailabilityData & { loaded: boolean } => ({
  loaded: true, claudeStatus: null,
  providers: [{ id: 'p', type, label: 'P', ready: true }],
  catalog: [{ id: 'm', providerId: 'p', label: 'Mystery Model', ...(pricing ? { pricing } : {}) }],
});
const choice = { runtime: 'native' as const, providerId: 'p', modelId: 'm' };

function install(stored: number | null, set = vi.fn(async (v: number | null) => v)) {
  (window as any).claude = { native: { supported: true, getSpendPause: async () => stored, setSpendPause: set } };
  return set;
}
const input = () => screen.getByRole('combobox', { name: 'Spending pause' });
const commit = (value: string) => {
  fireEvent.change(input(), { target: { value } });
  fireEvent.keyDown(input(), { key: 'Enter' });
};

afterEach(() => { cleanup(); delete (window as any).claude; });

describe('Assistant Settings — Spending pause', () => {
  it('is off by default and saves a typed amount, then Off again', async () => {
    const save = install(null);
    render(<SpendPauseRow choice={choice} avail={avail('openrouter', { in: 1, out: 1 })} />);
    await waitFor(() => expect(input()).toBeEnabled());
    expect(input()).toHaveValue('');
    expect(input()).toHaveAttribute('placeholder', 'Off');
    commit('2.5');
    await waitFor(() => expect(save).toHaveBeenLastCalledWith(2.5));
    await waitFor(() => expect(input()).toHaveValue('$2.50'));
    await waitFor(() => expect(input()).toBeEnabled());
    fireEvent.focus(input());
    fireEvent.click(screen.getByRole('option', { name: 'Off' }));
    await waitFor(() => expect(save).toHaveBeenLastCalledWith(null));
  });

  it('rejects an amount that is not money, inline, and keeps the saved one', async () => {
    const save = install(5);
    render(<SpendPauseRow choice={choice} avail={avail('openrouter', { in: 1, out: 1 })} />);
    await waitFor(() => expect(input()).toHaveValue('$5.00'));
    commit('lots');
    expect(await screen.findByText(/Enter a dollar amount/)).toBeInTheDocument();
    expect(input()).toHaveValue('$5.00');
    expect(save).not.toHaveBeenCalled();
  });

  it('says it cannot estimate for a default model with no published price, only while on', async () => {
    install(1);
    const { unmount } = render(<SpendPauseRow choice={choice} avail={avail('openrouter')} />);
    expect(await screen.findByText(/Mystery Model has no published price/)).toBeInTheDocument();
    unmount();
    for (const data of [avail('openrouter', { in: 1, out: 1 }), avail('local-engine'), avail('chatgpt')]) {
      const view = render(<SpendPauseRow choice={choice} avail={data} />);
      await waitFor(() => expect(input()).toHaveValue('$1.00'));
      expect(screen.queryByText(/no published price/)).toBeNull();
      view.unmount();
    }
    install(null);
    render(<SpendPauseRow choice={choice} avail={avail('openrouter')} />);
    await waitFor(() => expect(input()).toBeEnabled());
    expect(screen.queryByText(/no published price/)).toBeNull();
  });
});
