// @vitest-environment jsdom
// The Share button in a page's top band: shown for the person's own pages, opens the three-step Share popup, and drawn for no page
// that sharing would always refuse (one that came from someone else) or while the share state is unknown.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { act, render, cleanup, screen, fireEvent, waitFor } from '@testing-library/react';
import { PageShareButton } from '../src/renderer/components/pages/sharing/PageSharing';

afterEach(() => { cleanup(); delete (window as { claude?: unknown }).claude; });

function setup(state: unknown) {
  const prepare = vi.fn(async () => ({ ok: true as const, prepId: 'p1', changes: ['Took out details'], notIncluded: [], entries: [], size: 10, tooBig: false, largeFiles: [], scan: { blocked: 0, asked: 0 } }));
  (window as unknown as { claude: unknown }).claude = { pageShare: { state: async () => state, prepare, discard: async () => ({ ok: true }) } };
  return { prepare };
}

describe('the Share button in the page band', () => {
  it('a page of the person\'s own offers Share, and pressing it opens the popup and prepares the copy', async () => {
    const { prepare } = setup({ ok: true, mode: 'none', unpublished: false, installs: null });
    render(<PageShareButton pageId="personal:money" name="Money" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Share' }));
    await waitFor(() => expect(prepare).toHaveBeenCalledWith('personal:money'));
  });

  it('a page that came from someone else draws no Share button', async () => {
    const { prepare } = setup({ ok: true, mode: 'none', unpublished: false, installs: null, notYours: true });
    render(<PageShareButton pageId="personal:theirs" name="Theirs" />);
    await new Promise((r) => setTimeout(r, 20)); // settle: the answer has arrived and still no button
    expect(screen.queryByRole('button', { name: 'Share' })).toBeNull();
    expect(prepare).not.toHaveBeenCalled();
  });

  it('a failed share-state read draws no Share button', async () => {
    setup({ ok: false, code: 'NO_PAGE', message: 'This page is no longer in your library.' });
    render(<PageShareButton pageId="personal:gone" name="Gone" />);
    await new Promise((r) => setTimeout(r, 20)); // settle
    expect(screen.queryByRole('button', { name: 'Share' })).toBeNull();
  });

  // Saving a file needs no GitHub: without it the popup must not end on "Try again" alone.
  it('offers Save as a file when GitHub is not connected', async () => {
    setup({ ok: true, mode: 'none', unpublished: false, installs: null });
    const saveFile = vi.fn(async () => ({ ok: true as const }));
    const api = (window as unknown as { claude: { pageShare: Record<string, unknown> } }).claude.pageShare;
    api.publish = async () => ({ ok: false, code: 'NO_GITHUB', message: 'GitHub is not connected, or its sign-in expired.' });
    api.saveFile = saveFile;
    render(<PageShareButton pageId="personal:money" name="Money" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Share' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
    fireEvent.click(await screen.findByText('Only people I send it to'));
    fireEvent.click(await screen.findByRole('button', { name: 'Save as a file' }));
    await waitFor(() => expect(saveFile).toHaveBeenCalledWith('p1', false));
    // Saved: the GitHub notice goes, so it cannot read as the save having failed.
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Save as a file' })).toBeNull());
  });
});

describe('the Share popup without GitHub, and with nothing changed', () => {
  it('offers Connect GitHub, which opens the sign-in and clears the notice once connected', async () => {
    setup({ ok: true, mode: 'none', unpublished: false, installs: null });
    const claude = (window as unknown as { claude: { pageShare: Record<string, unknown>; github?: unknown } }).claude;
    const publish = vi.fn(async () => ({ ok: false, code: 'NO_GITHUB', message: 'GitHub is not connected, or its sign-in expired.' }));
    claude.pageShare.publish = publish;
    // An expired sign-in is still stored, so status says connected: the window must ask for a new one anyway.
    let finish: (p: { ok: boolean; login?: string }) => void = () => {};
    claude.github = {
      status: async () => ({ authed: true, login: 'old' }), connectCancel: () => {},
      connectStart: async () => ({ userCode: 'ABCD-1234', verificationUri: 'https://github.com/login/device', expiresAt: Date.now() + 60_000 }),
      onConnectDone: (cb: typeof finish) => { finish = cb; return () => {}; },
    };
    render(<PageShareButton pageId="personal:money" name="Money" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Share' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Continue' }));
    fireEvent.click(await screen.findByText('Only people I send it to'));
    fireEvent.click(await screen.findByRole('button', { name: 'Connect GitHub\u2026' }));
    expect(await screen.findByText('ABCD-1234')).toBeInTheDocument();
    act(() => finish({ ok: true, login: 'sam' }));
    expect(await screen.findByText('sam')).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Connect GitHub\u2026' })).toBeNull());
    // Connecting never publishes by itself: the person picks a row again.
    expect(publish).toHaveBeenCalledTimes(1);
    expect(screen.getByText('Only people I send it to')).toBeInTheDocument();
  });

  it('draws no empty "What was changed" box when nothing was changed', async () => {
    const { prepare } = setup({ ok: true, mode: 'none', unpublished: false, installs: null });
    prepare.mockImplementation(async () => ({ ok: true, prepId: 'p1', changes: [], notIncluded: [], entries: [{ key: 'kids', count: 2 }], size: 10, tooBig: false, largeFiles: [], scan: { blocked: 0, asked: 0 } }) as any);
    render(<PageShareButton pageId="personal:money" name="Money" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Share' }));
    await screen.findByRole('button', { name: 'Continue' });
    expect(screen.queryByText('What was changed')).toBeNull();
  });

  it('goes straight to "who" when step 1 would be empty', async () => {
    const { prepare } = setup({ ok: true, mode: 'none', unpublished: false, installs: null });
    prepare.mockImplementation(async () => ({ ok: true, prepId: 'p1', changes: [], notIncluded: [], entries: [], size: 10, tooBig: false, largeFiles: [], scan: { blocked: 0, asked: 0 } }) as any);
    render(<PageShareButton pageId="personal:money" name="Money" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Share' }));
    expect(await screen.findByText('Only people I send it to')).toBeInTheDocument();
    expect(screen.getByText('Step 1 of 2')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /back/i })).toBeNull();
  });
});

describe('what the "Your entries" switch says it carries', () => {
  it('names a single saved value beside the lists, and does not promise an empty page', async () => {
    const { prepare } = setup({ ok: true, mode: 'none', unpublished: false, installs: null });
    prepare.mockImplementation(async () => ({ ok: true, prepId: 'p1', changes: [], notIncluded: [], entries: [{ key: 'gateCode', count: 1, single: true }, { key: 'kids', count: 2 }], size: 10, tooBig: false, largeFiles: [], scan: { blocked: 0, asked: 0 } }) as any);
    render(<PageShareButton pageId="personal:money" name="Money" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Share' }));
    expect(await screen.findByText(/^Your saved entries \(gate code, 2 kids\)\. Off: they are left out/)).toBeInTheDocument();
  });
});
