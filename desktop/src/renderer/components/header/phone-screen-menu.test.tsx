// @vitest-environment jsdom
//
// The phone menu's "Previous sessions" list, and the words typed in the past-chat reader.
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, act, waitFor } from '@testing-library/react';
import { ScreenMenuPrevious } from './phone-screen-menu';
import { REVEAL_CHUNK } from '../../hooks/use-chunked-reveal';
import { installFiringIntersectionObserver } from '../../../../tests/helpers/firing-intersection-observer';
import { holdFirstMessage, claimFirstMessage, releaseFirstMessage, takeFirstMessage } from '../../state/past-chat-reader';

const past = (n: number) => Array.from({ length: n }, (_, i) => ({
  sessionId: `c-${i}`, name: `Chat ${i}`, projectSlug: 'p', projectPath: '/home/me/p', lastModified: 1_800_000_000_000 - i * 60_000,
}));
const drawnRows = () => screen.getAllByRole('button').filter((b) => b.textContent?.startsWith('Chat ')).length;

describe('Previous sessions in the phone menu', () => {
  let io: ReturnType<typeof installFiringIntersectionObserver> | undefined;
  afterEach(() => { io?.restore(); io = undefined; cleanup(); });

  // renderer-lists rule: 1,000+ of the user's things in, no more than one chunk drawn.
  it('draws one chunk of a very long history, and more as the list nears its end', async () => {
    io = installFiringIntersectionObserver();
    (window as any).claude = { session: { browse: vi.fn().mockResolvedValue(past(1500)) } };
    render(<ScreenMenuPrevious openIds={new Set()} onOpen={vi.fn()} />);
    await waitFor(() => expect(drawnRows()).toBe(REVEAL_CHUNK));
    act(() => io!.fireAll());
    expect(drawnRows()).toBe(REVEAL_CHUNK * 2);
  });

  it('opens the tapped chat', async () => {
    (window as any).claude = { session: { browse: vi.fn().mockResolvedValue(past(3)) } };
    const onOpen = vi.fn();
    render(<ScreenMenuPrevious openIds={new Set()} onOpen={onOpen} />);
    // The card's own open button fills it; the name is a rename button of its own (Destin, 2026-12-09).
    (await screen.findByRole('button', { name: 'Open Chat 1' })).click();
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'c-1', projectSlug: 'p' }));
  });

  it('renames, not opens, when the name itself is tapped', async () => {
    (window as any).claude = { session: { browse: vi.fn().mockResolvedValue(past(3)) } };
    const onOpen = vi.fn();
    const onRename = vi.fn();
    render(<ScreenMenuPrevious openIds={new Set()} onOpen={onOpen} onRename={onRename} />);
    (await screen.findByRole('button', { name: 'Rename Chat 1' })).click();
    expect(onRename).toHaveBeenCalledWith('c-1', 'Chat 1');
    expect(onOpen).not.toHaveBeenCalled();
  });
});

describe('words typed in the past-chat reader', () => {
  it('reach the restarted chat once', () => {
    holdFirstMessage('conv-a', { words: 'hello', paths: [], sendId: 's-a' });
    claimFirstMessage('conv-a', 'tab-a');
    expect(takeFirstMessage('tab-a')?.words).toBe('hello');
    expect(takeFirstMessage('tab-a')).toBeUndefined();
  });

  // A declined or failed restart gives them back, so a LATER restart of that chat sends nothing stale.
  it('come back when the restart does not happen, and are not sent later', () => {
    holdFirstMessage('conv-b', { words: 'stale?', paths: [], sendId: 's-b' });
    expect(releaseFirstMessage('conv-b')?.words).toBe('stale?');
    claimFirstMessage('conv-b', 'tab-b');
    expect(takeFirstMessage('tab-b')).toBeUndefined();
  });
});
