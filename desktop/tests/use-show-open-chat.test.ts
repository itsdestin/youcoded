// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from 'vitest';
import { renderHook } from '@testing-library/react';
import { useShowOpenChat } from '../src/renderer/hooks/use-show-open-chat';

const directory = { windows: [{ window: { id: 7 }, sessions: [{ id: 'theirs' }] }] };
const run = (id: string) => {
  const focusAndSwitch = vi.fn();
  const select = vi.fn();
  (window as any).claude = { detach: { focusAndSwitch } };
  const { result } = renderHook(() => useShowOpenChat({ has: (x) => x === 'mine' }, directory, select));
  return { elsewhere: result.current(id), focusAndSwitch, select };
};
afterEach(() => { delete (window as any).claude; });

describe('showing an open chat', () => {
  it('switches to one of this window’s chats', () => {
    const r = run('mine');
    expect(r.elsewhere).toBe(false);
    expect(r.select).toHaveBeenCalledWith('mine');
    expect(r.focusAndSwitch).not.toHaveBeenCalled();
  });
  it('brings another window forward for its chat, without switching here', () => {
    const r = run('theirs');
    expect(r.elsewhere).toBe(true);
    expect(r.focusAndSwitch).toHaveBeenCalledWith({ windowId: 7, sessionId: 'theirs' });
    expect(r.select).not.toHaveBeenCalled();
  });
  it('does nothing for a chat no window holds any more', () => {
    const r = run('closed');
    expect(r.elsewhere).toBe(true);
    expect(r.select).not.toHaveBeenCalled();
    expect(r.focusAndSwitch).not.toHaveBeenCalled();
  });
});
