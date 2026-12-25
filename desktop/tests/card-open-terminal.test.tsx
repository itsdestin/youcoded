// @vitest-environment jsdom
// A card that sends the person to terminal view carries the button that takes them there.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { PlanApprovalCard } from '../src/renderer/components/PlanApprovalCard';
import { ExpiredApprovalActions } from '../src/renderer/components/ExpiredApprovalActions';
import { OPEN_TERMINAL_VIEW_EVENT } from '../src/renderer/utils/open-terminal-view';

afterEach(() => { cleanup(); vi.useRealTimers(); });

describe.each([
  ['a plan card that cannot be read', () => <PlanApprovalCard sessionId="s1" plan="" onAnswered={() => {}} />],
  ['a card whose buttons stopped working', () => <ExpiredApprovalActions sessionId="s1" words={{ icon: 'terminal', title: 'Run this command?' }} toolName="Bash" input={{}} onDismiss={() => {}} />],
])('%s', (_name, card) => {
  it('opens terminal view for its chat', () => {
    vi.useFakeTimers();
    render(card());
    act(() => { vi.advanceTimersByTime(30_000); });
    const heard = vi.fn();
    const listen = (e: Event) => heard((e as CustomEvent).detail);
    window.addEventListener(OPEN_TERMINAL_VIEW_EVENT, listen);
    fireEvent.click(screen.getByRole('button', { name: 'Open terminal view' }));
    window.removeEventListener(OPEN_TERMINAL_VIEW_EVENT, listen);
    expect(heard).toHaveBeenCalledWith({ sessionId: 's1' });
  });
});
