// "Always allow" on a Claude Code card: what is offered, what is sent, and what reaches Claude Code.
// The suggestion sets are as Claude Code 2.1.357 sends them with a PermissionRequest.
// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ChatProvider } from '../src/renderer/state/chat-context';
import ToolCard from '../src/renderer/components/ToolCard';
import type { ToolCallState } from '../src/shared/types';

const rule = { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'npm test' }], behavior: 'allow', destination: 'localSettings' };
const dir = { type: 'addDirectories', directories: ['/work'], destination: 'session' };
const mode = { type: 'setMode', mode: 'acceptEdits', destination: 'session' };

const respondToPermission = vi.fn(async () => true);
(window as any).claude = { session: { respondToPermission } };
afterEach(() => { cleanup(); respondToPermission.mockClear(); });

const card = (suggestions: unknown[]) => render(
  <ChatProvider>
    <ToolCard sessionId="s1" tool={{ toolUseId: 't', toolName: 'Bash', input: { command: 'npm test' }, status: 'awaiting-approval', requestId: 'hook-1', permissionSuggestions: suggestions } as unknown as ToolCallState} />
  </ChatProvider>,
);
const always = () => screen.queryByRole('button', { name: 'Always allow' });

describe('the card', () => {
  it('sends every rule Claude Code offered, never its mode switch', async () => {
    card([rule, dir, mode]);
    fireEvent.click(always()!);
    await waitFor(() => expect(respondToPermission).toHaveBeenCalledTimes(1));
    expect((respondToPermission.mock.calls[0] as any)[1]).toEqual({ decision: { behavior: 'allow' }, updatedPermissions: [rule, dir] });
  });

  // Claude Code would stop asking only by changing the chat's mode, which the button does not say.
  it.each([[[dir, mode]], [[mode]]])('offers no Always allow when only a mode switch would work', (suggestions) => {
    card(suggestions);
    expect(always()).toBeNull();
    expect(screen.getByRole('button', { name: 'Yes' })).toBeTruthy();
  });
});

