// @vitest-environment jsdom
// No Office edit is dropped by an editor going away, and a failed save is never silently thrown
// away (Retry, Save a copy…, Close without saving).
import FloatingNotices from '../../src/renderer/components/FloatingNotices';
import React, { useRef } from 'react';
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { ArtifactProvider } from '../../src/renderer/state/ArtifactContext';
import { initialArtifactState } from '../../src/renderer/state/artifact-tracker';
import { PageHost } from '../../src/renderer/components/pages/PageHost';
import { OfficeView } from '../../src/renderer/components/office/OfficeView';
import { EditorFrame, type EditorFrameHandle } from '../../src/renderer/components/office/EditorFrame';
import { useUnsavedGuard } from '../../src/renderer/components/artifact-views/UnsavedChangesDialog';
import { whenEditsSaved } from '../../src/renderer/components/artifact-views/dirty-editor-guard';
import { HOME_TAB, markCopied, markFailed, officeDocFor, openDoc, resetOfficeStoreForTests, saveStateFor, selectTab } from '../../src/renderer/components/office/office-store';
import { resetOfficeAvailabilityForTests } from '../../src/renderer/components/office/office-availability';
import { OFFICE_PAGE_ID, OFFICE_PAGE_SUMMARY } from '../../src/shared/pages-types';
import type { OfficeBridge, OfficeFile, OfficeStatus } from '../../src/shared/office-types';

const snapshot = vi.hoisted(() => ({ current: { pages: [] as unknown[], loaded: true, failed: false } }));
vi.mock('../../src/renderer/components/pages/use-pages', () => ({
  usePages: () => snapshot.current,
  refreshPages: vi.fn().mockResolvedValue(undefined),
  setPagePinned: vi.fn(),
}));

const FILE: OfficeFile = { path: '/home/you/plan.docx', name: 'plan.docx', kind: 'document', folder: 'you', at: '2026-09-28T00:00:00Z' };
const READY: OfficeStatus = { available: true, recent: [], project: null };

function withOffice(over: Partial<OfficeBridge> = {}) {
  const office = {
    status: vi.fn(async () => READY),
    open: vi.fn(async () => ({ ok: true as const, token: 't1', origin: 'office://t1' })),
    invoke: vi.fn(async () => null),
    close: vi.fn(async () => {}),
    saveCopy: vi.fn(async (_t: string, mode: string) => (mode === 'check' ? { ok: true as const, possible: true } : { ok: true as const, folder: 'Documents', path: '/home/you/Documents/plan (copy).docx', unchanged: true })),
    ...over,
  };
  (window as unknown as { claude: unknown }).claude = { office };
  return office;
}

/** Play the editor: answer each yc:office-save request with its bytes (write_editor_bin), then save_file. */
function answerSaves(posted: { mockImplementation: (fn: (msg: unknown) => void) => unknown }, container: HTMLElement) {
  const iframe = frameOf(container) as HTMLIFrameElement;
  posted.mockImplementation((msg: unknown) => {
    if ((msg as { type?: string }).type !== 'yc:office-save') return;
    queueMicrotask(() => act(() => {
      for (const cmd of ['write_editor_bin', 'save_file']) window.dispatchEvent(new MessageEvent('message', { data: { yc: 'rpc', id: Math.random(), cmd, args: {} }, origin: 'office://t1', source: iframe.contentWindow }));
    }));
  });
}

const frameOf = (c: HTMLElement) => c.querySelector('iframe[title="plan.docx"]');

beforeEach(() => { resetOfficeStoreForTests(); resetOfficeAvailabilityForTests(); snapshot.current.pages = [OFFICE_PAGE_SUMMARY]; });
afterEach(() => { vi.useRealTimers(); cleanup(); delete (window as unknown as { claude?: unknown }).claude; });

describe('an Office editor is not torn down with unsaved work', () => {
  function host(open: boolean, pageId: string | null = OFFICE_PAGE_ID) {
    return (
      <ArtifactProvider value={{ state: { ...initialArtifactState, pageViewOpen: open, openPageId: pageId }, dispatch: vi.fn() }}>
        <PageHost settingsOpen={false} onToggleSettings={() => {}} onCreatePage={() => {}} />
      </ArtifactProvider>
    );
  }

  it('keeps the editor mounted, hidden, when the page view closes, and shows the same one on return', async () => {
    const office = withOffice();
    act(() => openDoc(FILE));
    const { container, rerender } = render(host(true));
    await waitFor(() => expect(frameOf(container)).not.toBeNull());
    const before = frameOf(container);
    rerender(host(false));
    expect(frameOf(container)).toBe(before);
    expect(office.close).not.toHaveBeenCalled();
    // Invisible, not display:none: an editor laid out at zero size came back blank.
    // (From the frame's parent: the frame itself stays invisible until its editor has drawn.)
    expect(before!.parentElement!.closest('[hidden]')).toBeNull();
    expect(before!.parentElement!.closest('.invisible')).not.toBeNull();
    rerender(host(true));
    expect(before!.parentElement!.closest('.invisible')).toBeNull();
    expect(frameOf(container)).toBe(before);
  });

  it('keeps the editor mounted while another page is shown', async () => {
    const office = withOffice();
    act(() => openDoc(FILE));
    const { container, rerender } = render(host(true));
    await waitFor(() => expect(frameOf(container)).not.toBeNull());
    const before = frameOf(container);
    rerender(host(true, 'personal:timer'));
    expect(frameOf(container)).toBe(before);
    expect(office.close).not.toHaveBeenCalled();
  });

  it('renders nothing when the page view is closed and no document is open', () => {
    withOffice();
    const { container } = render(host(false));
    expect(container.querySelector('.screen-view')).toBeNull();
  });

  it('keeps the editor when a status re-fetch fails', async () => {
    let fail = false;
    const office = withOffice({ status: vi.fn(async () => { if (fail) throw new Error('boom'); return READY; }) });
    // On Home with the document open in a tab behind it: Recent is only asked for while Home shows.
    act(() => { openDoc(FILE); selectTab(HOME_TAB); });
    const { container, rerender } = render(<OfficeView projectRoot="/a" />);
    await waitFor(() => expect(frameOf(container)).not.toBeNull());
    const before = frameOf(container);
    fail = true;
    rerender(<OfficeView projectRoot="/b" />);
    // Each showing asks twice — Recent, then the project list — so the re-fetch is calls 3 and 4.
    await waitFor(() => expect(office.status).toHaveBeenCalledTimes(4));
    expect(office.status).toHaveBeenLastCalledWith('/b');
    await act(async () => { await Promise.resolve(); });
    expect(frameOf(container)).toBe(before);
    expect(office.close).not.toHaveBeenCalled();
  });

  it('closing a file panel with an in-place Office edit waits for the save, and stays put when it fails', async () => {
    let answer!: (ok: boolean) => void;
    const handle = { autosaves: true, editing: true, dirty: false, saveEdit: vi.fn(() => new Promise<boolean>((r) => (answer = r))), cancelEdit: vi.fn() };
    const { result } = renderHook(() => {
      const ref = useRef(handle);
      return useUnsavedGuard(ref as never, 'plan.docx');
    });
    const close = vi.fn();
    act(() => result.current.guard(close));
    expect(handle.saveEdit).toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    await act(async () => { answer(false); });
    expect(close).not.toHaveBeenCalled(); // failed: the editor stays, with its error
    act(() => result.current.guard(close));
    await act(async () => { answer(true); });
    expect(close).toHaveBeenCalledTimes(1);
    expect(result.current.dialog).toBeNull(); // no "Unsaved changes" question for Office
  });

  it('a chat file link or tool card switching the panel waits for an Office edit to save first', async () => {
    let answer!: (ok: boolean) => void;
    const handle = { autosaves: true, editing: true, dirty: false, saveEdit: vi.fn(() => new Promise<boolean>((r) => (answer = r))), cancelEdit: vi.fn() };
    const { result, unmount } = renderHook(() => {
      const ref = useRef(handle);
      return useUnsavedGuard(ref as never, 'plan.docx');
    });
    const switchFile = vi.fn();
    act(() => whenEditsSaved(switchFile));
    expect(handle.saveEdit).toHaveBeenCalled();
    expect(switchFile).not.toHaveBeenCalled();
    await act(async () => { answer(false); });
    expect(switchFile).not.toHaveBeenCalled(); // failed: the editor stays, with its error
    act(() => whenEditsSaved(switchFile));
    await act(async () => { answer(true); });
    expect(switchFile).toHaveBeenCalledTimes(1);
    expect(result.current.dialog).toBeNull();
    // A plain text editor with unsaved text is never asked about here (its draft is parked).
    handle.autosaves = false; handle.dirty = true;
    act(() => whenEditsSaved(switchFile));
    expect(switchFile).toHaveBeenCalledTimes(2);
    expect(result.current.dialog).toBeNull();
    // No panel at all: the switch happens at once.
    unmount();
    whenEditsSaved(switchFile);
    expect(switchFile).toHaveBeenCalledTimes(3);
  });
});

