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
  it('names the mode Approve goes back to, and approves', async () => {
    mount();
    expect(screen.getByText('Switches to Auto edit and carries it out.')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    await waitFor(() => expect(sent()).toEqual(['native-1', { decision: { behavior: 'allow' } }]));
  });

  it('sends what to change', async () => {
    mount();
    fireEvent.change(screen.getByLabelText('What to change?'), { target: { value: ' smaller ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(sent()).toEqual(['native-1', { decision: { behavior: 'deny', updatedInput: { feedback: 'smaller' } } }]));
  });

  it('keeps discussing', async () => {
    mount();
    fireEvent.click(screen.getByRole('button', { name: 'Keep discussing' }));
    await waitFor(() => expect(sent()).toEqual(['native-1', { decision: { behavior: 'deny' } }]));
  });
});
