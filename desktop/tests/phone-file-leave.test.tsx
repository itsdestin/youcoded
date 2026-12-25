// @vitest-environment jsdom
// ‹ on a phone's open Office file while the computer is out of reach: once waits for the save, again asks.
import '@testing-library/jest-dom/vitest';
import { forwardRef, useEffect, useImperativeHandle, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';

const h = vi.hoisted(() => ({ finish: null as null | ((ok: boolean) => void), saves: 0, discarded: vi.fn() }));
vi.mock('../src/renderer/hooks/use-phone-layout', async (orig) => ({ ...(await orig<object>()), usePhoneLayout: () => true }));
vi.mock('../src/renderer/platform', async (orig) => ({ ...(await orig<object>()), isRemoteMode: () => true }));
// The head's own buttons only: its menus need the whole app.
vi.mock('../src/renderer/components/header/phone-place-nav', () => ({
  PhonePlaceTop: ({ onBack, extra }: any) => <div><button aria-label="Back" onClick={onBack} />{extra}</div>, PhonePlaceFoot: () => null,
}));
vi.mock('../src/renderer/components/office/office-store', async (orig) => ({ ...(await orig<object>()), discardOffice: h.discarded }));
vi.mock('../src/renderer/components/artifact-views/ActiveArtifactView', async (orig) => ({
  ...(await orig<object>()),
  ActiveArtifactView: forwardRef(function Fake({ onEditStateChange }: any, ref) {
    const [editing, setEditing] = useState(true);
    useEffect(() => { onEditStateChange?.({ editing, dirty: false, isEditable: true, autosaves: true, versions: false }); }, [editing, onEditStateChange]);
    useImperativeHandle(ref, () => ({
      editing, dirty: false, autosaves: true, startEdit() {}, openVersions() {}, cancelEdit: () => setEditing(false),
      saveEdit: () => { h.saves += 1; return new Promise<boolean>((r) => { h.finish = (ok) => { if (ok) setEditing(false); r(ok); }; }); },
    }), [editing]);
    return <p>the editor</p>;
  }),
}));

import { FilesTab } from '../src/renderer/components/project-view/tabs/FilesTab';
import { EscCloseProvider } from '../src/renderer/hooks/use-esc-close';
import { DESKTOP_WINDOW_CAPABILITIES } from '../src/shared/capabilities';
import { installFiringIntersectionObserver } from './helpers/firing-intersection-observer';

beforeEach(() => {
  h.finish = null; h.saves = 0; h.discarded.mockClear();
  installFiringIntersectionObserver();
  (window as any).matchMedia = (q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  (window as any).claude = {
    capabilities: DESKTOP_WINDOW_CAPABILITIES,
    artifacts: {
      listAllFiles: () => Promise.resolve({ ok: true, files: [] }),
      listFolder: () => Promise.resolve({ ok: true, files: [], dirs: [], hasMore: false }),
      onChanged: () => () => {}, watchProject: () => Promise.reject(new Error('no watcher in tests')),
      get: () => Promise.resolve({ ok: true, content: null, orphan: false, mtimeMs: 1 }),
      searchContent: () => Promise.resolve({ ok: true, hits: [{ path: 'Costs.xlsx', line: 2, text: 'a needle here' }], truncated: false }),
    },
    on: {},
  };
});
afterEach(() => { cleanup(); delete (window as any).claude; delete (globalThis as any).IntersectionObserver; });

function Host() {
  const [open, setOpen] = useState<string | null>(null);
  return (
    <EscCloseProvider>
      <FilesTab project={{ id: 'p1', path: '/proj', name: 'Proj' } as any} search="needle" types={new Set()} sortBy="name" view="list" onViewChange={vi.fn()} refreshKey={0} pvActiveId={open}
        artifactDispatch={(a: any) => { if (a.type === 'ACTIVE_ARTIFACT_SET') setOpen(a.artifactId); if (a.type === 'ACTIVE_ARTIFACT_CLEARED') setOpen(null); }} />
    </EscCloseProvider>
  );
}
const back = () => fireEvent.click(screen.getByRole('button', { name: /back/i }));
const ask = () => screen.queryByRole('dialog', { name: 'Unsaved changes' });
async function backTwice() {
  render(<Host />);
  fireEvent.click(await screen.findByRole('button', { name: /1\s+match/ }, { timeout: 3000 }));
  fireEvent.click(await screen.findByRole('button', { name: /a needle here/ }));
  await screen.findByText('the editor');
  await screen.findByRole('button', { name: /^Save$/ });
  back();
  expect(ask()).toBeNull();
  back();
  expect(ask()).toBeInTheDocument();
  expect(h.saves).toBe(1);
}

describe('leaving a phone’s Office file that cannot save yet', () => {
  it('Discard leaves at once and drops the kept copy of the changes', async () => {
    await backTwice();
    fireEvent.click(screen.getByRole('button', { name: 'Discard' }));
    await waitFor(() => expect(screen.queryByText('the editor')).toBeNull());
    expect(h.discarded).toHaveBeenCalledWith('/proj/Costs.xlsx');
  });

  it('Keep editing stays, even when the save that was under way then lands', async () => {
    await backTwice();
    fireEvent.click(screen.getByRole('button', { name: 'Keep editing' }));
    await act(async () => { h.finish!(true); });
    expect(screen.getByText('the editor')).toBeInTheDocument();
    expect(h.discarded).not.toHaveBeenCalled();
  });

  it('Save keeps waiting for the save under way, which then leaves', async () => {
    await backTwice();
    fireEvent.click(screen.getAllByRole('button', { name: 'Save' }).at(-1)!);
    expect(ask()).toBeNull();
    expect(h.saves).toBe(1);
    await act(async () => { h.finish!(true); });
    await waitFor(() => expect(screen.queryByText('the editor')).toBeNull());
  });
});
