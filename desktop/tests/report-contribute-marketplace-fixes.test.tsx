// @vitest-environment jsdom
// Contributing, ticket and marketplace prompts say what is needed and what really happened.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';

let signedIn = false;
vi.mock('../src/renderer/state/account-context', () => ({
  useAccount: () => ({ signedIn, user: null, signInPending: false, signInError: null, startSignIn: vi.fn(), cancelSignIn: vi.fn(), signOut: vi.fn() }),
  signInFailureText: () => '',
}));
vi.mock('../src/renderer/state/theme-context', () => ({
  useTheme: () => ({ allThemes: [{ slug: 'sunset', name: 'Sunset', dark: true, tokens: { canvas: '#000', accent: '#f00', fg: '#fff', 'fg-muted': '#999' } }] }),
}));
vi.mock('../src/renderer/components/marketplace/CommentList', () => ({ default: () => null }));
vi.mock('../src/renderer/state/marketplace-stats-context', () => ({ useMarketplaceStats: () => ({ plugins: {}, themes: {}, refresh: vi.fn(), applyThumbs: vi.fn(), loading: false }) }));

import { ContributePopup } from '../src/renderer/components/development/ContributePopup';
import { BugReportPopup } from '../src/renderer/components/development/BugReportPopup';
import MarketplaceAuthChip from '../src/renderer/components/marketplace/MarketplaceAuthChip';
import SignInPromptModal from '../src/renderer/components/marketplace/SignInPromptModal';
import ReportItemButton from '../src/renderer/components/marketplace/ReportItemButton';
import FeedbackSection from '../src/renderer/components/marketplace/FeedbackSection';
import ThemeShareSheet from '../src/renderer/components/ThemeShareSheet';

const ready = () => Promise.resolve({ state: 'ready' as const, path: '/home/you/YouCoded/Development/a-very-long-folder-name' });
const idle = () => Promise.resolve({ state: 'idle' as const });
const claude = (state: string, extra: Record<string, unknown> = {}) => ({
  claudeCode: { status: vi.fn(async () => ({ state })), install: vi.fn(async () => ({ success: true })) },
  ...extra,
});
const set = (c: unknown) => { (window as any).claude = c; };

beforeEach(() => { signedIn = false; window.history.replaceState({}, '', '/?mode=workbench'); });
afterEach(cleanup);

describe('Contribute without Claude Code', () => {
  it('says it is needed on the first screen, and offers Install instead of the download', async () => {
    const c = claude('not-installed', { dev: { setupStatus: idle, setupWorkspace: vi.fn() } });
    set(c);
    render(<ContributePopup open onClose={() => {}} />);
    expect(await screen.findByText(/Claude Code is needed/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Download YouCoded’s code' })).toBeNull();
    c.claudeCode.status.mockResolvedValue({ state: 'signed-out' });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Install' })); });
    expect(c.claudeCode.install).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Download YouCoded’s code' })).toBeTruthy();
  });

  it('does not offer to open a conversation when the code is already there', async () => {
    set(claude('not-installed', { dev: { setupStatus: ready, openSessionIn: vi.fn() } }));
    render(<ContributePopup open onClose={() => {}} />);
    expect(await screen.findByText(/Claude Code is needed/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Open it' })).toBeNull();
  });

  it('keeps the long folder path inside its box', async () => {
    set(claude('signed-in', { dev: { setupStatus: ready } }));
    render(<ContributePopup open onClose={() => {}} />);
    expect((await screen.findByText(/a-very-long-folder-name/)).className).toContain('break-all');
  });
});

const toReview = (kind: 'Bug' | 'Feature' = 'Bug') => {
  render(<BugReportPopup open onClose={() => {}} />);
  if (kind === 'Feature') fireEvent.click(screen.getByRole('tab', { name: 'Feature' }));
  fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'T' } });
  fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'D' } });
};

describe('the ticket hand-over', () => {
  it('calls a feature a feature, not a fix', async () => {
    set(claude('signed-in', { dev: { setupStatus: ready, openSessionIn: vi.fn(async () => ({ id: 's' })), clearSetupStatus: vi.fn(async () => {}) } }));
    toReview('Feature');
    fireEvent.click(screen.getByRole('button', { name: 'Review ticket' }));
    fireEvent.click(screen.getByRole('button', { name: 'Optional AI help' }));
    fireEvent.click(screen.getByRole('button', { name: 'Let your assistant try to build it' }));
    await act(async () => {});
    await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: 'Start' }).pop()!); });
    expect(screen.getByText(/working on your feature in a new conversation/)).toBeTruthy();
    expect(screen.queryByText(/working on a fix/)).toBeNull();
  });
});

