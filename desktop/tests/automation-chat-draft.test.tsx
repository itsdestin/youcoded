// @vitest-environment jsdom
// A drafted automation stays with its chat: the button under the reply reopens it, Turn on says so, and the popup
// says when it runs.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, screen, fireEvent, act, cleanup, waitFor } from '@testing-library/react';
import { AutomationCheckDialog } from '../src/renderer/components/automations/AutomationCheckDialog';
import AssistantTurnBubble from '../src/renderer/components/AssistantTurnBubble';
import { refreshAutomations } from '../src/renderer/components/automations/use-automations';
import { APP_NOTICE_EVENT, type AppNoticeDetail } from '../src/renderer/utils/announce';
import { proposalDraftId, draftFromProposal, DEFAULT_AUTOMATION_MODEL } from '../src/shared/propose-automation';
import type { AutomationSummary } from '../src/shared/automation-types';
import type { AssistantTurn } from '../src/renderer/state/chat-types';
import type { ToolCallState, ToolGroupState } from '../src/shared/types';

vi.mock('../src/renderer/components/ToolCard', () => ({ default: () => null, StackedSkillsCard: () => null }));

const input = { name: 'Morning briefing', instruction: 'Write it.', start: { kind: 'schedule', every: 'day', at: '7:00' } };
const draft = (): AutomationSummary => {
  const r = draftFromProposal(input, { id: proposalDraftId('t1', input), model: DEFAULT_AUTOMATION_MODEL });
  if (!r.ok) throw new Error(r.message);
  return r.draft;
};

let jobs: AutomationSummary[];
let propose: (j: AutomationSummary) => void;
let notices: AppNoticeDetail[];
const onNotice = (e: Event) => notices.push((e as CustomEvent<AppNoticeDetail>).detail);
beforeEach(async () => {
  jobs = []; notices = [];
  // jsdom here has no localStorage.
  const mem = new Map<string, string>();
  vi.stubGlobal('localStorage', { getItem: (k: string) => mem.get(k) ?? null, setItem: (k: string, v: string) => mem.set(k, v) });
  (window as any).claude = {
    automations: {
      list: async () => jobs, onChanged: () => () => {}, onProposed: (cb: typeof propose) => { propose = cb; return () => {}; },
      save: async (j: AutomationSummary) => { jobs = [j]; return jobs; },
    },
  };
  window.addEventListener(APP_NOTICE_EVENT, onNotice);
  await refreshAutomations();
});
afterEach(() => { cleanup(); window.removeEventListener(APP_NOTICE_EVENT, onNotice); delete (window as any).claude; });

function Chat({ onOpenJob, sessionId = 's' }: { onOpenJob?: (id: string) => void; sessionId?: string }) {
  const call = { toolUseId: 't1', toolName: 'ProposeAutomation', input, status: 'complete', response: 'ok' } as unknown as ToolCallState;
  const turn: AssistantTurn = { id: 'turn', segments: [{ type: 'tool-group', groupId: 'g' }], timestamp: 1, stopReason: null, model: null, usage: null, anthropicRequestId: null };
  return (
    <>
      <AssistantTurnBubble turn={turn} toolCalls={new Map([['t1', call]])} toolGroups={new Map<string, ToolGroupState>([['g', { id: 'g', toolIds: ['t1'] }]])} sessionId={sessionId} showTimestamps={false} />
      <AutomationCheckDialog onOpenJob={onOpenJob} />
    </>
  );
}

describe('a drafted automation and its chat', () => {
  it('says runs need YouCoded open and the computer on, and where they are listed', () => {
    render(<Chat />);
    act(() => propose(draft()));
    expect(screen.getByText(/only while YouCoded is open and the computer is on/)).toBeInTheDocument();
    expect(screen.getByText(/listed under Pages, Automations/)).toBeInTheDocument();
  });

  it('can be reopened after closing, with the changes made in it', async () => {
    render(<Chat />);
    act(() => propose({ ...draft(), subscription: false, limit: 5 }));
    const limit = screen.getByLabelText('Monthly limit in dollars');
    fireEvent.change(limit, { target: { value: '9' } });
    fireEvent.blur(limit);
    fireEvent.keyDown(document, { key: 'Escape' });
    fireEvent.click(await screen.findByRole('button', { name: 'Check and turn on' }));
    expect(screen.getByLabelText('Monthly limit in dollars')).toHaveValue('9');
    expect(jobs).toEqual([]);
  });

  it('keeps those changes when the same proposal is reported again', () => {
    render(<Chat />);
    act(() => propose({ ...draft(), subscription: false, limit: 5 }));
    const limit = screen.getByLabelText('Monthly limit in dollars');
    fireEvent.change(limit, { target: { value: '9' } });
    fireEvent.blur(limit);
    act(() => propose({ ...draft(), subscription: false, limit: 5 }));
    expect(screen.getByLabelText('Monthly limit in dollars')).toHaveValue('9');
  });

  it('confirms Turn on with the name and schedule, and offers to open it', async () => {
    const opened: string[] = [];
    render(<Chat onOpenJob={(id) => opened.push(id)} />);
    act(() => propose(draft()));
    fireEvent.click(screen.getByRole('button', { name: 'Turn on' }));
    await waitFor(() => expect(notices[0]?.message).toBe('Turned on: Morning briefing, Daily at 7:00'));
    act(() => notices[0].action!.onClick());
    fireEvent.click(await screen.findByRole('button', { name: 'Open in Automations' }));
    expect(opened).toEqual([draft().id, draft().id]);
    expect(screen.queryByRole('button', { name: 'Check and turn on' })).toBeNull();
  });

  it('offers nothing in a previewed past chat', () => {
    render(<Chat sessionId="preview:x" />);
    act(() => propose(draft()));
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(screen.queryByRole('button', { name: 'Check and turn on' })).toBeNull();
  });
});
