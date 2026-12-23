// @vitest-environment jsdom
// Office Home and the file panel never ignore a click or answer it with the wrong reason.
// Its own file: the two-editor tests in office-no-lost-edits.test.tsx leave React unable to render after them.
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { OfficeView } from '../../src/renderer/components/office/OfficeView';
import { OfficeSaveFailed } from '../../src/renderer/components/office/OfficeSaveFailed';
import type { EditorFrameHandle } from '../../src/renderer/components/office/EditorFrame';
import { holdInline, markFailed, officeDocFor, openDoc, previewQuitRefused, registerFlush, registerInlineReveal, resetOfficeStoreForTests } from '../../src/renderer/components/office/office-store';
import { resetOfficeAvailabilityForTests } from '../../src/renderer/components/office/office-availability';
import type { OfficeBridge, OfficeFile, OfficeStatus } from '../../src/shared/office-types';
import { OfficeAlerts } from '../../src/renderer/components/office/OfficeAlerts';
import { PageHost } from '../../src/renderer/components/pages/PageHost';
import { ArtifactProvider } from '../../src/renderer/state/ArtifactContext';
import { initialArtifactState } from '../../src/renderer/state/artifact-tracker';
import { OFFICE_PAGE_ID, OFFICE_PAGE_SUMMARY } from '../../src/shared/pages-types';

vi.mock('../../src/renderer/components/pages/use-pages', () => ({
  usePages: () => ({ pages: [OFFICE_PAGE_SUMMARY], loaded: true, failed: false }),
  refreshPages: vi.fn().mockResolvedValue(undefined),
  setPagePinned: vi.fn(),
}));

const FILE: OfficeFile = { path: '/home/you/plan.docx', name: 'plan.docx', kind: 'document', folder: 'you', at: '2026-09-28T00:00:00Z' };
const READY: OfficeStatus = { available: true, recent: [], project: null };

function withOffice(over: Partial<OfficeBridge> = {}) {
  const office = { status: vi.fn(async () => READY), ...over };
  (window as unknown as { claude: unknown }).claude = { office };
  return office;
}

beforeEach(() => { resetOfficeStoreForTests(); resetOfficeAvailabilityForTests(); });
afterEach(() => { cleanup(); delete (window as unknown as { claude?: unknown }).claude; });

