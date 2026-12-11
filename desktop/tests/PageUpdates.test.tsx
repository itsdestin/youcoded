// @vitest-environment jsdom
// Page updates (pages sharing slice 5): the banner, its popup, Later, and keep-my-changes, on stand-in channels. Pins what a person sees:
// an unchanged copy gets one Update button, a changed copy gets Review update with the three choices, Later hides the banner but not the
// dot, a failed Update says why with Try again, and keep-my-changes hands the chat's opening message back to the screen.
import React from 'react';
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, screen, fireEvent, waitFor } from '@testing-library/react';
import { PageUpdateBanner, RailUpdateDot, KeepChangesTray } from '../src/renderer/components/pages/sharing/PageUpdates';

afterEach(() => { cleanup(); delete (window as { claude?: unknown }).claude; });

let seq = 0;
/** A fresh page id per test: the update list and "Later" are shared, in-memory, for the whole app run. */
function setup(entry: { changed: boolean } | null, extra: Record<string, unknown> = {}) {
  const pageId = `personal:money-${++seq}`;
  let list = entry ? [{ pageId, contentId: 'sha256:new', changed: entry.changed }] : [];
  const updateApply = vi.fn(async (_p: string, c: string) => { if (c !== 'later') list = []; return { ok: true as const, ...(c === 'keep-changes' ? { chatMessage: 'Bring over what is new.' } : {}) }; });
  (window as unknown as { claude: unknown }).claude = { pageShare: { updates: async () => list, onUpdateChanged: () => () => {}, updateApply, keepChanges: vi.fn(async () => ({ ok: true as const })), ...extra } };
  return { pageId, updateApply };
}

describe('the update banner', () => {
  it('an unchanged copy: one sentence, Later and Update; Update asks main for the update with the version it saw', async () => {
    const { pageId, updateApply } = setup({ changed: false });
    render(<PageUpdateBanner pageId={pageId} name="Money" onKeepChanges={() => {}} />);
    await screen.findByText('A new version of Money is available.');
    expect(screen.queryByRole('button', { name: 'Review update' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Update' }));
    await waitFor(() => expect(updateApply).toHaveBeenCalledWith(pageId, 'update', 'sha256:new'));
    await waitFor(() => expect(screen.queryByText('A new version of Money is available.')).toBeNull());
  });

  it('a changed copy: Review update opens the three choices, and Update and keep my changes hands the chat message back', async () => {
    const { pageId, updateApply } = setup({ changed: true });
    const onKeep = vi.fn();
    render(<PageUpdateBanner pageId={pageId} name="Money" onKeepChanges={onKeep} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Review update' }));
    expect(screen.getByText('You changed this page since you added it.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Replace with the new one' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Keep mine' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Update and keep my changes' }));
    await waitFor(() => expect(updateApply).toHaveBeenCalledWith(pageId, 'keep-changes', 'sha256:new'));
    await waitFor(() => expect(onKeep).toHaveBeenCalledWith('Bring over what is new.'));
  });

  it('Later hides the banner, tells main, and the dot in the side list stays', async () => {
    const { pageId, updateApply } = setup({ changed: false });
    render(<><PageUpdateBanner pageId={pageId} name="Money" onKeepChanges={() => {}} /><RailUpdateDot pageId={pageId} /></>);
    fireEvent.click(await screen.findByRole('button', { name: 'Later' }));
    expect(updateApply).toHaveBeenCalledWith(pageId, 'later');
    await waitFor(() => expect(screen.queryByText('A new version of Money is available.')).toBeNull());
    expect(screen.getByRole('img', { name: 'Update available' })).toBeInTheDocument();
  });

  it('a failed Update keeps the banner, says why and offers Try again', async () => {
    const { pageId } = setup({ changed: false }, { updateApply: vi.fn(async () => ({ ok: false as const, code: 'SYNCING', message: 'Syncing... try again in a moment.' })) });
    render(<PageUpdateBanner pageId={pageId} name="Money" onKeepChanges={() => {}} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Update' }));
    await screen.findByText('Syncing... try again in a moment.');
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument();
  });

  it('draws nothing for a page with no update', async () => {
    const { pageId } = setup(null);
    const { container } = render(<PageUpdateBanner pageId={pageId} name="Money" onKeepChanges={() => {}} />);
    await waitFor(() => expect(container).toBeEmptyDOMElement());
  });
});

describe('keep my changes', () => {
  it('Keep this version and Put back each ask main once, and a refusal shows main\'s sentence with its reasons', async () => {
    const keepChanges = vi.fn(async (_p: string, a: string) => (a === 'keep' ? { ok: false as const, code: 'CHECKS_FAILED', message: 'This version cannot be kept yet.', problems: ['a program file was changed'] } : { ok: true as const }));
    (window as unknown as { claude: unknown }).claude = { pageShare: { keepChanges } };
    const onDone = vi.fn();
    render(<KeepChangesTray pageId="personal:money" name="Money" onDone={onDone} />);
    fireEvent.click(screen.getByRole('button', { name: 'Keep this version' }));
    await screen.findByText('This version cannot be kept yet.');
    expect(onDone).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Put back' }));
    await waitFor(() => expect(onDone).toHaveBeenCalledOnce());
    expect(keepChanges.mock.calls.map((c) => c[1])).toEqual(['keep', 'put-back']);
  });
});
