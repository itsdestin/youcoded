// @vitest-environment jsdom
// The page approval screen must not quietly lie: an address that reads as somebody else's site, or an
// Allow that failed silently (with no keychain the secrets store refuses and nothing is recorded).
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, screen, fireEvent, waitFor } from '@testing-library/react';
import { PageApproval } from '../src/renderer/components/pages/page-connections';
import { FieldError } from '../src/renderer/components/ui';
import type { PageApproveResult, PageSummary } from '../src/shared/pages-types';

afterEach(() => { cleanup(); delete (window as { claude?: unknown }).claude; });

const page = (connections: PageSummary['connections']): PageSummary => ({
  id: 'personal:weather', name: 'Weather', description: '', icon: 'page',
  home: { kind: 'personal' }, pinned: false, updatedAt: '', htmlStamp: 1, connections,
});

function withBridge(approve: (id: string, keys: Record<string, string>) => Promise<PageApproveResult>) {
  (window as unknown as { claude: unknown }).claude = { pages: { approve } };
}

describe('the approval screen', () => {
  it('emphasises the website that would receive the request', () => {
    render(<PageApproval page={page([{ id: 'p', kind: 'public', address: 'api.openweathermap.org.evil.example', approved: false }])} onNotNow={() => {}} />);
    // The address is still written out in full, and the part that decides who
    // is reached is the part marked.
    expect(screen.getByText(/Read public information from/)).toHaveTextContent('api.openweathermap.org.evil.example');
    expect(document.querySelector('[data-page-address]')?.getAttribute('data-page-address')).toBe('evil.example');
    // Emphasis is the whole mechanism here, so it is pinned rather than
    // assumed: the site solid, the part in front of it dimmed away.
    expect(screen.getByText('evil.example').className).toContain('font-medium');
    expect(screen.getByText('api.openweathermap.org.').className).toContain('text-fg-dim');
  });

  it('tells the person when a home device page asks for a live connection or camera video, and only then', () => {
    const base = { id: 'ha', kind: 'device' as const, service: 'Home Assistant', address: '192.168.0.50:8123', access: 'full' as const, needsKey: true, approved: false };
    const vp = { targetPrefix: 'camera.', send: '{"offer":{{offer}}}', answer: 'a', candidate: 'c', failed: 'f' };
    const { unmount } = render(<PageApproval page={page([{ ...base, socketHello: '{"type":"auth","access_token":"{{key}}"}', socketReady: 'auth_ok', videoProfile: vp }])} onNotNow={() => {}} />);
    expect(screen.getByText('Keeps a live connection open for instant updates.')).toBeInTheDocument();
    expect(screen.getByText('Can play camera video through the app.')).toBeInTheDocument();
    unmount();
    render(<PageApproval page={page([{ ...base, socketHello: '{"type":"auth","access_token":"{{key}}"}' }])} onNotNow={() => {}} />);
    expect(screen.getByText('Keeps a live connection open for instant updates.')).toBeInTheDocument();
    expect(screen.queryByText(/camera video/)).toBeNull();
    cleanup();
    render(<PageApproval page={page([{ ...base }])} onNotNow={() => {}} />);
    expect(document.querySelector('[data-device-extra]')).toBeNull();
  });

  it('says what Plaid is at its key step, and names the page author only for the page’s own steps', () => {
    const plaid = { id: 'bank', kind: 'plaid' as const, environment: 'production' as const, approved: false };
    render(<PageApproval page={page([plaid])} onNotNow={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(screen.getByText(/apply to Plaid for access/)).toBeInTheDocument();
    expect(screen.getByText('Where to find it:')).toBeInTheDocument();
    expect(screen.queryByText(/page's author/)).toBeNull();
    cleanup();
    render(<PageApproval page={page([{ ...plaid, keyHelp: { steps: ['Ask your bank.'] } }])} onNotNow={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(screen.getByText("Where to find it, from this page's author:")).toBeInTheDocument();
  });

  // A short field error is the shared FieldError, never a plain grey line.
  it('shows a bad device address as the shared field error under the address box', () => {
    const { container } = render(<FieldError as="div" size="2xs">x</FieldError>);
    const shared = (container.firstChild as HTMLElement).className;
    cleanup();
    render(<PageApproval page={page([{ id: 'ha', kind: 'device', service: 'Home Assistant', address: '192.168.0.50:8123', access: 'full', needsKey: false, approved: false }])} onNotNow={() => {}} />);
    expect(screen.queryByRole('alert')).toBeNull();
    fireEvent.change(document.querySelector('[data-device-address-field] input') as HTMLInputElement, { target: { value: 'localhost:8123' } });
    const alert = screen.getByRole('alert');
    expect(alert).toHaveTextContent('That address is this computer, not a device in your home.');
    expect(alert.className).toBe(shared);
  });

  // After a wrong key the person removes the connection and connects again; the card offered the same key.
  it('asks for a new key when the saved one was refused, and still lets them pick the saved one', () => {
    render(<PageApproval page={page([{ id: 'w', kind: 'key', service: 'Weather Co', address: 'api.weather.example', access: 'lookup', placement: { in: 'query', name: 'k' }, savedKey: true, keyRefused: true, approved: false } as never])} onNotNow={() => {}} />);
    expect(screen.getByText("Weather Co refused your saved key. You'll paste a new one next.")).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Use the saved key' }));
    expect(screen.getByText('Uses your saved Weather Co key.')).toBeInTheDocument();
  });

  it('says a program changed when it was allowed before, instead of looking like the first time', () => {
    const { unmount } = render(<PageApproval page={page([{ id: 'p', kind: 'program', file: 'list.mjs', approved: false, changed: true }])} onNotNow={() => {}} />);
    expect(screen.getByText('This page changed')).toBeInTheDocument();
    expect(screen.getByText('list.mjs changed since you allowed it.')).toBeInTheDocument();
    unmount();
    render(<PageApproval page={page([{ id: 'p', kind: 'program', file: 'list.mjs', approved: false }])} onNotNow={() => {}} />);
    expect(screen.getByText('Before this page opens')).toBeInTheDocument();
    expect(screen.queryByText(/changed since/)).toBeNull();
  });

  it('says so when allowing failed, and does not pretend the page opened', async () => {
    const approve = vi.fn(async () => ({ ok: false, message: 'This computer has no keychain, so the key could not be stored.' }) as PageApproveResult);
    withBridge(approve);
    render(<PageApproval page={page([{ id: 'y', kind: 'youcoded', approved: false }])} onNotNow={() => {}} />);

    fireEvent.click(screen.getByRole('button', { name: 'Allow and open' }));
    await waitFor(() => expect(screen.getByText('This computer has no keychain, so the key could not be stored.')).toBeInTheDocument());
    expect(screen.getByRole('button', { name: 'Allow and open' })).toBeEnabled();

    // Retry is a real second attempt, not a dismissal.
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(approve).toHaveBeenCalledTimes(2));
  });

  it('says nothing failed when allowing worked, and waits for the page instead of re-offering Allow', async () => {
    withBridge(async () => ({ ok: true, pages: [] }));
    render(<PageApproval page={page([{ id: 'y', kind: 'youcoded', approved: false }])} onNotNow={() => {}} />);
    fireEvent.click(screen.getByRole('button', { name: 'Allow and open' }));
    // The host swaps this screen for the page; until it does, the button must
    // not invite a second press.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Allowing…' })).toBeDisabled());
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });
});

// A page that may open a new conversation: the card says what happens and that nothing is sent first.
describe('a page that may open a new conversation', () => {
  it('says it opens a new-conversation window, and that nothing is sent before you choose', () => {
    render(<PageApproval page={page([{ id: 'start-session', kind: 'session', approved: false }])} onNotNow={() => {}} />);
    expect(screen.getByText(/Open a new-conversation window with a message this page writes\./)).toBeInTheDocument();
    expect(screen.getByText("You'll see the message and choose the project before anything is sent.")).toBeInTheDocument();
    // No key or address to enter: the one press allows it.
    expect(screen.getByRole('button', { name: 'Allow and open' })).toBeEnabled();
  });
});

// Pages sharing (slice 4): a page from someone else asks for one tick before its program may run, and main is told the tick was given.
describe('a program on a page that came from someone else', () => {
  const program = [{ id: 'helper', kind: 'program' as const, file: 'bills.mjs', approved: false }];

  it('keeps Allow off until the tick inside the warning is given, then tells main the program was acknowledged', async () => {
    const approve = vi.fn(async (_id: string, _keys: Record<string, string>, _a?: unknown, _f?: unknown, _ack?: string[]) => ({ ok: true as const, pages: [] }));
    (window as unknown as { claude: unknown }).claude = { pages: { approve } };
    render(<PageApproval page={{ ...page(program), foreign: true }} onNotNow={() => {}} />);
    expect(screen.getByText('Nobody has reviewed this program. It can do anything you can do on this computer.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Allow and open' })).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox', { name: /I understand, and I trust where this page came from/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Allow and open' }));
    await waitFor(() => expect(approve).toHaveBeenCalledTimes(1));
    expect(approve.mock.calls[0][4]).toEqual(['helper']);
  });

  it('shows no warning and no tick for the person\'s own page', () => {
    render(<PageApproval page={page(program)} onNotNow={() => {}} />);
    expect(screen.queryByText(/Nobody has reviewed this program/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Allow and open' })).toBeEnabled();
  });
});