describe('Office Home and the file panel do not ignore or misreport a click', () => {
  it('a second New while the first is still being made makes one file, held Enter included', async () => {
    const create = vi.fn(() => new Promise<never>(() => {}));
    withOffice({ create } as Partial<OfficeBridge>);
    render(<OfficeView />);
    const card = screen.getByText('Document').closest('[role="button"]') as HTMLElement;
    fireEvent.click(card);
    fireEvent.click(card);
    fireEvent.keyDown(card, { key: 'Enter' });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('renaming a file that the chat panel is editing says where it is open', async () => {
    const rename = vi.fn();
    withOffice({ status: vi.fn(async () => ({ ...READY, recent: [FILE] })), rename } as Partial<OfficeBridge>);
    holdInline(FILE.path, () => {});
    render(<OfficeView />);
    fireEvent.keyDown(await screen.findByRole('button', { name: 'plan.docx' }), { key: 'F2' });
    const box = await screen.findByDisplayValue('plan');
    fireEvent.change(box, { target: { value: 'plan2' } });
    fireEvent.submit(box.closest('form')!);
    expect(await screen.findByText('Finish editing this file in the chat’s file panel first, then rename it.')).toBeInTheDocument();
    expect(rename).not.toHaveBeenCalled();
  });

  it('opening a file whose panel editor cannot save shows that editor instead of doing nothing', async () => {
    const release = vi.fn();
    const reveal = vi.fn();
    registerFlush(FILE.path, async () => ({ ok: false, message: 'no' }));
    holdInline(FILE.path, release);
    registerInlineReveal(FILE.path, reveal);
    await act(async () => { openDoc(FILE); });
    expect(reveal).toHaveBeenCalledTimes(1);
    expect(release).not.toHaveBeenCalled();
    expect(officeDocFor(FILE.path)).toBeNull();
  });

  it('a failed copy’s reason goes when the save says something new, or on Try again', async () => {
    const frame = { current: { canSaveCopy: async () => true, saveCopy: async () => ({ ok: false as const, message: 'The copy failed.' }), save: vi.fn() } as unknown as EditorFrameHandle };
    const view = (message: string) => <OfficeSaveFailed path={FILE.path} message={message} frame={frame} onCloseWithoutSaving={() => {}} />;
    const { rerender } = render(view('First failure.'));
    const copy = async () => { fireEvent.click(await screen.findByRole('button', { name: 'Save a copy…' })); await screen.findByText('The copy failed.'); };
    await copy();
    rerender(view('Second failure.'));
    expect(screen.getByText('Second failure.')).toBeInTheDocument();
    await copy();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(screen.getByText('Second failure.')).toBeInTheDocument();
  });

  function officePage(canAsk: boolean, dispatch = vi.fn()) {
    withOffice({ status: vi.fn(async () => ({ ...READY, recent: [FILE] })) });
    render(
      <ArtifactProvider value={{ state: { ...initialArtifactState, pageViewOpen: true, openPageId: OFFICE_PAGE_ID }, dispatch }}>
        <PageHost settingsOpen={false} onToggleSettings={() => {}} onCreatePage={() => {}} canAskAboutFiles={canAsk} />
      </ArtifactProvider>,
    );
    return dispatch;
  }

  it('Ask about this puts the file in the chat box and brings the chat to the front', async () => {
    const inserted = vi.fn();
    window.addEventListener('youcoded:compose-insert', inserted);
    const dispatch = officePage(true);
    fireEvent.click(await screen.findByRole('button', { name: 'Ask about this' }));
    window.removeEventListener('youcoded:compose-insert', inserted);
    expect(inserted).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith({ type: 'PAGE_VIEW_CLOSED' });
  });

  it('offers no Ask about this when there is no conversation to ask in', async () => {
    officePage(false);
    fireEvent.contextMenu(await screen.findByRole('button', { name: 'plan.docx' }));
    expect(await screen.findByRole('menuitem', { name: /Rename/ })).toBeInTheDocument();
    expect(screen.queryByRole('menuitem', { name: /Ask about this/ })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Ask about this' })).toBeNull();
  });
});

describe('the quit warning for an Office file that will not save', () => {
  it('says why, and Open takes you to the document', async () => {
    const dismissPrompt = vi.fn();
    withOffice({ dismissPrompt, proceedClose: vi.fn() } as Partial<OfficeBridge>);
    const review = vi.fn();
    render(<OfficeAlerts onReview={review} />);
    act(() => { markFailed(FILE.path, "This file is on a read-only disk, so Office couldn't save it."); previewQuitRefused(); });
    expect(await screen.findByText("This file is on a read-only disk, so Office couldn't save it.")).toBeInTheDocument();
    expect(screen.queryByText(/save it there/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    expect(review).toHaveBeenCalledWith(FILE.path);
    expect(dismissPrompt).toHaveBeenCalled();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
});

describe('Make a copy of a file with unsaved typing', () => {
  it.each([
    [true, 1],
    [false, 0],
  ])('saves it first (saved: %s), and copies nothing that could be older', async (saved, copies) => {
    const duplicate = vi.fn(async () => ({ ok: true as const, file: FILE }));
    withOffice({ status: vi.fn(async () => ({ ...READY, recent: [FILE] })), duplicate } as Partial<OfficeBridge>);
    let done!: () => void;
    registerFlush(FILE.path, () => new Promise((r) => { done = () => r(saved ? { ok: true } : { ok: false, message: 'no' }); }));
    render(<OfficeView />);
    fireEvent.contextMenu(await screen.findByRole('button', { name: 'plan.docx' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /Make a copy/ }));
    expect(duplicate).not.toHaveBeenCalled();
    await act(async () => { done(); });
    expect(duplicate).toHaveBeenCalledTimes(copies);
    expect(screen.queryByText("Your latest changes couldn't be saved, so no copy was made.") === null).toBe(saved);
  });
});

describe('Make a copy of a file an editor holds under another spelling', () => {
  it('saves that editor first', async () => {
    const duplicate = vi.fn(async () => ({ ok: true as const, file: FILE }));
    withOffice({ status: vi.fn(async () => ({ ...READY, recent: [FILE] })), duplicate } as Partial<OfficeBridge>);
    let done!: () => void;
    // A linked folder: same file, same name, another path.
    registerFlush('/elsewhere/linked/plan.docx', () => new Promise((r) => { done = () => r({ ok: true }); }));
    const other = vi.fn(async () => ({ ok: true as const }));
    registerFlush('/home/you/other.docx', other);
    render(<OfficeView />);
    fireEvent.contextMenu(await screen.findByRole('button', { name: 'plan.docx' }));
    fireEvent.click(await screen.findByRole('menuitem', { name: /Make a copy/ }));
    expect(duplicate).not.toHaveBeenCalled();
    await act(async () => { done(); });
    expect(duplicate).toHaveBeenCalledTimes(1);
    expect(other).not.toHaveBeenCalled();
  });
});

describe('the save label of a document', () => {
  it('says nothing until the document is open, then Saved', async () => {
    withOffice({ open: vi.fn(async () => ({ ok: true as const, token: 't9', origin: 'office://t9' })), close: vi.fn(async () => {}), invoke: vi.fn(async () => null) } as Partial<OfficeBridge>);
    act(() => openDoc(FILE));
    const { container } = render(<OfficeView />);
    const frame = () => container.querySelector('iframe')!;
    await waitFor(() => expect(frame().getAttribute('src')).toBe('office://t9/index.html'));
    expect(screen.queryByText(/^Saved/)).toBeNull();
    expect(screen.getByRole('button', { name: 'Versions' })).toBeInTheDocument();
    await waitFor(() => {
      act(() => { window.dispatchEvent(new MessageEvent('message', { data: { type: 'yc:office-loaded' }, origin: 'office://t9', source: frame().contentWindow })); });
      expect(screen.getByText('Saved in you')).toBeInTheDocument();
    });
  });
});
