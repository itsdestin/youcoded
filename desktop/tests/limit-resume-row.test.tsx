// @vitest-environment jsdom
// The row under a chat stopped on a plan limit: what each state shows, what its buttons ask the computer for,
// and that typing a message cancels the wait.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup, act } from '@testing-library/react';
import { LimitResumeRow, untilLabel } from '../src/renderer/components/LimitResumeRow';
import { applySessionLive } from '../src/renderer/state/apply-session-live';
import { setLimitResume } from '../src/renderer/state/limit-resume-store';

afterEach(() => { cleanup(); setLimitResume('s', null); });

const bridge = () => {
  const limitResume = vi.fn(async () => ({ ok: true }));
  (window as any).claude = { session: { limitResume } };
  return limitResume;
};
// As a `session:live` push arrives, on the computer or a phone.
const push = (limit: any) => act(() => { applySessionLive({ sessionId: 's', kind: 'limit-resume', limit }, {} as never); });

describe('LimitResumeRow', () => {
  it('counts down in hours and minutes', () => {
    expect(untilLabel(2 * 3_600_000 + 10 * 60_000, 0)).toBe('in 2h 10m');
    expect(untilLabel(9 * 60_000, 0)).toBe('in 9m');
    expect(untilLabel(30_000, 0)).toBe('in under a minute');
    expect(untilLabel(3 * 86_400_000 + 1, 0)).toBe('in 3d');
  });

  it('offers, shows the wait with Cancel, then a Continue button for a missed reset', () => {
    const calls = bridge();
    const { container } = render(<LimitResumeRow sessionId="s" visible />);
    expect(container.textContent).toBe('');
    const resetsAt = Date.now() + 2 * 3_600_000 + 10 * 60_000 + 5000;
    push({ phase: 'offer', resetsAt });
    fireEvent.click(screen.getByRole('button', { name: 'Continue when it resets (in 2h 10m)' }));
    expect(calls).toHaveBeenLastCalledWith('s', 'arm');
    push({ phase: 'waiting', resetsAt });
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(calls).toHaveBeenLastCalledWith('s', 'cancel');
    push({ phase: 'missed', resetsAt });
    fireEvent.click(screen.getByRole('button', { name: 'Continue' }));
    expect(calls).toHaveBeenLastCalledWith('s', 'continue');
    push(null);
    expect(container.textContent).toBe('');
  });

  it('under the limit card it does not announce the limit a second time', () => {
    bridge();
    const { container } = render(<LimitResumeRow sessionId="s" visible underLimitCard />);
    push({ phase: 'offer', resetsAt: Date.now() + 3_600_000 });
    expect(container.textContent).not.toContain('Usage limit reached');
    expect(screen.getByRole('button', { name: /Continue when it resets/ })).toBeTruthy();
  });

  it('typing in the message box while it waits cancels', () => {
    const calls = bridge();
    const box = document.createElement('textarea');
    box.className = 'input-bar-textarea';
    box.dataset.chat = 's';
    document.body.appendChild(box);
    render(<LimitResumeRow sessionId="s" visible />);
    push({ phase: 'offer', resetsAt: Date.now() + 3_600_000 });
    fireEvent.input(box, { target: { value: 'h' } });
    expect(calls).not.toHaveBeenCalled(); // nothing armed, nothing to cancel
    push({ phase: 'waiting', resetsAt: Date.now() + 3_600_000 });
    fireEvent.input(box, { target: { value: 'ho' } });
    expect(calls).toHaveBeenCalledWith('s', 'cancel');
    box.remove();
  });

  it('typing in another chat\'s box (a page\'s chat beside this one) leaves the wait armed', () => {
    const calls = bridge();
    const other = document.createElement('textarea');
    other.className = 'input-bar-textarea';
    other.dataset.chat = 'page-chat';
    document.body.appendChild(other);
    render(<LimitResumeRow sessionId="s" visible />);
    push({ phase: 'waiting', resetsAt: Date.now() + 3_600_000 });
    fireEvent.input(other, { target: { value: 'h' } });
    expect(calls).not.toHaveBeenCalled();
    other.remove();
  });
});
