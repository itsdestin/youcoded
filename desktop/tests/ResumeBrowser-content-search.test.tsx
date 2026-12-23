// @vitest-environment jsdom
// The Resume search box finding words inside chats, plus the Pinned filter and the close button.
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, waitFor, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import ResumeBrowser from '../src/renderer/components/ResumeBrowser';
import { applyFilters, splitSearchResults, PINNED_FILTER, type FilterState } from '../src/renderer/components/resume-browser-filters';
import { DESKTOP_WINDOW_CAPABILITIES } from '../src/shared/capabilities';

beforeAll(() => {
  window.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
});
afterEach(cleanup);

const row = (sessionId: string, name: string, over: Record<string, unknown> = {}) =>
  ({ sessionId, name, projectSlug: 'proj', projectPath: '/tmp/proj', lastModified: Date.now(), size: 200, provider: 'claude', ...over });
const hit = (id: string, tier: 0 | 1 | 2 = 0) =>
  ({ id, provider: 'claude', tier, snippet: `…the printer jammed in ${id}`, anchor: 'printer jammed' });
const ROWS = [
  row('byname', 'Printer setup', { lastModified: 1_000 }),
  row('inside', 'Weekend plans'),
  row('done', 'Old fix', { flags: { complete: true } }),
  row('pinned', 'Tax notes', { flags: { priority: true } }),
];

function mock(search: (q: string) => Promise<unknown>) {
  const fn = vi.fn(search);
  (window as any).claude = {
    capabilities: DESKTOP_WINDOW_CAPABILITIES,
    session: { browse: vi.fn().mockResolvedValue(ROWS), setFlag: vi.fn(), setTag: vi.fn(), setNote: vi.fn() },
    tags: { list: vi.fn().mockResolvedValue([]) },
    providers: { list: vi.fn().mockResolvedValue([]), catalog: vi.fn().mockResolvedValue([]) },
    chatsearch: { search: fn, read: vi.fn().mockResolvedValue({ ok: true, events: [], cursor: null, hasMore: false }) },
    on: {},
  };
  return fn;
}
const open = async (onClose = vi.fn()) => {
  render(<ResumeBrowser open onClose={onClose} onResume={vi.fn()} />);
  await screen.findByText('Weekend plans');
  return onClose;
};
const type = (text: string) => fireEvent.change(screen.getByRole('textbox', { name: 'Search sessions' }), { target: { value: text } });
const names = () => Array.from(document.querySelectorAll('[data-resume-list] button[aria-label^="Organize "]'))
  .map((b) => b.getAttribute('aria-label')!.slice('Organize '.length));

describe('searching inside chats', () => {
  it('shows name matches at once, then content matches underneath with the words highlighted', async () => {
    // 'ghost' is a conversation the list does not have (hidden or a helper chat): no row for it.
    const search = mock(async () => ({ ok: true, hits: [hit('inside'), hit('ghost'), hit('done')], building: false }));
    await open();
    type('printer');
    expect(names()).toEqual(['Printer setup']);
    await screen.findByText('Found in messages');
    expect(names()).toEqual(['Printer setup', 'Weekend plans']);
    const snippet = document.querySelector('[data-search-snippet]')!;
    expect(snippet.textContent).toBe('…the printer jammed in inside');
    expect(snippet.querySelector('mark')!.textContent).toBe('printer');
    // One ask for the settled word, not one per keystroke.
    expect(search).toHaveBeenCalledTimes(1);
    // A completed chat stays hidden until Show complete.
    fireEvent.click(screen.getByRole('switch', { name: 'Show complete' }));
    await screen.findByText('Old fix');
  });

  it('says it is searching before it says there is nothing, then says there is nothing', async () => {
    mock(async () => ({ ok: true, hits: [], building: false }));
    await open();
    type('zebra');
    expect(screen.getByText('Searching inside chats…')).toBeInTheDocument();
    expect(screen.queryByText('No matching sessions')).toBeNull();
    await screen.findByText('No matching sessions');
  });

  it('says older chats are still being searched, and asks again until they are read', async () => {
    let calls = 0;
    mock(async () => (++calls === 1 ? { ok: true, hits: [], building: true } : { ok: true, hits: [hit('inside')], building: false }));
    await open();
    type('jammed');
    await screen.findByText('Still searching older chats…');
    // Not finished, so no verdict yet.
    expect(screen.queryByText('No matching sessions')).toBeNull();
    await screen.findByText('Found in messages', undefined, { timeout: 4000 });
    expect(screen.queryByText('Still searching older chats…')).toBeNull();
  }, 8000);

  it('shows a failure with Try again, keeping the name matches', async () => {
    let calls = 0;
    mock(async () => (++calls === 1 ? { ok: false, error: 'disk is full' } : { ok: true, hits: [hit('inside')], building: false }));
    await open();
    type('printer');
    await screen.findByText('Couldn’t search inside chats: disk is full');
    expect(names()).toEqual(['Printer setup']);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await screen.findByText('Found in messages');
  });

  it('stays quiet when the computer is too old to search inside chats', async () => {
    mock(async () => { throw Object.assign(new Error('remote-unsupported'), { code: 'REMOTE_UNSUPPORTED' }); });
    await open();
    type('zebra');
    await screen.findByText('No matching sessions');
    expect(screen.queryByRole('button', { name: 'Try again' })).toBeNull();
  });
});

