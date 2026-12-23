// @vitest-environment jsdom
// The Share button in a page's top band: shown for the person's own pages, opens the three-step Share popup, and drawn for no page
// that sharing would always refuse (one that came from someone else) or while the share state is unknown.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, screen, fireEvent, waitFor } from '@testing-library/react';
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
});

describe('sharing with no GitHub connected', () => {
  it('offers Connect GitHub and Save as a file instead of a Try again that cannot work, and saves the file', async () => {
    const saveFile = vi.fn(async () => ({ ok: true as const, fileName: 'money-v1.page', version: 1 }));
    const { prepare } = setup({ ok: true, mode: 'none', unpublished: false, installs: null });
    Object.assign((window as any).claude.pageShare, {
      publish: async () => ({ ok: false, code: 'NO_GITHUB', message: 'GitHub is not connected, or its sign-in expired.' }),
      saveFile,
    });
    prepare.mockImplementation(async () => ({ ok: true, prepId: 'p1', changes: [], notIncluded: [], entries: [{ key: 'gateCode', count: 1, single: true }, { key: 'kids', count: 2 }], size: 10, tooBig: false, largeFiles: [], scan: { blocked: 0, asked: 0 } }) as any);
    render(<PageShareButton pageId="personal:money" name="Money" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Share' }));
    // A single saved value is named beside the lists, and the popup no longer promises an empty page.
    expect(await screen.findByText(/^Your gate code and 2 kids\. Off: they are left out/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    fireEvent.click(screen.getByText('Only people I send it to'));
    expect(await screen.findByRole('button', { name: 'Connect GitHub…' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Save as a file' }));
    await waitFor(() => expect(saveFile).toHaveBeenCalledWith('p1', false));
  });
});
