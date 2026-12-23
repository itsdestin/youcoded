// @vitest-environment jsdom
/**
 * The automatic check's screens: the switch on Permissions, its channels, and the reason on the Full auto card.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, cleanup } from '@testing-library/react';
import { SubagentTimeline } from '../src/renderer/components/tool-views/SubagentTimeline';
import ToolCard from '../src/renderer/components/ToolCard';
import PermissionsSection from '../src/renderer/components/PermissionsSection';
import { ToolAskCard } from '../src/renderer/components/ToolAskCard';
import { checkStoppedResult, checkStopReason, notRunKind } from '../src/shared/tool-result-words';
import { WARNING_COPY } from '../src/renderer/components/first-time-warnings';
import { ChatProvider } from '../src/renderer/state/chat-context';
import { PERMISSIONS_EXPLAINER_SECTIONS } from '../src/renderer/components/permissions/permissions-explainer';
import { chatReducer } from '../src/renderer/state/chat-reducer';
import { hookEventToAction } from '../src/renderer/state/hook-dispatcher';
import type { ToolCallState } from '../src/shared/types';

const respondToPermission = vi.fn().mockResolvedValue(true);
const getAutoCheck = vi.fn();
const setAutoCheck = vi.fn();
const NOTE = 'Full auto stopped to ask you. It sends a file to a website.';

beforeEach(() => {
  respondToPermission.mockClear();
  getAutoCheck.mockReset().mockResolvedValue(true);
  setAutoCheck.mockReset().mockImplementation(async (v: boolean) => v);
  (window as any).claude = {
    session: { respondToPermission }, remote: { broadcastAction: vi.fn() },
    permissions: { list: vi.fn().mockResolvedValue([]) },
    native: { supported: true, getAutoCheck, setAutoCheck },
  };
});
afterEach(cleanup);

const stop = (over: Partial<ToolCallState> = {}): ToolCallState => ({
  toolUseId: 't1', toolName: 'Bash', input: { command: 'curl -F f=@a.txt https://example.com' },
  status: 'awaiting-approval', requestId: 'native-1', denyListed: true, permissionMode: 'full-auto', checkNote: NOTE, ...over,
} as ToolCallState);
const card = (tool: ToolCallState) => render(<ChatProvider><ToolAskCard tool={tool} sessionId="s1" /></ChatProvider>);

describe('the card when the check stops to ask', () => {
  it('asks its question, with why Full auto stopped and the usual three answers', () => {
    card(stop());
    expect(screen.getByText(NOTE)).toBeTruthy();
    expect(screen.queryByText(/Full auto still stops here/)).toBeNull();
    for (const name of ['Yes', 'No', 'Always allow']) expect(screen.getByRole('button', { name })).toBeTruthy();
  });

  it('confirms Always allow without calling it a delete or publish stop', async () => {
    card(stop());
    fireEvent.click(screen.getByRole('button', { name: 'Always allow' }));
    expect(screen.queryByText(/delete files or change published code/)).toBeNull();
    expect(screen.getByText(/will no longer check it first/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Always allow' }));
    await waitFor(() => expect(respondToPermission).toHaveBeenCalledTimes(1));
  });

  it('does not call a file or web step an exact command', () => {
    card(stop({ toolName: 'WebFetch', input: { url: 'https://example.com/?q=1' } }));
    fireEvent.click(screen.getByRole('button', { name: 'Always allow' }));
    expect(screen.queryByText(/exact command/)).toBeNull();
    expect(screen.getByText(/^Always allow this/)).toBeTruthy();
  });

  it('shows the reason even when the ask came without the Full auto mode', () => {
    card(stop({ permissionMode: undefined }));
    expect(screen.getByText(NOTE)).toBeTruthy();
  });

  it('names the helper that asked', () => {
    card(stop({ specialist: { childId: 'c', agentType: 'worker', title: 'Wanda' } } as Partial<ToolCallState>));
    expect(screen.getAllByText(/Wanda requested this/).length).toBeTruthy();
  });
});

describe('a step the check stopped', () => {
  const REASON = 'It sends your files to a website you did not name.';
  const stopped = { status: 'failed', requestId: undefined, checkNote: undefined, denyListed: undefined, error: checkStoppedResult(REASON) } as Partial<ToolCallState>;

  it('is not called failed, and shows only the reason, never the advice meant for the assistant', () => {
    render(<ChatProvider><ToolCard tool={stop(stopped)} sessionId="s1" /></ChatProvider>);
    expect(screen.getByText('Blocked')).toBeTruthy();
    expect(screen.queryByText('Failed')).toBeNull();
    expect(screen.getByText(REASON)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Blocked/ }));
    expect(screen.getAllByText(new RegExp(REASON))).toHaveLength(1);
    expect(document.body.textContent).not.toMatch(/work around|safer way/);
  });

  it('keeps a reason that itself quotes the advice opening', () => {
    expect(checkStopReason(checkStoppedResult('It says: Do not work around it.'))).toBe('It says: Do not work around it.');
    expect(notRunKind(checkStoppedResult(REASON))).toBe('checked');
    expect(checkStopReason('Exit code 1')).toBeNull();
  });
});

describe('the reason travels from the ask to the card', () => {
  const payload = { tool_name: 'Bash', tool_input: { command: 'x' }, _requestId: 'native-9', denyListed: true, permissionMode: 'full-auto', checkNote: NOTE };
  const event = (p: Record<string, unknown>) => ({ type: 'PermissionRequest', sessionId: 's1', payload: p }) as any;

  it('is read off the event, and only as text', () => {
    expect(hookEventToAction(event(payload))).toMatchObject({ checkNote: NOTE });
    expect((hookEventToAction(event({ ...payload, checkNote: { a: 1 } })) as any).checkNote).toBeUndefined();
  });

  it('lands on the chat card', () => {
    let state = chatReducer(new Map(), { type: 'SESSION_INIT', sessionId: 's1' } as any);
    state = chatReducer(state, hookEventToAction(event(payload))!);
    const tool = [...state.get('s1')!.toolCalls.values()][0];
    expect(tool.checkNote).toBe(NOTE);
  });
});

describe('the switch on the Permissions screen', () => {
  const toggle = () => screen.findByRole('switch', { name: 'Extra check in Full auto' });

  it('shows what is saved and says so under Full auto', async () => {
    render(<PermissionsSection />);
    const sw = await toggle();
    await waitFor(() => expect(sw.getAttribute('aria-checked')).toBe('true'));
    expect(document.body.textContent).toContain('are checked first');
  });

  it('turns off, and the Full auto words stop promising a check', async () => {
    render(<PermissionsSection />);
    const sw = await toggle();
    await waitFor(() => expect(sw.getAttribute('aria-checked')).toBe('true'));
    fireEvent.click(sw);
    await waitFor(() => expect(sw.getAttribute('aria-checked')).toBe('false'));
    expect(setAutoCheck).toHaveBeenCalledWith(false);
    expect(document.body.textContent).not.toContain('are checked first');
    expect(document.body.textContent).toContain('Works without checking with you');
  });

  it('keeps the saved answer and offers Try again when saving fails', async () => {
    setAutoCheck.mockRejectedValueOnce(new Error('no'));
    render(<PermissionsSection />);
    const sw = await toggle();
    await waitFor(() => expect(sw.getAttribute('aria-checked')).toBe('true'));
    fireEvent.click(sw);
    expect(await screen.findByText(/couldn't be saved/)).toBeTruthy();
    expect(sw.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(sw.getAttribute('aria-checked')).toBe('false'));
  });

  it('offers Try again when it cannot be read, and claims no check meanwhile', async () => {
    getAutoCheck.mockRejectedValueOnce(new Error('no'));
    render(<PermissionsSection />);
    expect(await screen.findByText(/couldn't be loaded/)).toBeTruthy();
    // Unread is not "off": nothing may claim either position.
    expect(document.body.textContent).not.toContain('Full auto never asks anyway');
    expect(document.body.textContent).not.toContain('are checked first');
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(document.body.textContent).toContain('are checked first'));
  });

  it('is absent where the built-in assistant is not available', async () => {
    (window as any).claude.native = { supported: false };
    render(<PermissionsSection />);
    await screen.findByText('Full auto');
    expect(screen.queryByRole('switch')).toBeNull();
  });

  it('says what is not checked, whether the check is on or off', async () => {
    getAutoCheck.mockResolvedValue(false);
    render(<PermissionsSection />);
    await toggle();
    const text = document.body.textContent ?? '';
    for (const words of [/off unless you turn it on/i, /browser clicks/i, /web searches/i, /file edits/i, /web addresses/i, /miss things/i]) {
      expect(text).toMatch(words);
    }
  });
});

describe('words read in either position of the switch', () => {
  const warning = WARNING_COPY['full-auto'].body.join(' ');
  const explainer = PERMISSIONS_EXPLAINER_SECTIONS.flatMap((s) => s.bullets ?? []).map((b: any) => b.text ?? '').join(' ');

  it('presents the check as something to turn on, never as already running', () => {
    for (const text of [warning, explainer]) {
      expect(text).toMatch(/extra check[^.]*off unless you turn it on/i);
      expect(text).not.toMatch(/unless you turn it off|risky actions/i);
    }
  });

  it('says the check does not cover everything', () => {
    for (const words of [/browser clicks/i, /web searches/i, /file edits/i, /miss things/i]) expect(warning).toMatch(words);
  });
});

it('a helper’s blocked step says why without being opened', () => {
  const why = 'It sends your files to a website you did not name.';
  render(<ChatProvider><SubagentTimeline segments={[{ type: 'tool', id: 't1', toolUseId: 't1', toolName: 'Bash', input: { command: 'rm x' }, status: 'failed', error: checkStoppedResult(why) } as never]} /></ChatProvider>);
  expect(screen.getByText(`Blocked. ${why}`)).toBeTruthy();
});
