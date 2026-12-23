// @vitest-environment jsdom
// Leaving Plan by the chip goes through Full auto, so refusing its first-time warning must still get out of Plan.
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { ChatProvider } from '../src/renderer/state/chat-context';
import { EscCloseProvider } from '../src/renderer/hooks/use-esc-close';
import { usePermissionCycling } from '../src/renderer/hooks/usePermissionCycling';
import type { NativePermissionMode } from '../src/shared/permission-types';

let setPermissionMode: ReturnType<typeof vi.fn>;
beforeEach(() => {
  setPermissionMode = vi.fn(async (_id: string, mode: string) => mode);
  (window as any).claude = { native: { setPermissionMode } };
});
afterEach(() => { cleanup(); delete (window as any).claude; });

function Chip({ from }: { from: NativePermissionMode }) {
  const held = { sessions: [], permissionModes: new Map(), nativeModes: new Map([['s', from]]), models: new Map() };
  const registry = { dispatch: vi.fn(), find: () => undefined, get: () => held } as any;
  const { cycleNativePermission, fullAutoWarning } = usePermissionCycling({
    sessionId: 's', registry, showBlockedSend: vi.fn(), cycleNativeNow: () => false, cycleClaudeNow: () => false,
  });
  return <><button onClick={() => void cycleNativePermission()}>chip</button>{fullAutoWarning}</>;
}
const tap = (from: NativePermissionMode) => {
  render(<EscCloseProvider><ChatProvider><Chip from={from} /></ChatProvider></EscCloseProvider>);
  fireEvent.click(screen.getByText('chip'));
};

describe('the mode chip around Plan', () => {
  it('reaches Plan from Auto edit without the Full auto warning', async () => {
    tap('auto-edit');
    expect(screen.queryByRole('button', { name: 'Cancel' })).toBeNull();
    await waitFor(() => expect(setPermissionMode.mock.calls).toEqual([['s', 'plan']]));
  });

  it('goes on from Plan to Ask first when Full auto is refused', async () => {
    tap('plan');
    expect(setPermissionMode).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(setPermissionMode.mock.calls).toEqual([['s', 'ask']]));
  });
});
