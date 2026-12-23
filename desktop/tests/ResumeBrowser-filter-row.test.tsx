// @vitest-environment jsdom
// Its own file: it mocks use-narrow-viewport file-wide, while ResumeBrowser.test.tsx uses the real hook.
// Resume browser filter row:
//   * At phone width the chips sit in a panel; opening it must not loop (a layout effect depending on a
//     position object it rewrites does).
//   * A dropdown opened from a chip keeps the panel open.
//   * A tap outside an open menu closes only that menu.
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, within } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';

let narrow = false;
vi.mock('../src/renderer/hooks/use-narrow-viewport', () => ({
  useNarrowViewport: () => narrow,
  NARROW_VIEWPORT_QUERY: '(max-width: 639.98px)',
}));

import ResumeBrowser from '../src/renderer/components/ResumeBrowser';

beforeAll(() => {
  if (typeof window.ResizeObserver === 'undefined') {
    window.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
  }
});
afterEach(cleanup);

const TAGS = [
  { id: 'tag_a', label: 'Research', color: 'tag-blue', archived: false, createdAt: '' },
  { id: 'tag_b', label: 'Work', color: 'tag-green', archived: false, createdAt: '' },
];
const SESSIONS = [
  { sessionId: 's1', name: 'Alpha', projectSlug: 'one', projectPath: '/tmp/one', lastModified: 3, size: 1, provider: 'claude', tags: ['tag_a'] },
  { sessionId: 's2', name: 'Beta', projectSlug: 'two', projectPath: '/tmp/two', lastModified: 2, size: 1, provider: 'claude', tags: ['tag_b'] },
  { sessionId: 's3', name: 'Gamma', projectSlug: 'one', projectPath: '/tmp/one', lastModified: 1, size: 1, provider: 'claude', tags: [] },
];

beforeEach(() => {
  (window as any).claude = {
    session: {
      browse: vi.fn().mockResolvedValue(SESSIONS),
      setFlag: vi.fn().mockResolvedValue({ ok: true }),
      setTag: vi.fn().mockResolvedValue({ ok: true }),
      setNote: vi.fn().mockResolvedValue({ ok: true }),
    },
    tags: { list: vi.fn().mockResolvedValue(TAGS), create: vi.fn(), update: vi.fn(), delete: vi.fn() },
    providers: { catalog: vi.fn().mockResolvedValue([]), list: vi.fn().mockResolvedValue([]) },
    on: {},
  };
});

const chip = (name: RegExp | string, root: HTMLElement | Document = document) =>
  [...root.querySelectorAll('button')].find((b) => (typeof name === 'string' ? b.textContent?.trim().startsWith(name) : name.test(b.textContent ?? ''))) as HTMLButtonElement;

describe('phone width', () => {
  beforeEach(() => { narrow = true; });

  it('opens the filter panel with the desktop chips inside, without an update loop', async () => {
    const onClose = vi.fn();
    render(<ResumeBrowser open onClose={onClose} onResume={() => {}} />);
    await screen.findByText('Alpha');
    expect(chip('Projects')).toBeUndefined(); // no chips row under the search box
    fireEvent.click(screen.getByRole('button', { name: /^Filters/ }));
    const panel = await screen.findByRole('dialog', { name: 'Filters' });
    expect(chip('Projects', panel)).toBeDefined();
    expect(chip('Tags', panel)).toBeDefined();
    expect(chip('Most recent', panel)).toBeDefined();
    // The panel stays open while a chip's menu opens from inside it, and a pick
    // (which shrinks the list and moves the panel) keeps both.
    fireEvent.click(chip('Projects', panel));
    const options = await screen.findAllByRole('option');
    expect(options.length).toBe(2);
    fireEvent.click(options[1]);
    await screen.findByText('Beta');
    expect(screen.queryByText('Alpha')).toBeNull();
    expect(screen.getByRole('dialog', { name: 'Filters' })).toBeInTheDocument();
    expect(screen.getAllByRole('option').length).toBe(2);
    expect(onClose).not.toHaveBeenCalled();
  });
});

