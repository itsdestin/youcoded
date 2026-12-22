// @vitest-environment jsdom
// TerminalRightSlot is one overlay bound to the active session, so it must key the drawer by
// session id, or one session's drawer state paints into another's.

import { useState } from 'react';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, fireEvent, cleanup } from '@testing-library/react';

afterEach(cleanup);

// The stub holds local state, which must not survive a session switch.
vi.mock('../src/renderer/components/SessionDrawer', () => ({
  SessionDrawer: ({ sessionId }: { sessionId: string }) => {
    const [banner, setBanner] = useState<string | null>(null);
    return (
      <div data-testid="drawer-stub" data-session={sessionId}>
        {banner && <div data-testid="banner">{banner}</div>}
        <button onClick={() => setBanner(`discard failed in ${sessionId}`)}>
          trigger banner
        </button>
      </div>
    );
  },
}));

// useActiveProject hits window.claude.artifacts over IPC — irrelevant here.
vi.mock('../src/renderer/hooks/useActiveProject', () => ({
  useActiveProject: () => null,
}));

import TerminalRightSlot from '../src/renderer/components/TerminalRightSlot';

function renderSlot(sessionId: string) {
  return render(
    <TerminalRightSlot
      sessionId={sessionId}
      cwd="/home/u/proj"
      gamePane={null}
      drawerOpen={true}
      expanded={false}
    />,
  );
}

describe('TerminalRightSlot session keying', () => {
  it('remounts the drawer on session switch so per-session state cannot cross-paint', () => {
    const { rerender } = renderSlot('session-a');

    // Stands in for any per-session drawer state.
    fireEvent.click(screen.getByText('trigger banner'));
    expect(screen.getByTestId('banner').textContent).toBe('discard failed in session-a');

    // Switch the active session — same single overlay, new sessionId prop.
    rerender(
      <TerminalRightSlot
        sessionId="session-b"
        cwd="/home/u/proj"
        gamePane={null}
        drawerOpen={true}
        expanded={false}
      />,
    );

    // Fresh mount: session A's banner must NOT be visible in session B's drawer.
    expect(screen.getByTestId('drawer-stub').dataset.session).toBe('session-b');
    expect(screen.queryByTestId('banner')).toBeNull();
  });

  it('keeps the drawer mounted (state intact) when the session does NOT change', () => {
    const { rerender } = renderSlot('session-a');
    fireEvent.click(screen.getByText('trigger banner'));

    // Re-render with the same sessionId: the drawer must survive (the key must not churn).
    rerender(
      <TerminalRightSlot
        sessionId="session-a"
        cwd="/home/u/proj"
        gamePane={null}
        drawerOpen={true}
        expanded={false}
      />,
    );
    expect(screen.getByTestId('banner').textContent).toBe('discard failed in session-a');
  });
});