describe('a second ticket handed over', () => {
  it('starts from the first screen, not the last download’s spinner', async () => {
    set(claude('signed-in', { dev: {
      setupStatus: idle,
      setupWorkspace: vi.fn(async () => ({ ok: true, path: '/w' })),
      openSessionIn: vi.fn(async () => ({ id: 's' })), clearSetupStatus: vi.fn(async () => {}),
    } }));
    const popup = (open: boolean) => <BugReportPopup open={open} onClose={() => {}} />;
    const view = render(popup(true));
    const handOver = async () => {
      fireEvent.change(screen.getByLabelText('Title'), { target: { value: 'T' } });
      fireEvent.change(screen.getByLabelText('Description'), { target: { value: 'D' } });
      fireEvent.click(screen.getByRole('button', { name: 'Review ticket' }));
      const start = 'Let your assistant try to fix it';
      if (!screen.queryByRole('button', { name: start })) fireEvent.click(screen.getByRole('button', { name: 'Optional AI help' }));
      fireEvent.click(screen.getByRole('button', { name: start }));
      await act(async () => {});
    };
    await handOver();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Download and start' })); });
    expect(screen.getByText(/working on a fix/)).toBeTruthy();
    // Closed and opened again, the ticket is back at its draft.
    view.rerender(popup(false));
    view.rerender(popup(true));
    await handOver();
    expect(screen.getByRole('button', { name: 'Download and start' })).toBeTruthy();
  });
});

describe('recent logs to review', () => {
  it('reads one line per entry, in a box that fits them and stops growing', async () => {
    const raw = JSON.stringify({ ts: '2026-12-23T14:03:02.123Z', level: 'WARN', component: 'dev', msg: 'no rewrite', pid: 42, error: 'first\n  second' }) + '\nplain line';
    set({ dev: { logTail: vi.fn().mockResolvedValue(raw) } });
    toReview();
    fireEvent.click(screen.getByRole('switch', { name: 'Include recent logs' }));
    await act(async () => {});
    fireEvent.click(screen.getByRole('button', { name: 'Review ticket' }));
    fireEvent.click(screen.getByRole('button', { name: /^Recent logs/ }));
    const box = screen.getByLabelText('Logs to review') as HTMLTextAreaElement;
    expect(box.value).toBe('2026-12-23 14:03:02 WARN dev: no rewrite · error=first second\nplain line');
    // Sized by its text where the browser can, by its line count where it cannot; never past max-h-72.
    expect(box.className).toContain('field-sizing-content');
    expect(box.className).toContain('max-h-72');
    expect(box.className).not.toMatch(/(^| )h-72/);
    expect(box.rows).toBe(2);
  });
});

describe('marketplace words', () => {
  it('says Sign in beside the GitHub mark while signed out', () => {
    set({});
    render(<MarketplaceAuthChip />);
    expect(screen.getByText('Sign in')).toBeTruthy();
    cleanup();
    signedIn = true;
    render(<MarketplaceAuthChip />);
    expect(screen.queryByText('Sign in')).toBeNull();
  });

  it('says a free GitHub account is needed to like, vote, comment or report', () => {
    set({});
    render(<SignInPromptModal open onClose={() => {}} title="Sign in to like themes" message="m" />);
    expect(document.body.textContent).toContain('needs a free GitHub account');
    cleanup();
    render(<ReportItemButton kind="theme" itemId="x" name="X" />);
    fireEvent.click(screen.getByRole('button', { name: 'Report X' }));
    expect(document.body.textContent).toContain('needs a free GitHub account');
  });

  it('says a comment is public and cannot be removed one by one', () => {
    set({ marketplaceApi: {} });
    render(<FeedbackSection pluginId="p1" installed part="comments" />);
    expect(screen.getByText(/public under your name/).textContent).toContain('can’t be removed one by one');
  });

  it('says publishing needs a free GitHub account and cannot be undone from the app', async () => {
    set({ github: { status: async () => ({ authed: false }) }, theme: { marketplace: { generatePreview: async () => null, resolvePublishState: async () => ({ kind: 'draft' }) } } });
    render(<ThemeShareSheet themeSlug="sunset" onClose={() => {}} />);
    await act(async () => {});
    expect(document.body.textContent).toContain('needs a free GitHub account');
    expect(document.body.textContent).toContain('can’t take it down from inside the app');
  });
});
