// @vitest-environment jsdom
// The phone's connection band above the message box (components/ConnectionStrip.tsx): what each state says, Refresh, and the
// short "Up to date." after catching up.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, act } from '@testing-library/react';

vi.mock('../src/renderer/state/chat-context', () => ({ useSessionIsEmpty: () => false }));
// Loaded by the strip's button; the real one is large enough to still be loading when this file has finished.
vi.mock('../src/renderer/remote-shim', () => ({ checkConnectionAfterWake: vi.fn() }));
import { ConnectionStrip } from '../src/renderer/components/ConnectionStrip';

describe('the phone\'s connection band', () => {
  afterEach(() => { vi.useRealTimers(); });

  it('says nothing for a conversation that is up to date, as on the computer', () => {
    const { container } = render(<ConnectionStrip sessionId="s1" />);
    expect(container.textContent).toBe('');
    render(<ConnectionStrip sessionId="s1" conversationStatus="complete" />);
    expect(container.textContent).toBe('');
  });

  it('where there is no message box, it says nothing about a draft, and still names an unreachable computer', () => {
    vi.useFakeTimers();
    const { container } = render(<ConnectionStrip sessionId="" noDraft conversationStatus="reconnecting" />);
    expect(screen.getByText('Reconnecting to your computer…')).toBeTruthy();
    expect(container.textContent).not.toMatch(/draft/i);
    act(() => { vi.advanceTimersByTime(21_000); });
    expect(screen.getByText(/Can't reach your computer/)).toBeTruthy();
  });

  it('says what is happening in each state, and Refresh asks for a fresh copy', () => {
    const onRefresh = vi.fn();
    const { rerender } = render(<ConnectionStrip sessionId="s1" conversationStatus="reconnecting" onRefresh={onRefresh} />);
    expect(screen.getByText('Reconnecting to your computer…')).toBeTruthy();
    rerender(<ConnectionStrip sessionId="s1" conversationStatus="restoring" onRefresh={onRefresh} />);
    expect(screen.getByText('Catching up with your computer…')).toBeTruthy();
    rerender(<ConnectionStrip sessionId="s1" conversationStatus="incomplete" onRefresh={onRefresh} />);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(onRefresh).toHaveBeenCalledTimes(1);
    rerender(<ConnectionStrip sessionId="s1" conversationStatus="complete" waitingForComputer onRefresh={onRefresh} />);
    expect(screen.getByText('Up to date.')).toBeTruthy();
  });

  it('while reconnecting with the phone\'s Tailscale off, says that instead, and drops it once it is on', async () => {
    let on = false;
    (window as any).claude = { android: { tailscaleStatus: async () => ({ on }), openTailscale: vi.fn() } };
    try {
      render(<ConnectionStrip sessionId="s1" conversationStatus="reconnecting" />);
      expect(await screen.findByText('Tailscale is off on this phone.')).toBeTruthy();
      fireEvent.click(screen.getByRole('button', { name: 'Open Tailscale' }));
      expect((window as any).claude.android.openTailscale).toHaveBeenCalledTimes(1);
      on = true;
      expect(await screen.findByText('Reconnecting to your computer…', undefined, { timeout: 3000 })).toBeTruthy();
    } finally { delete (window as any).claude; }
  });

  it('on the phone\'s own assistant it says "Reconnecting…" without naming a computer, and never "can\'t reach your computer"', () => {
    vi.useFakeTimers();
    render(<ConnectionStrip sessionId="s1" conversationStatus="reconnecting" ownBackend />);
    expect(screen.getByText('Reconnecting…')).toBeTruthy();
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(screen.getByText('Reconnecting…')).toBeTruthy();
    expect(screen.queryByText(/computer/)).toBeNull();
  });

  it('shows "Up to date." for a moment after catching up, then the slow-computer line if that still applies, else nothing', () => {
    vi.useFakeTimers();
    const { rerender, container } = render(<ConnectionStrip sessionId="s1" conversationStatus="restoring" />);
    rerender(<ConnectionStrip sessionId="s1" conversationStatus="complete" waitingForComputer />);
    expect(screen.getByText('Up to date.')).toBeTruthy();
    act(() => { vi.advanceTimersByTime(2600); });
    expect(screen.getByText('Waiting for your computer…')).toBeTruthy();
    rerender(<ConnectionStrip sessionId="s1" conversationStatus="complete" />);
    expect(container.textContent).toBe('');
  });

  // Card #182 (deck C-6): the person's own words, after about 20 s of silence.
  it('after about 20 s of no answer says the computer may be asleep or off, and a computer that answers clears it', () => {
    vi.useFakeTimers();
    const { rerender, container } = render(<ConnectionStrip sessionId="s1" conversationStatus="complete" waitingForComputer />);
    act(() => { vi.advanceTimersByTime(14_000); });
    expect(screen.getByText('Waiting for your computer…')).toBeTruthy();
    act(() => { vi.advanceTimersByTime(1_500); });
    expect(container.textContent).toBe("Can't reach your computer. It may be asleep or off. YouCoded will keep trying.");
    rerender(<ConnectionStrip sessionId="s1" conversationStatus="complete" />);
    expect(container.textContent).toBe('');
  });

  it('a dropped connection waits the full 20 s before guessing', () => {
    vi.useFakeTimers();
    const { container } = render(<ConnectionStrip sessionId="s1" conversationStatus="reconnecting" />);
    act(() => { vi.advanceTimersByTime(19_000); });
    expect(screen.getByText('Reconnecting to your computer…')).toBeTruthy();
    act(() => { vi.advanceTimersByTime(1_500); });
    expect(container.textContent).toContain("Can't reach your computer.");
  });
});
