// @vitest-environment jsdom
// Add a page (pages sharing slice 4): the three-row popup, Import, and the Add popup, on the real inspect / add channels (here a
// stand-in bridge). Pins what a person can see: the lists come from the inspected page, every failure is the shared notice with the
// cause main gave, a page that is already here cannot be added twice by accident, and a failure never loses the person's place.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, screen, fireEvent, waitFor } from '@testing-library/react';
import { ArtifactProvider, createArtifactStore } from '../src/renderer/state/ArtifactContext';
import { AddFlow } from '../src/renderer/components/pages/sharing/PageAdd';
import type { InspectAnswer } from '../src/shared/page-share-types';

afterEach(() => { cleanup(); delete (window as { claude?: unknown }).claude; });

const ok = (extra: object = {}): InspectAnswer => ({
  ok: true, inspectId: 'i1', name: 'Money', description: '', version: 3, notReviewed: true, author: null,
  connects: [{ id: 'plaid', kind: 'plaid', environment: 'production' }], programs: [{ id: 'bills', file: 'bills.mjs' }], automations: [], minApp: '1.0.0',
  packageId: 'money-aaaaaa', contentId: 'sha256:x', hasStarterData: false, ...extra,
} as InspectAnswer);

function setup(pageShare: Record<string, unknown>) {
  (window as unknown as { claude: unknown }).claude = { pageShare };
  const onClose = vi.fn(); const onCreate = vi.fn();
  render(<ArtifactProvider store={createArtifactStore()}><AddFlow onClose={onClose} onCreate={onCreate} screens={{ menu: 'm', paste: 'p', confirm: 'c' }} /></ArtifactProvider>);
  return { onClose, onCreate };
}
const toConfirm = async () => {
  fireEvent.click(screen.getByRole('button', { name: /Import a shared page/ }));
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'https://gist.github.com/a/b' } });
  fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
  await screen.findByText('Add Money');
};

describe('Add a page', () => {
  it('lists the three choices, and the first hands over to Create a page', () => {
    const { onCreate, onClose } = setup({});
    expect(screen.getByText('Create a page')).toBeInTheDocument();
    expect(screen.getByText('Browse the marketplace')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /Create a page/ }));
    expect(onClose).toHaveBeenCalled(); expect(onCreate).toHaveBeenCalled();
  });

  it('Browse the marketplace closes the Pages screen, so nothing stays over the marketplace', () => {
    (window as unknown as { claude: unknown }).claude = { pageShare: {} };
    const store = createArtifactStore();
    store.dispatch({ type: 'PAGE_VIEW_OPENED' });
    render(<ArtifactProvider store={store}><AddFlow onClose={vi.fn()} onCreate={vi.fn()} screens={{ menu: 'm', paste: 'p', confirm: 'c' }} /></ArtifactProvider>);
    fireEvent.click(screen.getByRole('button', { name: /Browse the marketplace/ }));
    expect(store.getState()).toMatchObject({ pageViewOpen: false, pagesViewOpen: false });
  });

  it('adds from a link: the lists are the inspected page\'s own, Not reviewed once, and Add writes it', async () => {
    const add = vi.fn(async () => ({ ok: true as const, pageId: 'personal:money', slug: 'money', packageId: 'x', notesWithheld: false, automations: { created: [], problems: [] } }));
    const inspect = vi.fn(async () => ok());
    const { onClose } = setup({ inspect, add });
    await toConfirm();
    expect(inspect).toHaveBeenCalledWith({ link: 'https://gist.github.com/a/b' });
    expect(screen.getAllByText('Not reviewed')).toHaveLength(1);
    expect(screen.getByText('Connects to')).toBeInTheDocument();
    expect(screen.getByText('Runs programs')).toBeInTheDocument();
    expect(screen.getByText(/bills\.mjs/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    // WHY mode 'add': nothing like it was here already.
    expect(add).toHaveBeenCalledWith('i1', 'add');
  });

  it('adds from a file through the Open window\'s token', async () => {
    const inspect = vi.fn(async () => ok());
    setup({ inspect, chooseFile: async () => ({ ok: true as const, fileToken: 'f1', fileName: 'money.page' }) });
    fireEvent.click(screen.getByRole('button', { name: /Import a shared page/ }));
    fireEvent.click(screen.getByRole('button', { name: /Open a file/ }));
    await screen.findByText('Add Money');
    expect(inspect).toHaveBeenCalledWith({ fileToken: 'f1' });
  });

  it('a link that is not a page gets main\'s cause and no Try again; a connection problem gets Try again', async () => {
    const inspect = vi.fn(async () => ({ ok: false as const, code: 'LINK_GONE', message: 'This page is no longer shared.' }));
    setup({ inspect });
    fireEvent.click(screen.getByRole('button', { name: /Import a shared page/ }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'x' } });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await screen.findByText('This page is no longer shared.');
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    inspect.mockResolvedValueOnce({ ok: false as const, code: 'LINK_OFFLINE', message: 'GitHub could not be reached.' });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    await screen.findByText('GitHub could not be reached.');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('a page already here at the same version cannot be added again; another version becomes a second copy', async () => {
    const inspect = vi.fn(async () => ok({ existing: { pageId: 'personal:money', relation: 'same-content' } }));
    const add = vi.fn(async () => ({ ok: true as const, pageId: 'p', slug: 's', packageId: 'x', notesWithheld: false, automations: { created: [], problems: [] } }));
    setup({ inspect, add });
    await toConfirm();
    expect(screen.getByText('You already have this page.')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Add' })).toBeNull();
    cleanup();
    inspect.mockResolvedValue(ok({ existing: { pageId: 'personal:money', relation: 'older' } }));
    setup({ inspect, add });
    await toConfirm();
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await waitFor(() => expect(add).toHaveBeenCalledWith('i1', 'second-copy'));
  });

  it('a failed add keeps the popup, says why and offers Try again', async () => {
    const add = vi.fn(async () => ({ ok: false as const, code: 'WRITE_FAILED', message: 'The page could not be saved into your library.' }));
    const { onClose } = setup({ inspect: async () => ok(), add });
    await toConfirm();
    fireEvent.click(screen.getByRole('button', { name: 'Add' }));
    await screen.findByText('The page could not be saved into your library.');
    expect(onClose).not.toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });
});

describe('adding on a device that cannot open someone else\'s page', () => {
  afterEach(() => { delete (window as { __PLATFORM__?: string }).__PLATFORM__; });
  it('says so before Add on the Android app, and only there', async () => {
    const words = 'This page comes from someone else. For now it can only be opened on your computer.';
    setup({ inspect: async () => ok() });
    await toConfirm();
    expect(screen.queryByText(words)).toBeNull();
    cleanup();
    (window as { __PLATFORM__?: string }).__PLATFORM__ = 'android';
    setup({ inspect: async () => ok() });
    await toConfirm();
    expect(screen.getByText(words)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Add' })).toBeEnabled();
  });
});
