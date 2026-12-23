// @vitest-environment jsdom
// A page's chat is open or closed per page: opening one must not open, or start, a chat on the next page.
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ArtifactProvider } from '../src/renderer/state/ArtifactContext';
import { initialArtifactState } from '../src/renderer/state/artifact-tracker';
import { PageHost } from '../src/renderer/components/pages/PageHost';

const snapshot = vi.hoisted(() => ({ current: { pages: [] as any[], loaded: true, failed: false } }));
vi.mock('../src/renderer/components/pages/use-pages', () => ({
  usePages: () => snapshot.current,
  refreshPages: vi.fn().mockResolvedValue(undefined),
  setPagePinned: vi.fn(),
}));
vi.mock('../src/renderer/components/pages/PageChatPane', () => ({
  PageChatPane: ({ page, onHide }: { page: { name: string }; onHide: () => void }) => <div data-pane={page.name}><button onClick={onHide}>hide</button></div>,
}));

const page = (id: string, name: string) => ({ id, name, description: '', icon: 'page', home: { kind: 'personal' as const }, pinned: false, updatedAt: '', htmlStamp: 1, connections: [], html: '<p>x</p>', data: null });
let assistantChats: ReturnType<typeof vi.fn>;
let create: ReturnType<typeof vi.fn>;

beforeEach(() => {
  snapshot.current.pages = [page('p:one', 'One'), page('p:two', 'Two')];
  assistantChats = vi.fn(async () => []);
  create = vi.fn(async () => ({ id: `s${create.mock.calls.length}` }));
  (window as any).claude = { capabilities: {}, session: { create }, defaults: { get: async () => ({}) },
    pages: { get: vi.fn(async (id: string) => ({ ok: true, page: snapshot.current.pages.find((p) => p.id === id) })), list: vi.fn(async () => []), assistantChats } };
});
afterEach(() => { cleanup(); delete (window as any).claude; });

const host = (openPageId: string) => (
  <ArtifactProvider value={{ state: { ...initialArtifactState, pageViewOpen: true, openPageId }, dispatch: vi.fn() }}>
    <PageHost settingsOpen={false} onToggleSettings={() => {}} onCreatePage={() => {}} />
  </ArtifactProvider>
);
const pane = () => document.querySelector('[data-pane]')?.getAttribute('data-pane') ?? null;

describe('a page’s chat', () => {
  it('opens only on the page it was opened on', async () => {
    const view = render(host('p:one'));
    fireEvent.click(await screen.findByRole('button', { name: 'Chat about One' }));
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    view.rerender(host('p:two'));
    await act(async () => {});
    expect(pane()).toBeNull();
    expect(screen.getByRole('button', { name: 'Chat about Two' })).toBeTruthy();
    expect(create).toHaveBeenCalledTimes(1);
    view.rerender(host('p:one'));
    await act(async () => {});
    expect(pane()).toBe('One');
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('starts the second page’s chat when both were opened', async () => {
    snapshot.current.pages = [page('p:three', 'Three'), page('p:four', 'Four')];
    const view = render(host('p:three'));
    fireEvent.click(await screen.findByRole('button', { name: 'Chat about Three' }));
    await waitFor(() => expect(create).toHaveBeenCalledTimes(1));
    view.rerender(host('p:four'));
    fireEvent.click(await screen.findByRole('button', { name: 'Chat about Four' }));
    await waitFor(() => expect(create).toHaveBeenCalledTimes(2));
  });
});
