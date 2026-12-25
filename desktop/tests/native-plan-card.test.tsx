// @vitest-environment jsdom
// The plan card for a YouCoded-engine chat: the same card slot as Claude Code's, answered through our own broker.
import { describe, it, expect, afterEach, beforeEach, vi } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import ToolCard from '../src/renderer/components/ToolCard';
import { ChatProvider } from '../src/renderer/state/chat-context';
import type { ToolCallState } from '../src/shared/types';

let respondToPermission: ReturnType<typeof vi.fn>;
beforeEach(() => {
  respondToPermission = vi.fn().mockResolvedValue(true);
  (window as any).claude = { session: { respondToPermission } };
});
afterEach(() => { cleanup(); delete (window as any).claude; });

const tool = {
  toolUseId: 't', toolName: 'ExitPlanMode', input: { plan: '# Plan' }, status: 'awaiting-approval',
  requestId: 'native-1', permissionMode: 'auto-edit',
} as ToolCallState;
const mount = () => render(<ChatProvider><ToolCard tool={tool} sessionId="s" /></ChatProvider>);
const sent = () => respondToPermission.mock.calls[0];

describe('plan card, YouCoded engine', () => {
  it('names the mode Yes goes back to, and approves', async () => {
    mount();
    expect(screen.getByText('Yes switches to Auto edit and carries it out.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Yes' }));
    await waitFor(() => expect(sent()).toEqual(['native-1', { decision: { behavior: 'allow' } }]));
  });

  it('sends what to change', async () => {
    mount();
    fireEvent.change(screen.getByLabelText('What to change?'), { target: { value: ' smaller ' } });
    // A Yes would lose the words.
    expect((screen.getByRole('button', { name: 'Yes' }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'No' }));
    await waitFor(() => expect(sent()).toEqual(['native-1', { decision: { behavior: 'deny', updatedInput: { feedback: 'smaller' } } }]));
  });

  it('No without words keeps discussing', async () => {
    mount();
    fireEvent.click(screen.getByRole('button', { name: 'No' }));
    await waitFor(() => expect(sent()).toEqual(['native-1', { decision: { behavior: 'deny' } }]));
  });
});
