// @vitest-environment jsdom
// A text match opened from Projects search shows the words; Ctrl+F there searches the open file.
import '@testing-library/jest-dom/vitest';
import { useState } from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { FilesTab } from '../src/renderer/components/project-view/tabs/FilesTab';
import { EscCloseProvider } from '../src/renderer/hooks/use-esc-close';
import { DESKTOP_WINDOW_CAPABILITIES } from '../src/shared/capabilities';
import { installFiringIntersectionObserver } from './helpers/firing-intersection-observer';

const project = { id: 'p1', path: '/proj', name: 'Proj' } as any;

beforeEach(() => {
  installFiringIntersectionObserver();
  (window as any).matchMedia = (q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  (window as any).claude = {
    capabilities: DESKTOP_WINDOW_CAPABILITIES,
    artifacts: {
      listAllFiles: () => Promise.resolve({ ok: true, files: [] }),
      listFolder: () => Promise.resolve({ ok: true, files: [], dirs: [], hasMore: false }),
      onChanged: () => () => {},
      watchProject: () => Promise.reject(new Error('no watcher in tests')),
      get: () => Promise.resolve({ ok: true, content: 'one\na needle here\n', orphan: false, mtimeMs: 1 }),
      searchContent: () => Promise.resolve({ ok: true, hits: [{ path: 'notes.md', line: 2, text: 'a needle here' }], truncated: false }),
    },
    on: {},
  };
});
afterEach(() => { cleanup(); delete (window as any).claude; delete (globalThis as any).IntersectionObserver; });

function Host() {
  const [open, setOpen] = useState<string | null>(null);
  return (
    <EscCloseProvider>
      <FilesTab
        project={project} search="needle" types={new Set()} sortBy="name" view="list" onViewChange={vi.fn()} refreshKey={0}
        pvActiveId={open}
        artifactDispatch={(a: any) => { if (a.type === 'ACTIVE_ARTIFACT_SET') setOpen(a.artifactId); if (a.type === 'ACTIVE_ARTIFACT_CLEARED') setOpen(null); }}
      />
    </EscCloseProvider>
  );
}

const openMatch = async () => {
  render(<Host />);
  // The file's group opens first, then the match inside it.
  fireEvent.click(await screen.findByRole('button', { name: /1\s+match/ }, { timeout: 3000 }));
  fireEvent.click(await screen.findByRole('button', { name: /a needle here/ }));
};
const box = () => screen.queryByRole('textbox', { name: 'Find in document' });

describe('Projects: find in the open file', () => {
  it('opening a match searches the file for the words, without taking the keyboard', async () => {
    await openMatch();
    const input = await screen.findByRole('textbox', { name: 'Find in document' });
    expect(input).toHaveValue('needle');
    expect(input).not.toHaveFocus();
  });

  it('Ctrl+F moves the keyboard to the search already open, with its words selected', async () => {
    await openMatch();
    const input = await screen.findByRole('textbox', { name: 'Find in document' }) as HTMLInputElement;
    await act(async () => { fireEvent.keyDown(window, { key: 'f', ctrlKey: true }); });
    expect(input).toHaveFocus();
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 'needle'.length]);
  });

  it('Escape closes the search first, then the file; Ctrl+F brings an empty search back', async () => {
    await openMatch();
    await screen.findByRole('textbox', { name: 'Find in document' });
    await act(async () => { fireEvent.keyDown(window, { key: 'Escape' }); });
    expect(box()).toBeNull();
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await act(async () => { fireEvent.keyDown(window, { key: 'f', ctrlKey: true }); });
    expect(box()).toHaveValue('');
    expect(box()).toHaveFocus();
  });
});