describe('desktop width', () => {
  beforeEach(() => { narrow = false; });

  it('a tap outside an open menu closes only the menu, and the tap is spent there', async () => {
    const onClose = vi.fn();
    render(<ResumeBrowser open onClose={onClose} onResume={() => {}} />);
    await screen.findByText('Alpha');
    fireEvent.click(chip('Tags'));
    expect((await screen.findAllByRole('option')).length).toBe(3); // Pinned, then the two tags
    // Something behind the menu that a click would otherwise reach.
    const behind = vi.fn();
    document.body.addEventListener('click', behind);
    fireEvent.mouseDown(document.body);
    fireEvent.click(document.body);
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    expect(behind).not.toHaveBeenCalled(); // swallowed: the scrim never sees it
    expect(onClose).not.toHaveBeenCalled();
    // The next click is an ordinary click again.
    fireEvent.click(document.body);
    expect(behind).toHaveBeenCalledTimes(1);
    document.body.removeEventListener('click', behind);
  });

  it('a press outside that makes no click (right-click) does not eat the next real click', async () => {
    render(<ResumeBrowser open onClose={() => {}} onResume={() => {}} />);
    await screen.findByText('Alpha');
    fireEvent.click(chip('Tags'));
    await screen.findAllByRole('option');
    const behind = vi.fn();
    document.body.addEventListener('click', behind);
    fireEvent.mouseDown(document.body, { button: 2 });
    fireEvent.contextMenu(document.body);
    fireEvent.mouseUp(document.body, { button: 2 });
    await new Promise((r) => setTimeout(r, 20));
    expect(screen.queryAllByRole('option')).toHaveLength(0);
    fireEvent.click(document.body);
    expect(behind).toHaveBeenCalledTimes(1);
    document.body.removeEventListener('click', behind);
  });

  it('a slow press does not let its release click through, and a press with no release does not eat the next click', async () => {
    render(<ResumeBrowser open onClose={() => {}} onResume={() => {}} />);
    await screen.findByText('Alpha');
    const behind = vi.fn();
    document.body.addEventListener('click', behind);
    // WHY: slow press (held past the old 1s timer) must still be swallowed.
    try {
      fireEvent.click(chip('Tags'));
      expect((await screen.findAllByRole('option')).length).toBe(3); // Pinned, then the two tags
      fireEvent.mouseDown(document.body);
      // settle: hold past the old 1s timer before releasing, then assert the click is still swallowed
      await new Promise((r) => setTimeout(r, 1100));
      fireEvent.mouseUp(document.body);
      fireEvent.click(document.body);
      expect(behind).not.toHaveBeenCalled();
      // WHY: scroll-bar press: mousedown but the mouseup never arrives. The
      // next press proves it is over, so that press's click goes through.
      fireEvent.click(chip('Tags'));
      expect((await screen.findAllByRole('option')).length).toBe(3); // Pinned, then the two tags
      fireEvent.mouseDown(document.body);
      fireEvent.mouseDown(document.body);
      fireEvent.mouseUp(document.body);
      fireEvent.click(document.body);
      expect(behind).toHaveBeenCalledTimes(1);
    } finally {
      document.body.removeEventListener('click', behind);
    }
  });

  it('one pick names the chip; two show a count', async () => {
    render(<ResumeBrowser open onClose={() => {}} onResume={() => {}} />);
    await screen.findByText('Alpha');
    fireEvent.click(chip('Tags'));
    const options = await screen.findAllByRole('option');
    fireEvent.click(options[0]);
    expect(within(chip(/^Research/)).getByText('Research')).toBeInTheDocument();
    fireEvent.click(options[1]);
    expect(chip('Tags').textContent?.replace(/\s+/g, ' ').trim()).toBe('Tags 2');
  });
});

// Searching for a finished chat by name used to say it did not exist.
describe('a search that only finishes chats hidden by Complete', () => {
  beforeEach(() => { narrow = false; });

  it('says how many are hidden and shows them on request', async () => {
    (window as any).claude.session.browse.mockResolvedValue([SESSIONS[0], { ...SESSIONS[1], flags: { complete: true } }]);
    render(<ResumeBrowser open onClose={() => {}} onResume={() => {}} />);
    await screen.findByText('Alpha');
    fireEvent.change(screen.getByPlaceholderText(/search/i), { target: { value: 'Beta' } });
    expect(await screen.findByText('1 completed session is hidden.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show complete' }));
    expect(await screen.findByText('Beta')).toBeInTheDocument();
  });
});
