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

describe('the card', () => {
  it.each([[[rule, dir, mode], 'Always allow'], [[rule], 'Always allow'], [[dir, mode], 'Allow all edits'], [[mode], 'Allow all edits']])('offers what Claude Code offered and sends all of it back', async (suggestions, name) => {
    card(suggestions);
    fireEvent.click(screen.getByRole('button', { name }));
    await waitFor(() => expect(respondToPermission).toHaveBeenCalledTimes(1));
    expect((respondToPermission.mock.calls[0] as any)[1]).toEqual({ decision: { behavior: 'allow' }, updatedPermissions: suggestions });
  });

  it('says what a change of mode lets through before it is pressed', () => {
    card([dir, mode]);
    expect(screen.getByText('Allow all edits covers changing, moving and deleting files, and using files in /work until this chat ends.')).toBeTruthy();
  });

  it('offers nothing when Claude Code offered nothing', () => {
    card([]);
    expect(screen.getAllByRole('button').map((b) => b.textContent)).toEqual(expect.arrayContaining(['No', 'Yes']));
    expect(screen.queryByRole('button', { name: /allow/i })).toBeNull();
  });
});
