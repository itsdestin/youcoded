// @vitest-environment jsdom
// An Antigravity ask reuses the existing card: main publishes a PermissionRequest with the suggestion
// 'agy:always-allow', and each of Yes / No / Always allow reaches permission:respond in the shape
// AgyPermissions.respond reads.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, cleanup, fireEvent, screen, waitFor } from '@testing-library/react';
import { ChatProvider } from '../src/renderer/state/chat-context';
import ToolCard from '../src/renderer/components/ToolCard';
import { applyHookEvent } from '../src/renderer/state/hook-dispatcher';
import type { ToolCallState } from '../src/shared/types';

describe('Antigravity permission card', () => {
  let respond: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    respond = vi.fn().mockResolvedValue(true);
    (window as any).claude = { session: { respondToPermission: respond }, remote: { broadcastAction: vi.fn() } };
  });
  // An answered card returns focus one tick after it goes; let that tick run while the page still exists.
  afterEach(async () => { cleanup(); await new Promise((r) => setTimeout(r, 0)); delete (window as any).claude; });

  const ask = (suggestions?: string[]): ToolCallState => ({
    id: 'tool-a', toolName: 'Bash', input: { command: 'ls' }, status: 'awaiting-approval', requestId: 'agy:s1:1',
    ...(suggestions ? { permissionSuggestions: suggestions } : {}),
  } as unknown as ToolCallState);
  const renderCard = (tool: ToolCallState) => render(<ChatProvider><ToolCard tool={tool} sessionId="s1" /></ChatProvider>);

  it('shows Yes, No and Always allow when main offered the client-side suggestion', () => {
    renderCard(ask(['agy:always-allow']));
    expect(screen.getByRole('button', { name: 'Yes' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'No' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Always allow' })).toBeInTheDocument();
  });

  it('shows no Always allow when main offered none (a floor ask, an outside-folder ask)', () => {
    renderCard(ask());
    expect(screen.queryByRole('button', { name: 'Always allow' })).toBeNull();
  });

  it('Yes sends allow, No sends deny, Always allow sends allow with the agy marker', async () => {
    renderCard(ask(['agy:always-allow']));
    fireEvent.click(screen.getByRole('button', { name: 'Yes' }));
    await waitFor(() => expect(respond).toHaveBeenCalledTimes(1));
    expect(respond.mock.calls[0][0]).toBe('agy:s1:1');
    expect(respond.mock.calls[0][1]).toMatchObject({ decision: { behavior: 'allow' } });
    cleanup();

    respond.mockClear();
    renderCard(ask(['agy:always-allow']));
    fireEvent.click(screen.getByRole('button', { name: 'No' }));
    await waitFor(() => expect(respond).toHaveBeenCalledTimes(1));
    expect(respond.mock.calls[0][1]).toMatchObject({ decision: { behavior: 'deny' } });
    cleanup();

    respond.mockClear();
    renderCard(ask(['agy:always-allow']));
    fireEvent.click(screen.getByRole('button', { name: 'Always allow' }));
    expect(respond).not.toHaveBeenCalled(); // first the card asks how much to allow, as a native one does
    fireEvent.click(await screen.findByRole('menuitem', { name: /^Always, this command/ }));
    await waitFor(() => expect(respond).toHaveBeenCalledTimes(1));
    expect(respond.mock.calls[0][1]).toMatchObject({ decision: { behavior: 'allow' }, updatedPermissions: ['agy:always-allow'], grantScope: 'exact' });
  });

  it('offers the same widths as a native card: the command\'s, and "only this file" or its folder; the choice travels with the answer', async () => {
    renderCard({ ...ask(['agy:always-allow']), input: { command: 'git log --oneline' } } as ToolCallState);
    fireEvent.click(screen.getByRole('button', { name: 'Always allow' }));
    fireEvent.click(await screen.findByText('Always, any git log command'));
    fireEvent.click(screen.getByRole('button', { name: 'Always allow' })); // the confirm step's own button
    await waitFor(() => expect(respond).toHaveBeenCalledTimes(1));
    expect(respond.mock.calls[0][1]).toMatchObject({ updatedPermissions: ['agy:always-allow'], grantScope: 'wide' });
    cleanup();
    renderCard({ ...ask(['agy:always-allow']), toolName: 'Write', input: { file_path: '/work/p/src/a.ts', content: 'x' } } as ToolCallState);
    expect(screen.queryByRole('button', { name: /Allow for this chat/ })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Always allow' }));
    expect(await screen.findByText('Always, this file')).toBeInTheDocument();
  });

  it('does not offer "this website only" when main says it would not apply on that computer', async () => {
    renderCard({ ...ask(['agy:always-allow', 'agy:no-site-choice']), input: { command: 'curl https://github.com/a' } } as ToolCallState);
    fireEvent.click(screen.getByRole('button', { name: 'Always allow' }));
    await screen.findAllByText('curl https://github.com/a');
    expect(document.body).not.toHaveTextContent('github.com only');
  });

  it('does not offer "this website only" for a download that follows links: here nothing checks where they lead', async () => {
    renderCard({ ...ask(['agy:always-allow']), input: { command: 'curl -L https://github.com/a' } } as ToolCallState);
    fireEvent.click(screen.getByRole('button', { name: 'Always allow' }));
    await screen.findByText('curl -L https://github.com/a');
    expect(document.body.textContent).not.toMatch(/github\.com only|must stay on/);
    cleanup();
    renderCard({ ...ask(['agy:always-allow']), input: { command: 'curl https://github.com/a' } } as ToolCallState);
    fireEvent.click(screen.getByRole('button', { name: 'Always allow' }));
    expect(await screen.findByText(/github\.com only/)).toBeInTheDocument();
  });

  it('an Antigravity plan says how to answer it; Claude Code\'s keeps its own words', () => {
    const plan = (input: object) => ({ toolUseId: 'p', toolName: 'ExitPlanMode', status: 'complete', input: { plan: '# Plan', ...input } } as unknown as ToolCallState);
    renderCard(plan({ answerInChat: true }));
    expect(screen.getByText('Plan ready. Reply to approve it or ask for changes.')).toBeInTheDocument();
    cleanup();
    renderCard(plan({}));
    expect(screen.getByText('Plan ready — would you like to proceed?')).toBeInTheDocument();
  });

  it('the hook:event main publishes becomes an awaiting-approval card with the suggestion', () => {
    const actions: any[] = [];
    applyHookEvent({
      sessionId: 's1', type: 'PermissionRequest', timestamp: 1,
      payload: { tool_name: 'Bash', tool_input: { command: 'ls' }, _requestId: 'agy:s1:1', permission_suggestions: ['agy:always-allow'] },
    } as any, (a: any) => actions.push(a));
    const req = actions.find((a) => a.type === 'PERMISSION_REQUEST');
    expect(req).toMatchObject({ requestId: 'agy:s1:1', toolName: 'Bash', permissionSuggestions: ['agy:always-allow'] });
  });
});

describe('Antigravity question card', () => {
  // An answered card returns focus one tick after it goes; let that tick run while the page still exists.
  afterEach(async () => { cleanup(); await new Promise((r) => setTimeout(r, 0)); delete (window as any).claude; });

  it('is the native question card, and answers by position so two questions worded alike stay apart', async () => {
    const respond = vi.fn().mockResolvedValue(true);
    (window as any).claude = { session: { respondToPermission: respond }, remote: { broadcastAction: vi.fn() } };
    const question = (options: string[]) => ({ question: 'Which one?', header: '', multiSelect: false, options: options.map((label) => ({ label })) });
    const tool = { toolUseId: 'call_1', toolName: 'AskUserQuestion', status: 'awaiting-approval', requestId: 'agy:s1:1', input: { questions: [question(['red', 'blue']), question(['small', 'large'])] } } as unknown as ToolCallState;
    render(<ChatProvider><ToolCard tool={tool} sessionId="s1" /></ChatProvider>);
    fireEvent.click(screen.getByRole('radio', { name: 'blue' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    fireEvent.click(screen.getByRole('radio', { name: 'small' }));
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(respond).toHaveBeenCalledTimes(1));
    expect(respond.mock.calls[0]).toMatchObject(['agy:s1:1', { decision: { behavior: 'allow', updatedInput: { orderedAnswers: [{ answer: 'blue' }, { answer: 'small' }] } } }]);
  });

  it.each([['agy:s1:1', true], ['native-1', false], ['cc-1', false]])('%s: ticked options and typed text are sent apart only for Antigravity', async (requestId, apart) => {
    const respond = vi.fn().mockResolvedValue(true);
    (window as any).claude = { session: { respondToPermission: respond }, remote: { broadcastAction: vi.fn() } };
    const input = { questions: [{ question: 'Which?', header: '', multiSelect: true, options: [{ label: 'Red' }, { label: 'Red, Blue' }] }] };
    render(<ChatProvider><ToolCard tool={{ toolUseId: 'c', toolName: 'AskUserQuestion', status: 'awaiting-approval', requestId, input } as unknown as ToolCallState} sessionId="s1" /></ChatProvider>);
    fireEvent.click(screen.getByRole('checkbox', { name: 'Red, Blue' }));
    fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Red, but darker' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send' }));
    await waitFor(() => expect(respond).toHaveBeenCalledTimes(1));
    const sent = respond.mock.calls[0][1].decision.updatedInput;
    const joined = 'Red, Blue, Red, but darker';
    expect(sent.answers).toEqual({ 'Which?': joined });
    expect(sent.orderedAnswers).toEqual(apart ? [{ answer: joined, picked: ['Red, Blue'], typed: 'Red, but darker' }] : requestId.startsWith('native-') ? [{ answer: joined }] : undefined);
  });
});
