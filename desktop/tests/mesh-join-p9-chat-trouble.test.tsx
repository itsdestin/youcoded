// @vitest-environment jsdom
// A chat whose newest lines are still here, that stopped syncing, or that has an unreadable copy says so.
import { render, screen, cleanup, act } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatTroubleMark, ChatTroubleChip } from '../src/renderer/components/mesh/ChatTrouble';
import type { MeshChatFact } from '../src/shared/mesh-devices-types';

const fact = (o: Record<string, unknown> = {}) => ({ chatId: 'claude-code:s1', sessionId: 's1', ...o }) as unknown as MeshChatFact;
afterEach(() => { cleanup(); delete (window as any).claude; });

describe('a chat in the Resume list', () => {
  it('says nothing when there is nothing wrong', () => {
    const { container } = render(<ChatTroubleMark fact={fact()} />);
    expect(container.textContent).toBe('');
  });
  it.each([
    [{ notSentYet: true }, /waiting/i],
    [{ syncStopped: true }, /stopped syncing/i],
    [{ unreadable: ['old'] }, /read/i],
  ])('%j is said', (o, words) => {
    render(<ChatTroubleMark fact={fact(o)} />);
    expect(screen.getByText(words)).toBeTruthy();
  });
  it('marks a chat whose newer lines are on a device that is off as waiting too, and not while that device is on', () => {
    const behind = { isThisDevice: false, contents: 'here', bytesHere: 100, bytesTotal: 160 };
    render(<ChatTroubleMark fact={fact({ ...behind, deviceOnline: false })} />);
    expect(screen.getByText(/waiting/i)).toBeTruthy();
    cleanup();
    const on = render(<ChatTroubleMark fact={fact({ ...behind, deviceOnline: true })} />);
    expect(on.container.textContent).toBe('');
  });
});

describe('in the open chat', () => {
  const ask = async (f: MeshChatFact) => {
    (window as any).claude = { mesh: { chats: vi.fn(async () => [f]), onNoticesChanged: () => () => {} } };
    render(<ChatTroubleChip chatId="claude-code:s1" />);
    await act(async () => { await Promise.resolve(); });
  };
  it('says a chat stopped syncing', async () => {
    await ask(fact({ syncStopped: true }));
    expect(screen.getByText(/stopped syncing/i)).toBeTruthy();
  });
  it('leaves the waiting label to the list', async () => {
    await ask(fact({ notSentYet: true }));
    expect(screen.queryByText(/waiting/i)).toBeNull();
  });
});