describe('list tidying', () => {
  it('has a close button', async () => {
    mock(async () => ({ ok: true, hits: [], building: false }));
    const onClose = await open();
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(onClose).toHaveBeenCalled();
  });

  it('narrows to pinned chats from the Tags menu', async () => {
    mock(async () => ({ ok: true, hits: [], building: false }));
    await open();
    fireEvent.click(screen.getByRole('button', { name: /Tags/ }));
    const pinned = screen.getByRole('option', { name: /Pinned/ });
    expect(within(pinned).getByText('1')).toBeInTheDocument();
    fireEvent.click(pinned);
    await waitFor(() => expect(names()).toEqual(['Tax notes']));
  });
});

describe('filters and order', () => {
  const base: FilterState = {
    search: 'printer', showComplete: false, stickyComplete: new Set(), selectedProjects: new Set(),
    selectedTagIds: new Set(), tagLabelById: {},
  };

  it('a content hit passes the search but not the other filters', () => {
    const hits = new Map([['inside', hit('inside')], ['done', hit('done')]]);
    expect(applyFilters(ROWS, { ...base, contentHits: hits }).map((r) => r.sessionId)).toEqual(['byname', 'inside']);
    expect(applyFilters(ROWS, { ...base, contentHits: hits, selectedProjects: new Set(['/elsewhere']) })).toEqual([]);
    expect(applyFilters(ROWS, { ...base, contentHits: hits, selectedTagIds: new Set([PINNED_FILTER]) })).toEqual([]);
  });

  it('puts detail matches first and ranks content matches by how close the match is', () => {
    const rows = [row('spread', 'a', { lastModified: 9_000 }), row('phrase', 'b', { lastModified: 2_000 }), row('byname', 'printer', { lastModified: 1 })];
    const hits = new Map([['spread', { tier: 2 }], ['phrase', { tier: 0 }]]);
    const { details, inside } = splitSearchResults(rows, 'desc', 'printer', {}, hits);
    expect(details.map((r) => r.sessionId)).toEqual(['byname']);
    expect(inside.map((r) => r.sessionId)).toEqual(['phrase', 'spread']);
  });
});

describe('words split between a chat\'s title and its messages', () => {
  const partial = (id: string, found: string[]) => ({ ...hit(id, 2), found });

  it('finds the chat, showing the line from the messages', async () => {
    mock(async () => ({ ok: true, hits: [], partials: [partial('inside', ['printer']), partial('pinned', ['printer'])], building: false }));
    await open();
    type('weekend printer');
    await screen.findByText('Found in messages');
    // 'Tax notes' holds neither word in its title, so one message word is not enough.
    expect(names()).toEqual(['Weekend plans']);
    expect(document.querySelector('[data-search-snippet]')!.textContent).toBe('…the printer jammed in inside');
  });

  it('finds a title holding every word in another order, with no messages needed', async () => {
    mock(async () => ({ ok: true, hits: [], building: false }));
    await open();
    type('plans weekend');
    expect(names()).toEqual(['Weekend plans']);
  });
});

describe('searching for a chat that is already open', () => {
  // missingProject: a row that could not be resumed must still switch.
  const OPEN = row('live', 'Roof repair quotes', { open: true, openSessionId: 'desk-7', missingProject: true });
  async function openWith(onSwitch = vi.fn(), onResume = vi.fn(), onClose = vi.fn()) {
    mock(async () => ({ ok: true, hits: [], building: false }));
    (window as any).claude.session.browse = vi.fn(async (opts?: { includeOpen?: boolean }) => (opts?.includeOpen ? [...ROWS, OPEN] : ROWS));
    render(<ResumeBrowser open onClose={onClose} onResume={onResume} onSwitch={onSwitch} />);
    await screen.findByText('Weekend plans');
    return { onSwitch, onResume, onClose };
  }

  it('is left out of the list until searched for', async () => {
    await openWith();
    expect(screen.queryByText('Roof repair quotes')).toBeNull();
  });

  it('shows it marked Already open, and pressing it switches to it', async () => {
    const { onSwitch, onResume, onClose } = await openWith();
    type('roof');
    expect(names()).toEqual(['Roof repair quotes']);
    expect(screen.getByText('Already open')).toBeInTheDocument();
    fireEvent.click(screen.getAllByRole('button', { name: 'Roof repair quotes' })[1]);
    expect(onSwitch).toHaveBeenCalledWith('desk-7');
    expect(onClose).toHaveBeenCalled();
    expect(onResume).not.toHaveBeenCalled();
  });
});
