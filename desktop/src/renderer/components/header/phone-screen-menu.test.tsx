// @vitest-environment jsdom
//
// The phone menu's "Previous sessions" list, and the words typed in the past-chat reader.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, act, waitFor, fireEvent } from '@testing-library/react';
import { ScreenMenuPrevious, PhoneTabBar } from './phone-screen-menu';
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
    (await screen.findByText('Chat 1')).closest('button')!.click();
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'c-1', projectSlug: 'p' }));
  });

  // Card #134: a failed read used to say "No past chats yet.".
  it('says it could not load, not that there are none, and tries again', async () => {
    const browse = vi.fn().mockRejectedValueOnce(new Error('timed out')).mockResolvedValue(past(2));
    (window as any).claude = { session: { browse } };
    render(<ScreenMenuPrevious openIds={new Set()} onOpen={vi.fn()} />);
    expect(await screen.findByText('Couldn’t load your conversations.')).toBeInTheDocument();
    expect(screen.queryByText('No past chats yet.')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('Chat 1')).toBeInTheDocument();
  });

  // A tap on a chat whose messages are not here yet could only end in a raw file error.
  it('says why a chat cannot be continued here, and does not open one that has not synced', async () => {
    const [a, b, c] = past(3);
    (window as any).claude = { session: { browse: vi.fn().mockResolvedValue([a, { ...b, notSyncedYet: true }, { ...c, missingProject: true }]) } };
    const onOpen = vi.fn();
    render(<ScreenMenuPrevious openIds={new Set()} onOpen={onOpen} />);
    const waiting = (await screen.findByText('Chat 1')).closest('button')!;
    expect(waiting).toBeDisabled();
    expect(waiting).toHaveTextContent('Not synced to this device yet');
    const elsewhere = screen.getByText('Chat 2').closest('button')!;
    expect(elsewhere).toHaveTextContent('Project folder not on this device');
    elsewhere.click();
    expect(onOpen).toHaveBeenCalledWith(expect.objectContaining({ sessionId: 'c-2', missingProject: true }));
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

describe('the phone tab bar rising', () => {
  afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); cleanup(); });

  // WHY: WebKit under heavy blur can starve requestAnimationFrame (Minimalist layout), so the handle flipped but the bar
  // never rose. The bar must still reach its end state, and tell the page how much it covers.
  it('still rises when animation frames never run', () => {
    vi.useFakeTimers();
    vi.stubGlobal('requestAnimationFrame', () => 1);
    vi.stubGlobal('cancelAnimationFrame', () => {});
    const h = vi.spyOn(HTMLElement.prototype, 'offsetHeight', 'get').mockReturnValue(70);
    const tile = (key: string) => ({ key, label: key, icon: null, onOpen: () => {} });
    const { container } = render(<div className="session-menu"><PhoneTabBar tabs={[tile('a')]} more={[tile('g')]} /></div>);
    fireEvent.click(screen.getByRole('button', { name: 'Show games and pinned pages' }));
    act(() => { vi.advanceTimersByTime(600); });
    const lift = container.querySelector('.phone-tab-bar > .pt-2') as HTMLElement;
    expect(lift.style.transform).toBe('translateY(-70px)');
    expect((container.querySelector('.session-menu') as HTMLElement).style.getPropertyValue('--tab-raise')).toBe('70px');
    h.mockRestore();
  });
});

describe('past chats all marked Complete', () => {
  afterEach(cleanup);

  it('says they are hidden rather than that there are none', async () => {
    (window as any).claude = { session: { browse: vi.fn().mockResolvedValue(past(2).map((r) => ({ ...r, flags: { complete: true } }))) } };
    render(<ScreenMenuPrevious openIds={new Set()} onOpen={vi.fn()} />);
    expect(await screen.findByText('2 completed chats are hidden.')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Show complete' }));
    expect(await screen.findByText('Chat 1')).toBeInTheDocument();
  });
});
