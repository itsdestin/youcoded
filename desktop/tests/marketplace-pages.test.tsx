// @vitest-environment jsdom
// The marketplace's Pages tab says what it really knows: the pages, no list yet, or a failed read; never an invented empty list.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, screen, fireEvent, renderHook, waitFor } from '@testing-library/react';
import MarketplacePages, { usePagesBrowse } from '../src/renderer/components/marketplace/MarketplacePages';
import { PageCatalog } from '../src/main/pages/sharing/page-catalog';

// The shared card reads the install counts and install state from the whole marketplace; neither is under test.
vi.mock('../src/renderer/components/marketplace/MarketplaceCard', () => ({ default: ({ item }: { item: { entry: { displayName: string } } }) => <div>{item.entry.displayName}</div> }));

afterEach(() => { cleanup(); delete (window as any).claude; });
const give = (browse: unknown) => { (window as any).claude = { pageShare: { browse: vi.fn().mockResolvedValue(browse) } }; };

describe('usePagesBrowse', () => {
  it('a marketplace with no list of pages is not shown as an empty one', async () => {
    give({ ok: true, pages: null, offline: false });
    const { result } = renderHook(() => usePagesBrowse(true));
    await waitFor(() => expect(result.current.browse).toEqual({ kind: 'ready', pages: null, offline: false }));
    render(<MarketplacePages browse={result.current.browse} retry={() => {}} query="" />);
    expect(screen.getByText('The marketplace has no list of pages yet.')).toBeInTheDocument();
  });

  it('a failed read offers Try again', () => {
    const retry = vi.fn();
    render(<MarketplacePages browse={{ kind: 'failed' }} retry={retry} query="" />);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(retry).toHaveBeenCalled();
  });

  it('lists the pages and narrows them by the search box', () => {
    const page = (id: string, name: string) => ({ id, name, description: 'd', owner: 'sam', version: 1, icon: 'list' as const, installs: null, connections: [], programs: false });
    const ready = { kind: 'ready' as const, offline: false, pages: [page('a', 'Money'), page('b', 'Meals')] };
    const { rerender } = render(<MarketplacePages browse={ready} retry={() => {}} query="" />);
    expect(screen.getByText('Meals')).toBeInTheDocument();
    rerender(<MarketplacePages browse={ready} retry={() => {}} query="mon" />);
    expect(screen.queryByText('Meals')).toBeNull();
    expect(screen.getByText('Money')).toBeInTheDocument();
  });
});

it('the server answering 404 for the list reads as "no list", not as no pages', async () => {
  const fetchFn = vi.fn().mockResolvedValue(new Response('', { status: 404 }));
  const r = await new PageCatalog({ fetchFn: fetchFn as never, cacheDir: '/nonexistent/x' }).read();
  expect(r).toEqual({ ok: false, missing: true });
});
