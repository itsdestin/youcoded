// @vitest-environment jsdom
// Small repairs to how a chat's replies and the top-bar chat list behave.
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { render, cleanup, fireEvent, act, renderHook, screen } from '@testing-library/react';
import { chatReducer } from '../src/renderer/state/chat-reducer';
import AttentionBanner from '../src/renderer/components/AttentionBanner';
import { NoInternetNotice } from '../src/renderer/components/SignInNotices';
import SessionRenameDialog from '../src/renderer/components/SessionRenameDialog';
import ResumeBrowser from '../src/renderer/components/ResumeBrowser';
import { usePillMenu } from '../src/renderer/components/header/use-pill-menu';
import { useTipsHeld } from '../src/renderer/components/guide/guide-hold';
import { EscCloseProvider } from '../src/renderer/hooks/use-esc-close';

beforeAll(() => {
  window.ResizeObserver ??= class { observe() {} unobserve() {} disconnect() {} } as unknown as typeof ResizeObserver;
  (window as any).matchMedia = (q: string) => ({ matches: false, media: q, addEventListener: () => {}, removeEventListener: () => {} });
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => { cleanup(); vi.useRealTimers(); delete (window as any).claude; });

const S = 's1';
const run = (actions: any[]) => actions.reduce((st, a) => chatReducer(st, a), chatReducer(new Map(), { type: 'SESSION_INIT', sessionId: S } as any));
const user = (uuid: string, text: string) => ({ type: 'TRANSCRIPT_USER_MESSAGE', sessionId: S, uuid, text, timestamp: 1 });
const text = { type: 'TRANSCRIPT_ASSISTANT_TEXT', sessionId: S, uuid: 't1', text: 'Half an ans', partId: 'p', timestamp: 2 };
const failed = { type: 'NATIVE_SESSION_ERROR', sessionId: S, uuid: 'e1', message: 'lost', timestamp: 3 };

describe('a reply cut off by a failure', () => {
  it('keeps its Interrupted mark after another message', () => {
    const s = run([user('u1', 'hi'), text, failed, user('u2', 'again')]).get(S)!;
    expect([...s.assistantTurns.values()][0].stopReason).toBe('interrupted');
  });
  it('marks nothing when no reply had started', () => {
    const s = run([user('u1', 'hi'), failed]).get(S)!;
    expect(s.assistantTurns.size).toBe(0);
  });
});

describe('the stalled card', () => {
  it('names the service', () => {
    const { container } = render(<AttentionBanner state="stalled" providerType="openrouter" stalledSince={Date.now()} />);
    expect(container.textContent).toContain('OpenRouter may have stopped responding');
  });
  it('counts from the last output, not from when the notice arrived', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const s = run([user('u1', 'hi'), { type: 'TRANSCRIPT_THINKING_HEARTBEAT', sessionId: S, stalled: true, silentMs: 75_000 }]).get(S)!;
    expect(s.stalledSince).toBe(925_000);
  });
});

describe('Try again on the No internet card', () => {
  it('shows it is checking for a moment, then tries once', () => {
    vi.useFakeTimers();
    const onRetry = vi.fn();
    render(<NoInternetNotice onRetry={onRetry} />);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    const busy = screen.getByRole('button', { name: 'Checking…' });
    expect((busy as HTMLButtonElement).disabled).toBe(true);
    expect(onRetry).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(1000); });
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
  });
});

describe('Welcome back', () => {
  it('holds tips while it is open', () => {
    (window as any).claude = { session: { browse: vi.fn().mockResolvedValue([]) }, tags: { list: vi.fn().mockResolvedValue([]) },
      providers: { catalog: vi.fn().mockResolvedValue([]), list: vi.fn().mockResolvedValue([]) }, on: {} };
    const held = renderHook(() => useTipsHeld());
    const view = render(<EscCloseProvider><ResumeBrowser open onClose={() => {}} onResume={() => {}}
      welcomeBack={{ ids: [], onResumeMany: vi.fn(), onDone: vi.fn() }} /></EscCloseProvider>);
    expect(held.result.current).toBe(true);
    view.unmount();
    expect(held.result.current).toBe(false);
  });
});

describe('right-clicking a chat in the top bar', () => {
  it('offers Close session, which asks through the usual close', () => {
    (window as any).claude = { detach: { openDetached: vi.fn() }, capabilities: { nativeWindows: true } };
    const onClose = vi.fn();
    const { result } = renderHook(() => usePillMenu({ sessions: [{ id: 'a', name: 'Essay' }] as any, onClose }));
    act(() => { result.current.handlePillContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 0, clientY: 0 } as any, 'a'); });
    const entry = result.current.pillMenuEntries.find((e) => e.type === 'item' && e.label === 'Close session') as any;
    entry.run();
    expect(onClose).toHaveBeenCalledWith('a', 'Essay');
  });
});

describe('the Rename box', () => {
  it('opens with the old name selected', async () => {
    (window as any).claude = { sessionNaming: { title: vi.fn().mockResolvedValue({ title: 'Old name', manual: false }), rename: vi.fn() } };
    render(<EscCloseProvider><SessionRenameDialog id="s1" name="Old name" onClose={() => {}} /></EscCloseProvider>);
    const input = await screen.findByDisplayValue('Old name') as HTMLInputElement;
    expect([input.selectionStart, input.selectionEnd]).toEqual([0, 'Old name'.length]);
  });
});
