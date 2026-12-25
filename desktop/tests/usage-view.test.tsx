// @vitest-environment jsdom
// Usage view (card #231): what a usage or cost chip opens, and what the view says in each state.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import StatusBar from '../src/renderer/components/StatusBar';
import { UsageView } from '../src/renderer/components/usage/UsageView';
import { makeStoreWrapper } from './helpers/chat-store-harness';
import { usageAccountsFixture, usageHistoryFixture } from '../src/renderer/dev/workbench/fixtures/usage';
import type { UsageAccounts, UsageHistory } from '../src/shared/usage-types';

const openExternal = vi.fn(async () => {});
function bridge(history: () => Promise<UsageHistory | null>, accounts: UsageAccounts = {}) {
  (window as any).claude = {
    tags: { list: async () => [] },
    session: { getMeta: async () => ({}) },
    on: { tagsChanged: () => () => {}, sessionMetaChanged: () => () => {} },
    shell: { openExternal },
    usage: { supported: true, history, accounts: async () => accounts },
  };
}
const nothing = (): UsageHistory => usageHistoryFixture(true);
const only = (entries: UsageHistory['days'][number]['entries']): UsageHistory => {
  const h = nothing();
  h.days[h.days.length - 1].entries = entries;
  return h;
};

beforeEach(() => {
  (window as any).localStorage = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
  openExternal.mockClear();
});
afterEach(cleanup);

describe('UsageView states', () => {
  it('says it is counting from today when there is nothing yet', async () => {
    bridge(async () => nothing());
    render(<UsageView />);
    expect(await screen.findByText('No usage yet. Counting from today.')).toBeInTheDocument();
  });

  it('says the totals could not be read, and reads again on Try again', async () => {
    let fail = true;
    bridge(async () => { if (fail) throw new Error('EACCES'); return nothing(); });
    render(<UsageView />);
    expect(await screen.findByText("Your usage totals couldn't be read.")).toBeInTheDocument();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('No usage yet. Counting from today.')).toBeInTheDocument();
  });

  it('gives an account with no limits its amounts and no limit bar or line', async () => {
    bridge(async () => only([{ provider: 'local', model: 'Qwen', tokens: 1500, costUsd: null, estimateUsd: null }]));
    render(<UsageView />);
    expect(await screen.findByText('Qwen')).toBeInTheDocument();
    expect(screen.getByRole('tab', { name: 'Local' })).toBeInTheDocument();
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(screen.queryByText(/limit/)).toBeNull();
  });

  it('labels a plan\u2019s dollar figure an estimate', async () => {
    bridge(async () => only([{ provider: 'claude-code', model: 'Sonnet', tokens: 2_000_000, costUsd: null, estimateUsd: 7 }]));
    render(<UsageView />);
    expect(await screen.findByText(/worth ≈ \$7\.00 at pay-per-use prices \(estimate\)/)).toBeInTheDocument();
  });

  it('never shows a price it does not have as $0', async () => {
    bridge(async () => only([{ provider: 'api', model: 'mystery', tokens: 1500, costUsd: null, estimateUsd: null, unpriced: true }]));
    render(<UsageView />);
    expect(await screen.findByText('1.5k · price not listed')).toBeInTheDocument();
    expect(screen.queryByText(/\$0/)).toBeNull();
  });

  it('shows one account at a time: its bars, ChatGPT\u2019s extras, OpenRouter\u2019s credit', async () => {
    window.history.replaceState(null, '', '?openrouter=verified');
    bridge(async () => usageHistoryFixture(false), usageAccountsFixture(false));
    render(<UsageView initial="chatgpt" />);
    expect(await screen.findByText('Extra credits')).toBeInTheDocument();
    expect(screen.getByText(/GPT-6 Sol's own limit/)).toBeInTheDocument();
    expect(screen.queryByText('Credit left')).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: 'OpenRouter' }));
    expect(screen.getByText('Credit left')).toBeInTheDocument();
    expect(screen.getByText('$12.40')).toBeInTheDocument();
    expect(screen.queryByRole('progressbar')).toBeNull();
    window.history.replaceState(null, '', '/');
  });

  it('keeps the website one button away', async () => {
    bridge(async () => usageHistoryFixture(false));
    render(<UsageView initial="claude-code" />);
    fireEvent.click(await screen.findByRole('button', { name: 'claude.ai ↗' }));
    expect(openExternal).toHaveBeenCalledWith('https://claude.ai/settings/usage');
  });
});

describe('a first-time or unlucky click still has its way out', () => {
  it('keeps the website and Manage accounts when there is nothing yet', async () => {
    bridge(async () => nothing());
    render(<UsageView initial="claude-code" onManage={() => {}} />);
    expect(await screen.findByText('No usage yet. Counting from today.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'claude.ai ↗' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Manage accounts' })).toBeInTheDocument();
  });

  it('keeps them when the totals cannot be read', async () => {
    bridge(async () => { throw new Error('EACCES'); });
    render(<UsageView initial="claude-code" onManage={() => {}} />);
    expect(await screen.findByRole('button', { name: 'Try again' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'claude.ai ↗' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Manage accounts' })).toBeInTheDocument();
  });

  it('opens on the account that was clicked even with nothing counted for it', async () => {
    bridge(async () => only([{ provider: 'claude-code', model: 'Sonnet', tokens: 10, costUsd: null, estimateUsd: null }]));
    render(<UsageView initial="openrouter" />);
    expect(await screen.findByRole('tab', { name: 'OpenRouter' })).toHaveAttribute('aria-selected', 'true');
    expect(screen.getByText('Nothing used in this time.')).toBeInTheDocument();
  });
});

describe('the status bar chips', () => {
  const statusData = {
    usage: { five_hour: { utilization: 42, resets_at: new Date(Date.now() + 3_600_000).toISOString() } },
    updateStatus: null, announcement: null, contextPercent: null, gitBranch: null,
    sessionStats: { costUsd: 0.42 }, syncWarnings: [],
  } as any;
  const bar = () => render(<StatusBar statusData={statusData} provider="claude" sessionId="s1" />, { wrapper: makeStoreWrapper(['s1']).wrapper });

  it('open the Usage window on this chat\u2019s account instead of the website', async () => {
    bridge(async () => usageHistoryFixture(false));
    bar();
    fireEvent.click(screen.getByRole('button', { name: /5h:/ }));
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Claude Code' })).toHaveAttribute('aria-selected', 'true'));
    expect(screen.getByRole('button', { name: 'Manage accounts' })).toBeInTheDocument();
    expect(openExternal).not.toHaveBeenCalled();
  });

  it('the cost chip opens it too', async () => {
    // The cost chip is opt-in (Customize status bar).
    (window as any).localStorage.getItem = (k: string) => (k === 'youcoded-statusbar-widgets' ? '["session-cost","usage-5h"]' : null);
    bridge(async () => usageHistoryFixture(false));
    bar();
    fireEvent.click(screen.getByRole('button', { name: /Cost:/ }));
    expect(await screen.findByRole('dialog')).toBeInTheDocument();
  });

  it('on a phone or browser the chips keep doing what they did', () => {
    (window as any).localStorage.getItem = (k: string) => (k === 'youcoded-statusbar-widgets' ? '["session-cost","usage-5h"]' : null);
    bridge(async () => usageHistoryFixture(false));
    (window as any).claude.usage.supported = false;
    bar();
    expect(screen.queryByRole('button', { name: /Cost:/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /5h:/ }));
    expect(openExternal).toHaveBeenCalledWith('https://claude.ai/settings/usage');
  });
});