describe('when an Office save fails', () => {
  async function failedTab(over: Partial<OfficeBridge> = {}) {
    const office = withOffice(over);
    act(() => openDoc(FILE));
    const r = render(<OfficeView />);
    const iframe = await waitFor(() => { const f = frameOf(r.container); expect(f?.getAttribute('src')).toBe('office://t1/index.html'); return f as HTMLIFrameElement; });
    const posted = vi.spyOn(iframe.contentWindow!, 'postMessage').mockImplementation(() => {});
    act(() => markFailed(FILE.path, "This file is on a read-only disk, so Office couldn't save it."));
    await screen.findByText("This file is on a read-only disk, so Office couldn't save it.");
    return { office, posted, ...r };
  }

  it('offers Retry, Save a copy… and Close without saving', async () => {
    await failedTab();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
    expect(await screen.findByRole('button', { name: 'Save a copy…' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close without saving' })).toBeInTheDocument();
  });

  const kept = [{ id: 'k', name: 'plan.docx', docType: 'word', modifiedMs: 1 }];
  const noCopy = () => vi.fn(async () => ({ ok: true as const, possible: false }));

  it('can close and keep the changes for later when no copy can be made', async () => {
    const invoke = vi.fn(async (_t: string, cmd: string) => (cmd === 'recovery_candidates' ? kept : null));
    await failedTab({ saveCopy: noCopy(), invoke: invoke as never });
    fireEvent.click(await screen.findByRole('button', { name: 'Close and keep changes for later' }));
    await waitFor(() => expect(officeDocFor(FILE.path)).toBeNull(), { timeout: 3000 });
    // The recovery copy is what brings them back.
    expect(invoke.mock.calls.map((c) => c[1])).not.toContain('recovery_discard');
  });

  it('stays open when there is no recovery copy to keep the changes in', async () => {
    const invoke = vi.fn(async (_t: string, cmd: string) => (cmd === 'recovery_candidates' ? [] : null));
    await failedTab({ saveCopy: noCopy(), invoke: invoke as never });
    fireEvent.click(await screen.findByRole('button', { name: 'Close and keep changes for later' }));
    expect(await screen.findByText(/so this stays open/, {}, { timeout: 3000 })).toBeInTheDocument();
    expect(officeDocFor(FILE.path)).not.toBeNull();
  });

  it('stays open when the recovery copy is missing edits', async () => {
    const invoke = vi.fn(async (_t: string, cmd: string) => (cmd === 'recovery_candidates' ? [{ ...kept[0], partial: true }] : null));
    await failedTab({ saveCopy: noCopy(), invoke: invoke as never });
    fireEvent.click(await screen.findByRole('button', { name: 'Close and keep changes for later' }));
    expect(await screen.findByText(/so this stays open/, {}, { timeout: 3000 })).toBeInTheDocument();
    expect(officeDocFor(FILE.path)).not.toBeNull();
  });

  it('offers Report bug only when the reason is not known', async () => {
    await failedTab({ saveCopy: noCopy() });
    expect(screen.queryByRole('button', { name: 'Report bug' })).toBeNull();
    act(() => markFailed(FILE.path, "Office couldn't save this file."));
    expect(await screen.findByRole('button', { name: 'Report bug' })).toBeInTheDocument();
  });

  it('does not offer Save a copy… when a copy cannot succeed', async () => {
    const saveCopy = vi.fn(async () => ({ ok: true as const, possible: false }));
    await failedTab({ saveCopy });
    await waitFor(() => expect(saveCopy).toHaveBeenCalledWith('t1', 'check'));
    expect(screen.queryByRole('button', { name: 'Save a copy…' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('changes nothing when the copy dialog is cancelled', async () => {
    const saveCopy = vi.fn(async (_t: string, mode: string) => (mode === 'check' ? { ok: true as const, possible: true } : { ok: false as const, cancelled: true as const }));
    const { posted, container } = await failedTab({
      saveCopy,
      invoke: vi.fn(async (_t: string, cmd: string) => { if (cmd === 'save_file') throw new Error("This file is on a read-only disk, so Office couldn't save it."); return null; }),
    });
    answerSaves(posted, container); // the editor's side of the save that runs before the copy
    fireEvent.click(await screen.findByRole('button', { name: 'Save a copy…' }));
    await waitFor(() => expect(saveCopy).toHaveBeenCalledWith('t1', 'save'));
    expect(await screen.findByText("This file is on a read-only disk, so Office couldn't save it.")).toBeInTheDocument();
    expect(officeDocFor(FILE.path)).not.toBeNull();
  });

  it('after Save a copy the tab edits the copy: typing then lands in the copy, not the original', async () => {
    const COPY = '/home/you/Documents/plan (copy).docx';
    const invoke = vi.fn(async () => 'ok');
    const { office, container, posted } = await failedTab({
      open: vi.fn(async (p: string) => (p === COPY ? { ok: true as const, token: 't2', origin: 'office://t2' } : { ok: true as const, token: 't1', origin: 'office://t1' })),
      invoke,
      saveCopy: vi.fn(async (_t: string, mode: string) => (mode === 'check' ? { ok: true as const, possible: true } : { ok: true as const, folder: 'Documents', path: COPY, unchanged: true })),
    });
    answerSaves(posted, container); // a copy needs the editor's bytes, then save_file
    fireEvent.click(await screen.findByRole('button', { name: 'Save a copy…' }));
    expect(await screen.findByText(/copy.*Documents/i)).toBeInTheDocument();
    // Same tab, now the copy; the original's session is handed back with nothing to save.
    expect(officeDocFor(FILE.path)).toBeNull();
    expect(officeDocFor(COPY)).not.toBeNull();
    await waitFor(() => expect(office.close).toHaveBeenCalledWith('t1'));
    invoke.mockClear(); // the copy's own saves went to the original; what follows must not
    const copyFrame = await waitFor(() => { const f = container.querySelector('iframe[title="plan (copy).docx"]') as HTMLIFrameElement; expect(f?.getAttribute('src')).toBe('office://t2/index.html'); return f; });
    vi.spyOn(copyFrame.contentWindow!, 'postMessage').mockImplementation(() => {});
    act(() => { window.dispatchEvent(new MessageEvent('message', { data: { yc: 'rpc', id: 9, cmd: 'save_file', args: { data: '' } }, origin: 'office://t2', source: copyFrame.contentWindow })); });
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('t2', 'save_file', { data: '' }));
    expect(invoke).not.toHaveBeenCalledWith('t1', 'save_file', expect.anything());
  });

  it('closes without saving only after the person confirms, and discards the changes', async () => {
    const { office, posted } = await failedTab();
    fireEvent.click(screen.getByRole('button', { name: 'Close without saving' }));
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(officeDocFor(FILE.path)).not.toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Close without saving' }));
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(officeDocFor(FILE.path)).toBeNull());
    await waitFor(() => expect(office.close).toHaveBeenCalledWith('t1'));
    // Discarded: the close did not ask the editor to save again.
    expect(posted.mock.calls.filter((c) => (c[0] as { type?: string }).type === 'yc:office-save')).toHaveLength(0);
  });
});

describe('the header briefcase ("Open in Office") on an in-place edit', () => {
  it("does nothing while the in-place edit's save is failing: no cancel, no Office tab", async () => {
    withOffice();
    const { officeHeaderAction } = await import('../../src/renderer/components/office/use-office-edit-screen');
    const { resetOfficeAvailabilityForTests: reset, useOfficeAvailable } = await import('../../src/renderer/components/office/office-availability');
    reset();
    const { result } = renderHook(() => useOfficeAvailable());
    await waitFor(() => expect(result.current).toBe(true));
    const { registerFlush } = await import('../../src/renderer/components/office/office-store');
    registerFlush(FILE.path, async () => ({ ok: false, message: "Office doesn't have permission to save this file." }));
    const dispatch = vi.fn();
    const beforeOpen = vi.fn();
    const action = officeHeaderAction(FILE.path, dispatch, beforeOpen)!;
    act(() => action.onClick());
    await act(async () => { await new Promise((r) => setTimeout(r, 0)); });
    expect(beforeOpen).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
    expect(officeDocFor(FILE.path)).toBeNull();
  });
});

// Closing a window does not wait for Office saves (edits are in the recovery journal). An unsaved
// document counts in the one quit prompt and saves as it shows, Discard drops changes and journal,
// a reload saves first, and Office never vetoes an unload.
describe('quitting, closing or reloading with an Office document not saved yet', () => {
  function host(open: boolean) {
    return (
      <ArtifactProvider value={{ state: { ...initialArtifactState, pageViewOpen: open, openPageId: open ? OFFICE_PAGE_ID : null }, dispatch: vi.fn() }}>
        <PageHost settingsOpen={false} onToggleSettings={() => {}} onCreatePage={() => {}} />
      </ArtifactProvider>
    );
  }
  async function changed(over: Partial<OfficeBridge> = {}) {
    let prompt!: (p: { mode: 'quit' | 'close'; afterTeardown: boolean; restartDropped: boolean }) => void;
    const setOtherUnsaved = vi.fn();
    const proceedClose = vi.fn();
    const office = withOffice({ setOtherUnsaved, proceedClose, onUnsavedPrompt: vi.fn((cb) => { prompt = cb; return () => {}; }), ...over } as Partial<OfficeBridge>);
    act(() => openDoc(FILE));
    const r = render(host(false));
    await waitFor(() => expect(frameOf(r.container)?.getAttribute('src')).toBe('office://t1/index.html'));
    const win = () => { const w = (frameOf(r.container) as HTMLIFrameElement).contentWindow!; if (!vi.isMockFunction(w.postMessage)) vi.spyOn(w, 'postMessage').mockImplementation(() => {}); return w; };
    const send = (data: unknown) => act(() => { window.dispatchEvent(new MessageEvent('message', { data, origin: 'office://t1', source: win() })); });
    // Resent until the frame's listener (attached in an effect) has it — see the hidden-close test.
    await waitFor(() => { send({ yc: 'rpc', id: 1, cmd: 'set_document_modified', args: { modified: true } }); expect(saveStateFor(FILE.path).phase).toBe('unsaved'); });
    return { office, setOtherUnsaved, proceedClose, send, win, prompt: () => prompt, ...r };
  }

  it('counts as an unsaved file for the quit until its save lands', async () => {
    const { setOtherUnsaved, send } = await changed();
    expect(setOtherUnsaved).toHaveBeenLastCalledWith(['plan.docx']);
    const { flushOffice } = await import('../../src/renderer/components/office/office-store');
    const saved = flushOffice(FILE.path); // asks the editor to save (yc:office-save)…
    send({ yc: 'rpc', id: 2, cmd: 'save_file', args: { data: '' } }); // …and its save lands
    await act(async () => { await saved; });
    expect(saveStateFor(FILE.path).phase).toBe('saved');
    expect(setOtherUnsaved).toHaveBeenLastCalledWith([]);
  });

  it('a sheet has its half-typed cell finished before anything decides there is nothing to save', async () => {
    const sheet: OfficeFile = { ...FILE, path: '/home/you/budget.xlsx', name: 'budget.xlsx', kind: 'spreadsheet' };
    withOffice();
    act(() => openDoc(sheet));
    const { container } = render(host(false));
    const frame = () => container.querySelector('iframe[title="budget.xlsx"]') as HTMLIFrameElement;
    await waitFor(() => expect(frame()?.getAttribute('src')).toBe('office://t1/index.html'));
    const post = vi.spyOn(frame().contentWindow!, 'postMessage').mockImplementation(() => {});
    const send = (data: unknown) => act(() => { window.dispatchEvent(new MessageEvent('message', { data, origin: 'office://t1', source: frame().contentWindow })); });
    const { flushOffice } = await import('../../src/renderer/components/office/office-store');
    let saved!: ReturnType<typeof flushOffice>;
    await waitFor(() => { send({ type: 'yc:office-loaded' }); saved = flushOffice(sheet.path); expect(post).toHaveBeenCalledWith({ type: 'yc:office-journal' }, 'office://t1'); });
    expect(post).not.toHaveBeenCalledWith({ type: 'yc:office-save' }, 'office://t1');
    send({ yc: 'rpc', id: 1, cmd: 'set_document_modified', args: { modified: true } }); // the finished cell is a change
    send({ type: 'yc:office-journaled' });
    await waitFor(() => expect(post).toHaveBeenCalledWith({ type: 'yc:office-save' }, 'office://t1'));
    send({ yc: 'rpc', id: 2, cmd: 'save_file', args: { data: '' } });
    await act(async () => { await saved; });
    expect(saveStateFor(sheet.path).phase).toBe('saved');
  });

  async function openSheet(over: Partial<OfficeBridge> = {}) {
    const sheet: OfficeFile = { ...FILE, path: '/home/you/costs.xlsx', name: 'costs.xlsx', kind: 'spreadsheet' };
    withOffice(over);
    act(() => openDoc(sheet));
    const { container } = render(host(false));
    const frame = () => container.querySelector('iframe[title="costs.xlsx"]') as HTMLIFrameElement;
    await waitFor(() => expect(frame()?.getAttribute('src')).toBe('office://t1/index.html'));
    const post = vi.spyOn(frame().contentWindow!, 'postMessage').mockImplementation(() => {});
    const send = (data: unknown) => act(() => { window.dispatchEvent(new MessageEvent('message', { data, origin: 'office://t1', source: frame().contentWindow })); });
    return { sheet, post, send };
  }

  it('a sheet does not close over a formula the editor refused', async () => {
    const { sheet, post, send } = await openSheet();
    const { flushOffice } = await import('../../src/renderer/components/office/office-store');
    let left!: ReturnType<typeof flushOffice>;
    await waitFor(() => { send({ type: 'yc:office-loaded' }); left = flushOffice(sheet.path); expect(post).toHaveBeenCalledWith({ type: 'yc:office-journal' }, 'office://t1'); });
    send({ type: 'yc:office-journaled', unfinished: true });
    await expect(left).resolves.toMatchObject({ ok: false, message: expect.stringContaining('formula') });
  });

  it('a closing window saves a cell that only finishing it turned into a change', async () => {
    let request!: (id: string) => void;
    const journalDone = vi.fn();
    const { post, send } = await openSheet({ onUnsavedPrompt: () => () => {}, onJournalRequest: vi.fn((cb: (id: string) => void) => { request = cb; return () => {}; }), journalDone } as Partial<OfficeBridge>);
    await waitFor(() => { send({ type: 'yc:office-loaded' }); act(() => request('j1')); expect(post).toHaveBeenCalledWith({ type: 'yc:office-journal' }, 'office://t1'); });
    expect(post).not.toHaveBeenCalledWith({ type: 'yc:office-save' }, 'office://t1');
    send({ yc: 'rpc', id: 1, cmd: 'set_document_modified', args: { modified: true } });
    send({ type: 'yc:office-journaled' });
    await waitFor(() => expect(post).toHaveBeenCalledWith({ type: 'yc:office-save' }, 'office://t1'));
  });

  it('still counts when its save failed', async () => {
    const { setOtherUnsaved, send } = await changed({ invoke: vi.fn(async (_t: string, cmd: string) => { if (cmd === 'save_file') throw new Error("Office doesn't have permission to save this file."); return null; }) });
    send({ yc: 'rpc', id: 2, cmd: 'save_file', args: { data: '' } });
    await waitFor(() => expect(saveStateFor(FILE.path).phase).toBe('failed'));
    expect(setOtherUnsaved).toHaveBeenLastCalledWith(['plan.docx']);
  });

  it("main's refused quit lists it — even with the Office page closed — and asks it to save at once", async () => {
    const { prompt, win } = await changed();
    act(() => prompt()({ mode: 'quit', afterTeardown: false, restartDropped: false }));
    expect(await screen.findByText('plan.docx')).toBeInTheDocument();
    expect(win().postMessage).toHaveBeenCalledWith({ type: 'yc:office-save' }, 'office://t1');
  });

  it('Discard and quit throws its changes away, and goes on only once its recovery journal is gone', async () => {
    let dropped!: () => void;
    const invoke = vi.fn((_t: string, cmd: string) => (cmd === 'recovery_discard' ? new Promise<null>((r) => (dropped = () => r(null))) : Promise.resolve(null)));
    const { prompt, proceedClose } = await changed({ invoke } as Partial<OfficeBridge>);
    act(() => prompt()({ mode: 'quit', afterTeardown: false, restartDropped: false }));
    fireEvent.click(await screen.findByRole('button', { name: 'Discard and quit' }));
    fireEvent.click(screen.getAllByRole('button', { name: 'Discard and quit' }).at(-1)!);
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('t1', 'recovery_discard', {}));
    expect(proceedClose).not.toHaveBeenCalled(); // the quit waits for the journal to go
    await act(async () => { dropped(); await Promise.resolve(); await Promise.resolve(); });
    await waitFor(() => expect(proceedClose).toHaveBeenCalledTimes(1));
    expect(saveStateFor(FILE.path).phase).toBe('saved');
  });

  it('a closing window asks each editor for its newest edits, and answers main after the editor did', async () => {
    let request!: (id: string) => void;
    const journalDone = vi.fn();
    const { win, send } = await changed({ onJournalRequest: vi.fn((cb: (id: string) => void) => { request = cb; return () => {}; }), journalDone } as Partial<OfficeBridge>);
    await waitFor(() => expect(request).toBeDefined());
    send({ type: 'yc:office-loaded' }); // the document is drawn: its editor can be asked
    vi.mocked(win().postMessage).mockClear();
    act(() => request('j1'));
    expect(win().postMessage).toHaveBeenCalledWith({ type: 'yc:office-journal' }, 'office://t1');
    expect(journalDone).not.toHaveBeenCalled();
    send({ type: 'yc:office-journaled' }); // the editor sent its edits (save_changes) and says so
    // Its save was started too (below); main hears "done" once that save is with main.
    send({ yc: 'rpc', id: 3, cmd: 'save_file', args: {} });
    await waitFor(() => expect(journalDone).toHaveBeenCalledWith('j1'));
  });

  // Closing a non-last window asks nothing, so the editor starts its save as the close begins and main
  // hears "done" only once that save's commands have reached main.
  it('a closing window starts the save of unsaved edits, and answers main once the save is with main', async () => {
    let request!: (id: string) => void;
    const journalDone = vi.fn();
    const order: string[] = [];
    const invoke = vi.fn(async (_t: string, cmd: string) => { order.push(cmd); return null; });
    const { win, send } = await changed({ invoke, onJournalRequest: vi.fn((cb: (id: string) => void) => { request = cb; return () => {}; }), journalDone: vi.fn((id: string) => { order.push('journal-done'); journalDone(id); }) } as Partial<OfficeBridge>);
    await waitFor(() => expect(request).toBeDefined());
    send({ type: 'yc:office-loaded' });
    vi.mocked(win().postMessage).mockClear();
    act(() => request('j1'));
    // The save starts at once — not 3–20 s later — and without waiting for anything.
    expect(win().postMessage).toHaveBeenCalledWith({ type: 'yc:office-save' }, 'office://t1');
    expect(win().postMessage).toHaveBeenCalledWith({ type: 'yc:office-journal' }, 'office://t1');
    send({ type: 'yc:office-journaled' });
    // settle: negative — journalDone must still not have fired while the save's bytes are outstanding.
    await act(async () => { await new Promise((r) => setTimeout(r, 50)); });
    expect(journalDone).not.toHaveBeenCalled(); // the save's bytes have not reached main yet
    send({ yc: 'rpc', id: 4, cmd: 'write_editor_bin', args: { data: 'UEs=' } });
    send({ yc: 'rpc', id: 5, cmd: 'save_file', args: {} });
    await waitFor(() => expect(journalDone).toHaveBeenCalledWith('j1'));
    expect(order.indexOf('save_file')).toBeGreaterThanOrEqual(0);
    expect(order.indexOf('save_file')).toBeLessThan(order.indexOf('journal-done'));
  });

  it('a closing window with nothing unsaved starts no save', async () => {
    let request!: (id: string) => void;
    const journalDone = vi.fn();
    const { win, send } = await changed({ onJournalRequest: vi.fn((cb: (id: string) => void) => { request = cb; return () => {}; }), journalDone } as Partial<OfficeBridge>);
    send({ type: 'yc:office-loaded' });
    send({ yc: 'rpc', id: 2, cmd: 'set_document_modified', args: { modified: false } }); // an undo back to saved
    vi.mocked(win().postMessage).mockClear();
    act(() => request('j1'));
    send({ type: 'yc:office-journaled' });
    await waitFor(() => expect(journalDone).toHaveBeenCalledWith('j1'));
    expect(win().postMessage).not.toHaveBeenCalledWith({ type: 'yc:office-save' }, 'office://t1');
  });

  it('edits kept for a file that changed since are offered, and Recover reopens the editor with them', async () => {
    const opened = vi.fn(async () => ({ ok: true as const, token: 't1', origin: 'office://t1', recoverOffer: true as const }));
    const invoke = vi.fn(async (_t: string, cmd: string) => (cmd === 'recovery_accept_held' ? true : null));
    withOffice({ open: opened, invoke } as Partial<OfficeBridge>);
    act(() => openDoc(FILE));
    render(<OfficeView />);
    expect(await screen.findByRole('button', { name: 'Recover unsaved changes' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Recover unsaved changes' }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('t1', 'recovery_accept_held', {}));
    await waitFor(() => expect(opened).toHaveBeenCalledTimes(2)); // the editor reopens and replays them
  });

  it('Discard on that offer drops the kept edits and leaves the document as it opened', async () => {
    const opened = vi.fn(async () => ({ ok: true as const, token: 't1', origin: 'office://t1', recoverOffer: true as const }));
    const invoke = vi.fn(async () => null);
    withOffice({ open: opened, invoke } as Partial<OfficeBridge>);
    act(() => openDoc(FILE));
    render(<OfficeView />);
    fireEvent.click(await screen.findByRole('button', { name: 'Discard' }));
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(invoke).toHaveBeenCalledWith('t1', 'recovery_discard_held', {}));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Recover unsaved changes' })).toBeNull());
    expect(opened).toHaveBeenCalledTimes(1);
  });

  // It deletes the only copy of that typing, so one stray click must not do it.
  it('Discard on that offer asks first, and Cancel keeps the changes and the offer', async () => {
    const invoke = vi.fn(async () => null);
    withOffice({ open: vi.fn(async () => ({ ok: true as const, token: 't1', origin: 'office://t1', recoverOffer: true as const })), invoke } as Partial<OfficeBridge>);
    act(() => openDoc(FILE));
    render(<OfficeView />);
    fireEvent.click(await screen.findByRole('button', { name: 'Discard' }));
    expect(screen.getByText('Discard unsaved changes?')).toBeInTheDocument();
    fireEvent.click(within(screen.getByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByText('Discard unsaved changes?')).toBeNull();
    expect(invoke).not.toHaveBeenCalledWith('t1', 'recovery_discard_held', {});
    expect(screen.getByText(/file has changed since/)).toBeInTheDocument();
  });

  it('a reload saves first, and reloads whether or not the save made it (the journal keeps the rest)', async () => {
    const store = await import('../../src/renderer/components/office/office-store');
    const flush = vi.fn(async () => ({ ok: false as const, message: 'no' }));
    store.registerFlush(FILE.path, flush);
    store.registerFlush('/threw.docx', () => Promise.reject(new Error('boom')));
    const reload = vi.fn();
    await act(async () => { store.reloadAfterOfficeSave(reload); await Promise.resolve(); await Promise.resolve(); });
    expect(flush).toHaveBeenCalledWith(4_000);
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("never vetoes an unload, and leaves a text file's own veto standing", async () => {
    await changed();
    const blocked = () => { const ev = new Event('beforeunload', { cancelable: true }); window.dispatchEvent(ev); return ev.defaultPrevented; };
    expect(blocked()).toBe(false); // an unsaved Office document: its edits are in the journal
    const handler = (e: BeforeUnloadEvent) => { e.preventDefault(); };
    window.addEventListener('beforeunload', handler);
    expect(blocked()).toBe(true);
    window.removeEventListener('beforeunload', handler);
  });

  it('says on the strip when the editor recovered changes, and says more when the file also changed outside', async () => {
    const recover = async (outsideChange: boolean) => {
      const { send, unmount } = await changed({ invoke: vi.fn(async (_t: string, cmd: string) => (cmd === 'recovery_load' ? { data: '', changes: ['c'], outsideChange } : null)) });
      send({ yc: 'rpc', id: 3, cmd: 'recovery_load', args: { id: 'x' } });
      await waitFor(() => expect(saveStateFor(FILE.path).note).toMatch(/recovered/i)); // the strip says changes were recovered
      const note = saveStateFor(FILE.path).note;
      unmount();
      return note;
    };
    const plain = await recover(false);
    cleanup();
    resetOfficeStoreForTests();
    expect(await recover(true)).not.toBe(plain);
  });
});

describe('the kept, hidden Office view', () => {
  function host(open: boolean) {
    return (
      // WHY FloatingNotices here: the save-failed notice goes through announce (stays until closed), which App draws with this.
      <>
        <ArtifactProvider value={{ state: { ...initialArtifactState, pageViewOpen: open, openPageId: OFFICE_PAGE_ID }, dispatch: vi.fn() }}>
          <PageHost settingsOpen={false} onToggleSettings={() => {}} onCreatePage={() => {}} />
        </ArtifactProvider>
        <FloatingNotices />
      </>
    );
  }

  it('takes no focus or keyboard while hidden, and lets go of a focused editor', async () => {
    withOffice();
    act(() => openDoc(FILE));
    const { container, rerender } = render(host(true));
    const frame = await waitFor(() => { const f = frameOf(container) as HTMLIFrameElement; expect(f).not.toBeNull(); return f; });
    frame.focus();
    expect(document.activeElement).toBe(frame);
    rerender(host(false));
    expect(frame.closest('[inert]')).not.toBeNull();
    expect(document.activeElement).not.toBe(frame);
    rerender(host(true));
    expect(frame.closest('[inert]')).toBeNull();
  });

  it('does not show (or hold Escape for) its Versions window while hidden', async () => {
    withOffice({ versions: vi.fn(async () => []) });
    act(() => openDoc(FILE));
    const { rerender } = render(host(true));
    const { showVersions } = await import('../../src/renderer/components/office/office-store');
    act(() => showVersions(FILE));
    expect(await screen.findByText(/no earlier versions/i)).toBeInTheDocument();
    rerender(host(false));
    expect(screen.queryByText(/no earlier versions/i)).toBeNull();
    rerender(host(true));
    expect(await screen.findByText(/no earlier versions/i)).toBeInTheDocument();
  });

  it('says so outside the page when a tab closed while hidden could not save', async () => {
    withOffice({ invoke: vi.fn(async (_t: string, cmd: string) => { if (cmd === 'save_file') throw new Error("Office doesn't have permission to save this file."); return null; }) });
    act(() => openDoc(FILE));
    const { container, rerender } = render(host(true));
    await waitFor(() => { const f = frameOf(container) as HTMLIFrameElement; expect(f?.getAttribute('src')).toBe('office://t1/index.html'); return f; });
    // WHY re-read the frame's window each time: jsdom can swap it after the src is set (see
    // editor-frame-relay.test.tsx), and under load that happens after this point.
    const win = () => { const w = (frameOf(container) as HTMLIFrameElement).contentWindow!; if (!vi.isMockFunction(w.postMessage)) vi.spyOn(w, 'postMessage').mockImplementation(() => {}); return w; };
    const send = (data: unknown) => act(() => { window.dispatchEvent(new MessageEvent('message', { data, origin: 'office://t1', source: win() })); });
    // WHY resend until it registers: the frame's message listener is attached in an effect after
    // the render that set the src, and under a loaded suite it can land later — a change sent
    // before it was simply lost, so the close had nothing to save and no toast came.
    const { closeDoc, saveStateFor } = await import('../../src/renderer/components/office/office-store');
    await waitFor(() => {
      send({ yc: 'rpc', id: 1, cmd: 'set_document_modified', args: { modified: true } });
      expect(saveStateFor(FILE.path).phase).toBe('unsaved');
    });
    rerender(host(false));
    act(() => closeDoc(FILE.path));
    send({ yc: 'rpc', id: 2, cmd: 'save_file', args: { data: '' } });
    // The toast's own action is the structural signal that the failure notice is up.
    expect(await screen.findByRole('button', { name: 'Open Office' })).toBeInTheDocument();
    expect(screen.getByText(/save plan\.docx/i)).toBeInTheDocument(); // and it names the file
    expect(officeDocFor(FILE.path)).toMatchObject({ closing: false });
  });
});

describe('Save a copy while the editor could still change', () => {
  // The failed-save alert is already up, so only a CHANGE in it shows the copy has been answered.
  async function clickSaveCopyAndAwaitAnswer() {
    const button = await screen.findByRole('button', { name: 'Save a copy…' });
    const before = screen.getByRole('alert').textContent;
    fireEvent.click(button);
    await waitFor(() => {
      expect(document.querySelector('[aria-busy="true"]')).toBeNull();
      expect(screen.getByRole('alert').textContent).not.toBe(before);
    });
  }
  const COPY = '/home/you/Documents/plan (copy).docx';
  async function failedWith(opts: { againUnchanged?: boolean; writeFails?: boolean; handsOver?: (n: number) => boolean } = {}) {
    const saveCopy = vi.fn(async (_t: string, mode: string) => {
      if (mode === 'check') return { ok: true as const, possible: true };
      if (mode === 'save') return { ok: true as const, folder: 'Documents', path: COPY };
      return { ok: true as const, folder: 'Documents', path: COPY, unchanged: opts.againUnchanged ?? true };
    });
    const office = withOffice({
      saveCopy,
      invoke: vi.fn(async (_t: string, cmd: string) => {
        if (cmd === 'save_file') throw new Error("Office doesn't have permission to save this file.");
        if (cmd === 'write_editor_bin' && opts.writeFails) throw new Error("The disk is full, so Office couldn't save this file.");
        return null;
      }),
    });
    act(() => openDoc(FILE));
    const r = render(<OfficeView />);
    const iframe = await waitFor(() => { const f = frameOf(r.container) as HTMLIFrameElement; expect(f?.getAttribute('src')).toBe('office://t1/index.html'); return f; });
    const from = (data: unknown) => window.dispatchEvent(new MessageEvent('message', { data, origin: 'office://t1', source: iframe.contentWindow }));
    let overlaySeen = false;
    let asked = 0;
    vi.spyOn(iframe.contentWindow!, 'postMessage').mockImplementation((msg: unknown) => {
      if ((msg as { type?: string }).type !== 'yc:office-save') return;
      if (r.container.querySelector('[aria-busy="true"]')) overlaySeen = true;
      const n = ++asked;
      queueMicrotask(() => act(() => {
        // An editor that skips the hand-over sends only save_file.
        if (opts.handsOver?.(n) ?? true) from({ yc: 'rpc', id: Math.random(), cmd: 'write_editor_bin', args: { data: 'x' } });
        from({ yc: 'rpc', id: Math.random(), cmd: 'save_file', args: { data: '' } });
      }));
    });
    act(() => markFailed(FILE.path, "Office doesn't have permission to save this file."));
    return { office, saveCopy, overlay: () => overlaySeen, ...r };
  }

  it('blocks the editor with "Saving a copy…" while it runs, checks once more, then switches', async () => {
    const { saveCopy, overlay, container } = await failedWith();
    fireEvent.click(await screen.findByRole('button', { name: 'Save a copy…' }));
    await waitFor(() => expect(officeDocFor(COPY)).not.toBeNull());
    expect(overlay()).toBe(true);
    expect(saveCopy.mock.calls.map((c) => c[1]).filter((m) => m !== 'check')).toEqual(['save', 'again']);
    expect(container.querySelector('[aria-busy="true"]')).toBeNull();
  });

  it("shows main's refusal of a copy target that is open in Office, on the strip, and does not switch", async () => {
    const { saveCopy } = await failedWith();
    saveCopy.mockImplementation(async (_t: string, mode: string) => (mode === 'check' ? { ok: true as const, possible: true } : { ok: false as const, message: 'MAIN-REFUSAL-MARKER' }) as never);
    fireEvent.click(await screen.findByRole('button', { name: 'Save a copy…' }));
    expect(await screen.findByText('MAIN-REFUSAL-MARKER')).toBeInTheDocument();
    expect(officeDocFor(COPY)).toBeNull();
  });

  it('does not switch when handing the editor\'s bytes to main failed before the copy (I3)', async () => {
    const { saveCopy } = await failedWith({ writeFails: true });
    await clickSaveCopyAndAwaitAnswer();
    expect(saveCopy.mock.calls.map((c) => c[1])).not.toContain('save');
    expect(officeDocFor(COPY)).toBeNull();
    expect(officeDocFor(FILE.path)).not.toBeNull();
  });
  // The copy is made only from bytes handed over for THIS request, never an older Editor.bin.
  it('does not copy or switch when the editor hands nothing over before the copy', async () => {
    const { saveCopy } = await failedWith({ handsOver: () => false });
    await clickSaveCopyAndAwaitAnswer();
    expect(saveCopy.mock.calls.map((c) => c[1])).not.toContain('save');
    expect(officeDocFor(COPY)).toBeNull();
    expect(officeDocFor(FILE.path)).not.toBeNull();
  });

  it('does not switch when the final check gets no hand-over', async () => {
    const { saveCopy } = await failedWith({ handsOver: (n) => n === 1 });
    fireEvent.click(await screen.findByRole('button', { name: 'Save a copy…' }));
    // The copy from 'save' is kept and called older, never deleted (M5).
    expect(await screen.findByText(/older.*Documents/i)).toBeInTheDocument();
    expect(saveCopy.mock.calls.map((c) => c[1]).filter((m) => m !== 'check')).toEqual(['save']);
    expect(officeDocFor(COPY)).toBeNull();
    expect(officeDocFor(FILE.path)).not.toBeNull();
  });

  it('disables the strip and makes the editor inert while the copy runs', async () => {
    const { container, saveCopy } = await failedWith();
    let release!: () => void;
    saveCopy.mockImplementation(async (_t: string, mode: string) => {
      if (mode === 'check') return { ok: true as const, possible: true };
      if (mode === 'save') { await new Promise<void>((r) => (release = r)); return { ok: true as const, folder: 'Documents', path: COPY }; }
      return { ok: true as const, folder: 'Documents', path: COPY, unchanged: true };
    });
    fireEvent.click(await screen.findByRole('button', { name: 'Save a copy…' }));
    await waitFor(() => expect(saveCopy).toHaveBeenCalledWith('t1', 'save'));
    expect(screen.getByRole('button', { name: 'Try again' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Close without saving' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Versions' })).toBeDisabled();
    expect(frameOf(container)!.hasAttribute('inert')).toBe(true);
    await act(async () => { release(); });
    await waitFor(() => expect(officeDocFor(COPY)).not.toBeNull());
  });
});

describe('small follow-ups', () => {
  it('the briefcase opens the copy after an in-place Save a copy', async () => {
    const COPY = '/home/you/Documents/plan (copy).docx';
    withOffice();
    const { officeHeaderAction } = await import('../../src/renderer/components/office/use-office-edit-screen');
    const { useOfficeAvailable } = await import('../../src/renderer/components/office/office-availability');
    const { result } = renderHook(() => useOfficeAvailable());
    await waitFor(() => expect(result.current).toBe(true));
    const { noteInlineCopy } = await import('../../src/renderer/components/office/office-store');
    noteInlineCopy(FILE.path, COPY);
    const dispatch = vi.fn();
    act(() => officeHeaderAction(FILE.path, dispatch)!.onClick());
    await waitFor(() => expect(officeDocFor(COPY)).not.toBeNull());
    expect(officeDocFor(FILE.path)).toBeNull();
  });

});

// A restore replaces the file under an open editor. The editor's unsaved typing is saved first
// (kept by main as "Kept before a restore"), and the editor then reopens the restored file.
describe('restoring a kept version of an open document', () => {
  const V1 = { id: '2026-09-28T090000.000Z-abcd', at: '2026-09-28T09:00:00.000Z', reason: 'opened' as const, bytes: 37_000 };

  async function editing(over: Partial<OfficeBridge> = {}) {
    let pushChanged: ((p: { path: string; token: string }) => void) | null = null;
    let opens = 0;
    const office = withOffice({
      open: vi.fn(async () => { opens += 1; return { ok: true as const, token: `t${opens}`, origin: `office://t${opens}` }; }),
      invoke: vi.fn(async () => 'ok'),
      versions: vi.fn(async () => [V1]),
      onChanged: vi.fn((cb) => { pushChanged = cb; return () => {}; }),
      restore: vi.fn(async () => { pushChanged?.({ path: FILE.path, token: 't1' }); return { ok: true as const }; }),
      ...over,
    });
    act(() => openDoc(FILE));
    const r = render(<OfficeView />);
    const iframe = await waitFor(() => { const f = frameOf(r.container) as HTMLIFrameElement; expect(f?.getAttribute('src')).toBe('office://t1/index.html'); return f; });
    const from = (data: unknown) => act(() => { window.dispatchEvent(new MessageEvent('message', { data, origin: 'office://t1', source: iframe.contentWindow })); });
    // The editor answers "save now" as it really does: its bytes, then save_file.
    vi.spyOn(iframe.contentWindow!, 'postMessage').mockImplementation((msg: unknown) => {
      if ((msg as { type?: string }).type !== 'yc:office-save') return;
      queueMicrotask(() => { for (const cmd of ['write_editor_bin', 'save_file']) from({ yc: 'rpc', id: Math.random(), cmd, args: {} }); });
    });
    const { saveStateFor, showVersions } = await import('../../src/renderer/components/office/office-store');
    // Typing autosave has not written yet (resent until the frame's listener is attached).
    await waitFor(() => { from({ yc: 'rpc', id: 1, cmd: 'set_document_modified', args: { modified: true } }); expect(saveStateFor(FILE.path).phase).toBe('unsaved'); });
    act(() => showVersions(FILE));
    await screen.findByText('When you opened it');
    return { office, from, ...r };
  }

  it('saves the unsaved typing first, then restores, then reopens the editor on the restored file', async () => {
    const { office, container } = await editing();
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
    await waitFor(() => expect(office.restore).toHaveBeenCalledWith(FILE.path, V1.id));
    const invoke = vi.mocked(office.invoke);
    const saved = invoke.mock.calls.findIndex((c) => c[1] === 'save_file');
    expect(saved).toBeGreaterThanOrEqual(0);
    expect(invoke.mock.invocationCallOrder[saved]).toBeLessThan(vi.mocked(office.restore!).mock.invocationCallOrder[0]);
    // The old editor lets go of its token and a fresh one opens the restored file.
    await waitFor(() => expect(office.close).toHaveBeenCalledWith('t1'));
    await waitFor(() => expect(frameOf(container)?.getAttribute('src')).toBe('office://t2/index.html'));
    expect(office.open).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(screen.queryByText('When you opened it')).toBeNull());
  });

  it('restores nothing when the unsaved typing cannot be saved, and says why', async () => {
    const { office } = await editing({ invoke: vi.fn(async (_t: string, cmd: string) => { if (cmd === 'save_file') throw new Error("This file is on a read-only disk, so Office couldn't save it."); return 'ok'; }) });
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
    // Inside the Versions window: the strip behind it has an alert of its own for the same failed save.
    const versions = screen.getByText('When you opened it').closest<HTMLElement>('[role="dialog"]')!;
    expect(await within(versions).findByRole('alert')).toBeInTheDocument();
    expect(office.restore).not.toHaveBeenCalled();
    expect(office.close).not.toHaveBeenCalled();
  });

  it("shows main's reason when a restore is refused, and keeps the editor as it is", async () => {
    const { office } = await editing({ restore: vi.fn(async () => ({ ok: false as const, message: 'MAIN-REFUSAL-MARKER' })) });
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
    expect(await screen.findByText('MAIN-REFUSAL-MARKER')).toBeInTheDocument();
    expect(office.close).not.toHaveBeenCalled();
  });

  it('cannot be dismissed while a restore runs, and keeps its state when the page is hidden and shown again', async () => {
    let finish!: () => void;
    const { office, rerender } = await editing({ restore: vi.fn(() => new Promise<{ ok: true }>((r) => { finish = () => r({ ok: true }); })) });
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
    await waitFor(() => expect(office.restore).toHaveBeenCalled());
    expect(screen.getByRole('button', { name: 'Restoring…' })).toBeDisabled();
    // Escape, the ✕ and a click outside do nothing while it runs.
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(screen.getByRole('button', { name: 'Close Versions' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Close Versions' }));
    expect(screen.getByText('When you opened it')).toBeInTheDocument();
    // Hidden mid-restore: not shown, but still there — and still restoring when shown again.
    rerender(<OfficeView visible={false} />);
    expect(screen.queryByText('When you opened it')).toBeNull();
    rerender(<OfficeView visible />);
    expect(screen.getByRole('button', { name: 'Restoring…' })).toBeInTheDocument();
    await act(async () => { finish(); });
    await waitFor(() => expect(screen.queryByText('When you opened it')).toBeNull());
  });

  it('keeps typing that slipped in after the save, instead of reloading over it', async () => {
    let fromFrame!: (d: unknown) => void;
    const { office } = await editing({
      restore: vi.fn(async () => {
        // A change reaches the editor after its save and before the restore's answer.
        fromFrame({ yc: 'rpc', id: 77, cmd: 'set_document_modified', args: { modified: true } });
        const onChanged = vi.mocked(office.onChanged!).mock.calls[0][0];
        onChanged({ path: FILE.path, token: 't1' });
        return { ok: true as const };
      }),
    }).then((r) => { fromFrame = r.from; return r; });
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
    expect(await screen.findByText(/unsaved changes/i)).toBeInTheDocument();
    expect(office.close).not.toHaveBeenCalled();
    expect(office.open).toHaveBeenCalledTimes(1);
  });

  it('offers no Retry for kept typing, and Save a copy writes only the copy, never the restored file', async () => {
    let fromFrame!: (d: unknown) => void;
    const saveCopy = vi.fn(async (_t: string, mode: string, _bin?: string) => (mode === 'check'
      ? { ok: true as const, possible: false }
      : { ok: true as const, folder: 'Documents', path: '/home/you/Documents/plan (copy).docx', unchanged: true }));
    const { office, container } = await editing({
      saveCopy,
      restore: vi.fn(async () => {
        fromFrame({ yc: 'rpc', id: 77, cmd: 'set_document_modified', args: { modified: true } });
        vi.mocked(office.onChanged!).mock.calls[0][0]({ path: FILE.path, token: 't1' });
        return { ok: true as const };
      }),
    }).then((r) => { fromFrame = r.from; return r; });
    fireEvent.click(screen.getByRole('button', { name: 'Restore' }));
    await screen.findByText(/unsaved changes/i);
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Close without saving' })).toBeInTheDocument();
    const invoke = vi.mocked(office.invoke);
    const savesBefore = invoke.mock.calls.filter((c) => c[1] === 'save_file' || c[1] === 'write_editor_bin').length;
    // The editor answers "save now" with its bytes, then save_file — as it really does.
    const iframe = frameOf(container) as HTMLIFrameElement;
    vi.spyOn(iframe.contentWindow!, 'postMessage').mockImplementation((msg: unknown) => {
      if ((msg as { type?: string }).type !== 'yc:office-save') return;
      queueMicrotask(() => {
        fromFrame({ yc: 'rpc', id: 'w', cmd: 'write_editor_bin', args: { data: 'VFlQSU5H' } });
        fromFrame({ yc: 'rpc', id: 's', cmd: 'save_file', args: {} });
      });
    });
    // A late main refusal of an earlier save must not replace the strip's message either.
    act(() => markFailed(FILE.path, 'This file was restored from a kept version, so Office is reloading it.'));
    expect(screen.getByText(/unsaved changes/i)).toBeInTheDocument();
    fireEvent.click(await screen.findByRole('button', { name: 'Save a copy…' }));
    await waitFor(() => expect(saveCopy).toHaveBeenCalledWith('t1', 'save', 'VFlQSU5H'));
    // The copy holds the newest typing, so it is not called an older one.
    expect((await screen.findByText(/copy.*Documents/i)).textContent).not.toMatch(/older/i);
    // Nothing of the kept typing reached main as a save or as the session's Editor.bin.
    expect(invoke.mock.calls.filter((c) => c[1] === 'save_file' || c[1] === 'write_editor_bin').length).toBe(savesBefore);
  });
});

// Two editors holding one document token (the same file named two ways in one window): a
// restore is decided per editor. The clean one reloads; the one with typing keeps it, and
// nothing it holds may reach the file or the session the reloaded one saves from.
describe('two editors on one document when a restore lands', () => {
  it('reloads the clean one, and the one with typing never saves or hands its bytes to main', async () => {
    let push: ((p: { path: string; token: string }) => void) | null = null;
    const saveCopy = vi.fn(async () => ({ ok: true as const, folder: 'Documents', path: '/home/you/Documents/b (copy).docx', unchanged: true }));
    const office = withOffice({
      invoke: vi.fn(async () => 'ok'),
      onChanged: vi.fn((cb) => { push = cb; return () => {}; }),
      saveCopy,
    });
    const A: OfficeFile = { ...FILE, path: '/home/you/plan.docx', name: 'plan.docx' };
    const B: OfficeFile = { ...FILE, path: '/home/you/link-to-plan.docx', name: 'link-to-plan.docx' };
    const bRef = React.createRef<EditorFrameHandle>();
    const { container } = render(<><EditorFrame file={A} /><EditorFrame ref={bRef} file={B} /></>);
    const frames = await waitFor(() => {
      const fa = container.querySelector('iframe[title="plan.docx"]') as HTMLIFrameElement;
      const fb = container.querySelector('iframe[title="link-to-plan.docx"]') as HTMLIFrameElement;
      expect(fa?.getAttribute('src')).toBe('office://t1/index.html');
      expect(fb?.getAttribute('src')).toBe('office://t1/index.html');
      return { fa, fb };
    });
    const fromB = (data: unknown) => act(() => { window.dispatchEvent(new MessageEvent('message', { data, origin: 'office://t1', source: frames.fb.contentWindow })); });
    vi.spyOn(frames.fa.contentWindow!, 'postMessage').mockImplementation(() => {});
    vi.spyOn(frames.fb.contentWindow!, 'postMessage').mockImplementation((msg: unknown) => {
      if ((msg as { type?: string }).type !== 'yc:office-save') return;
      queueMicrotask(() => {
        fromB({ yc: 'rpc', id: 'w', cmd: 'write_editor_bin', args: { data: 'T0xE' } });
        fromB({ yc: 'rpc', id: 's', cmd: 'save_file', args: {} });
      });
    });
    await waitFor(() => { fromB({ yc: 'rpc', id: 1, cmd: 'set_document_modified', args: { modified: true } }); expect(saveStateFor(B.path).phase).toBe('unsaved'); });
    act(() => push!({ path: A.path, token: 't1' }));
    // A (clean) lets go of t1 and opens again; B keeps its typing and says so.
    await waitFor(() => expect(office.close).toHaveBeenCalledWith('t1'));
    await waitFor(() => expect(office.open).toHaveBeenCalledTimes(3));
    expect(saveStateFor(B.path)).toMatchObject({ phase: 'failed', keptAfterRestore: true });
    const invoke = vi.mocked(office.invoke);
    invoke.mockClear();
    // B's Retry does nothing; B's editor saving on its own is answered by the host.
    act(() => bRef.current!.save());
    fromB({ yc: 'rpc', id: 2, cmd: 'write_editor_bin', args: { data: 'T0xE' } });
    fromB({ yc: 'rpc', id: 3, cmd: 'save_file', args: {} });
    // B's Save a copy hands its own bytes to the copy only.
    await act(async () => { await bRef.current!.saveCopy(); });
    expect(saveCopy).toHaveBeenCalledWith('t1', 'save', 'T0xE');
    expect(invoke.mock.calls.filter((c) => c[1] === 'save_file' || c[1] === 'write_editor_bin')).toEqual([]);
  });

  it('after Close without saving, the editor that kept its typing sends nothing to main and main drops its pictures', async () => {
    let push: ((p: { path: string; token: string }) => void) | null = null;
    const saveCopy = vi.fn(async () => ({ ok: true as const, released: true as const }));
    const office = withOffice({ invoke: vi.fn(async () => 'ok'), onChanged: vi.fn((cb) => { push = cb; return () => {}; }), saveCopy });
    const ref = React.createRef<EditorFrameHandle>();
    const { container } = render(<EditorFrame ref={ref} file={FILE} />);
    const iframe = await waitFor(() => { const f = frameOf(container) as HTMLIFrameElement; expect(f?.getAttribute('src')).toBe('office://t1/index.html'); return f; });
    vi.spyOn(iframe.contentWindow!, 'postMessage').mockImplementation(() => {});
    const from = (data: unknown) => act(() => { window.dispatchEvent(new MessageEvent('message', { data, origin: 'office://t1', source: iframe.contentWindow })); });
    await waitFor(() => { from({ yc: 'rpc', id: 1, cmd: 'set_document_modified', args: { modified: true } }); expect(saveStateFor(FILE.path).phase).toBe('unsaved'); });
    act(() => push!({ path: FILE.path, token: 't1' }));
    expect(saveStateFor(FILE.path)).toMatchObject({ keptAfterRestore: true });
    // Braces: discard() returns a promise, and handing it to act() leaves React unable to render in every later test.
    act(() => { void ref.current!.discard(); });
    expect(saveCopy).toHaveBeenCalledWith('t1', 'release');
    const invoke = vi.mocked(office.invoke);
    invoke.mockClear();
    // Still the old document until it goes away: anything it sends is answered here.
    for (const cmd of ['set_document_modified', 'write_editor_bin', 'save_file', 'js_log']) from({ yc: 'rpc', id: cmd, cmd, args: { modified: true, data: 'T0xE' } });
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe('the "Saved a copy" note', () => {
  it('stays its full time after a second copy to the same folder', () => {
    vi.useFakeTimers();
    markCopied(FILE.path, 'Documents');
    vi.advanceTimersByTime(5_000);
    markCopied(FILE.path, 'Documents');
    // The first copy's time is up; the second note still has three seconds to go.
    vi.advanceTimersByTime(4_000);
    expect(saveStateFor(FILE.path).copiedTo).toBe('Documents');
    vi.advanceTimersByTime(5_000);
    expect(saveStateFor(FILE.path).copiedTo).toBeUndefined();
  });
});

describe('after the restore tests', () => {
  it('React still renders', () => {
    const r = render(<div data-testid="after">x</div>);
    expect(r.queryByTestId('after')).not.toBeNull();
  });
});
