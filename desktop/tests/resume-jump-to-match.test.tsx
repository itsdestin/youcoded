// @vitest-environment jsdom
// A previewed conversation opened from a search reads older pages until it holds the matched message.
import { describe, it, expect, vi, beforeAll, afterEach } from 'vitest';
import { render, renderHook, screen, cleanup, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom/vitest';
import { useJumpToMatch } from '../src/renderer/components/resume-browser/use-jump-to-match';
import SessionPreviewPane from '../src/renderer/components/SessionPreviewPane';
import { previewPage } from './helpers/preview-page';

beforeAll(() => {
  window.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
});
afterEach(cleanup);

const ID = '11111111-1111-4111-8111-111111111111';
const pane = (props: Partial<Parameters<typeof SessionPreviewPane>[0]> = {}) =>
  render(<SessionPreviewPane provider="claude" id={ID} title="t" matchAnchor="printer jammed" matchWords="printer" {...props} />);

function mockRead() {
  const read = vi.fn(async (req: { before?: number }) => {
    if (req.before === undefined) return previewPage(ID, ['newest message'], true);
    // The older page must land in the same preview session as the first.
    const older = previewPage(ID, ['why the printer jammed']);
    return { ...older, events: older.events.map((e) => ({ ...e, uuid: 'older-1' })) };
  });
  (window as any).claude = { chatsearch: { read }, on: {} };
  return read;
}

describe('opening a preview at a search match', () => {
  it('reads the older page that holds the match', async () => {
    const read = mockRead();
    pane();
    await screen.findByText('why the printer jammed');
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('reads nothing extra when the pane is hidden or nothing was searched', async () => {
    const read = mockRead();
    pane({ active: false });
    await screen.findByText('newest message');
    cleanup();
    pane({ matchAnchor: undefined, matchWords: undefined });
    await screen.findByText('newest message');
    await waitFor(() => expect(read).toHaveBeenCalledTimes(2));
  });
});

describe('a second search in the same preview', () => {
  it('gets its own allowance of older pages after the first one used all of them up', () => {
    const loadOlder = vi.fn();
    const scrollRef = { current: null };
    const session = () => ({ timeline: [], assistantTurns: new Map() }) as any;
    const view = renderHook(
      ({ anchor, s }) => useJumpToMatch({ anchor, active: true, session: s, scrollRef, hasMore: true, loadingOlder: false, loadOlder }),
      { initialProps: { anchor: 'first', s: session() } },
    );
    // Each older page arriving is a new session object.
    for (let i = 0; i < 12; i++) view.rerender({ anchor: 'first', s: session() });
    const used = loadOlder.mock.calls.length;
    view.rerender({ anchor: 'second', s: session() });
    expect(loadOlder.mock.calls.length).toBe(used + 1);
  });
});
