// @vitest-environment jsdom
// The assistant's notification: who gets the tool, and what the chat and the list show for a call.
import { describe, it, expect, beforeEach } from 'vitest';
import { render, fireEvent, act } from '@testing-library/react';
import { NotifyCard, useNotifyShell } from '../src/renderer/components/NotifyCard';
import { StatusPill } from '../src/renderer/components/SessionStrip';
import { noteInputHere, resetNotifyStoresForTest, setChatShown, setLatestNotify, takeNewNotifies } from '../src/renderer/state/notify-seen';
import { notifyFieldsOf, isNotifyUserToolName, NOTIFY_INSTRUCTION } from '../src/shared/notify-user';
import { syncNotifyTool, NotifyUserTool } from '../src/main/harness/tools/notify-user';
import { resolveProfile } from '../src/main/harness/capability-profile';
import { sharedDoctrine } from '../src/main/harness/prompts/shared-doctrine';
import { HarnessSession } from '../src/main/harness/harness-session';
import { makeOpts } from './helpers/harness-fakes';
import { chatReducer } from '../src/renderer/state/chat-reducer';
import type { ChatAction, ChatState } from '../src/renderer/state/chat-types';
import type { ToolCallState } from '../src/shared/types';

function Reply({ tool }: { tool: any }) {
  const shell = useNotifyShell('s', [tool]);
  return <div {...shell.attrs} className={`reply${shell.className}`}><NotifyCard tool={tool} /></div>;
}

const call = (input: Record<string, unknown>): ToolCallState => ({ toolUseId: 'n1', toolName: 'NotifyUser', input, status: 'complete' }) as ToolCallState;
const show = (input: Record<string, unknown>) => {
  const tool = call(input);
  act(() => { setLatestNotify('s', 'n1'); takeNewNotifies({ s: { newNotify: 'n1' } }); });
  return render(<Reply tool={tool} />).container.querySelector('.reply')!;
};

describe('who gets the tool', () => {
  const profile = (providerType: any, onThisComputer = false) => resolveProfile({ providerType, modelId: 'm', contextLength: 100_000, onThisComputer });
  it('a model on this computer does not, whatever its size; one over the internet does', () => {
    expect(profile('local-engine').runsHere).toBe(true);
    expect(resolveProfile({ providerType: 'local-engine', modelId: 'qwen3.6-35b-a3b', contextLength: 100_000 } as any).runsHere).toBe(true); // one the app knows by name
    expect(profile('openai-compatible', true).runsHere).toBe(true);
    expect(profile('openai-compatible').runsHere).toBe(false);
    expect(profile('openrouter').runsHere).toBe(false);
  });
  it('comes and goes with a model switch', () => {
    const tools = new Map();
    syncNotifyTool(tools, true); syncNotifyTool(tools, true);
    expect([...tools.values()]).toEqual([NotifyUserTool]);
    syncNotifyTool(tools, false);
    expect(tools.size).toBe(0);
  });
  it('a session hands it to the main assistant only, and only when the model is known to be elsewhere', () => {
    const has = (runsHere: boolean | undefined, isSpecialistChild = false) => {
      const session = new HarnessSession({ ...makeOpts({ profile: { ...profile('openrouter'), runsHere } }), isSpecialistChild } as any, async () => ({}) as any);
      return 'NotifyUser' in (session as any).buildAiTools();
    };
    expect(has(false)).toBe(true);
    expect(has(true)).toBe(false);
    expect(has(undefined)).toBe(false);
    expect(has(false, true)).toBe(false);
  });
  it('the instructions name it only for a session that has it', () => {
    const o = { audience: 'user', tools: true, batching: false, compact: false } as const;
    expect(sharedDoctrine({ ...o, notify: true })).toContain(NOTIFY_INSTRUCTION);
    expect(sharedDoctrine(o)).not.toContain('NotifyUser');
  });
});

describe('the call', () => {
  it('only the two exact names count, never a stranger\'s tool of the same name', () => {
    expect(isNotifyUserToolName('NotifyUser')).toBe(true);
    expect(isNotifyUserToolName('mcp__youcoded__NotifyUser')).toBe(true);
    expect(isNotifyUserToolName('mcp__other__NotifyUser')).toBe(false);
  });
  it('a question it cannot go on without always has the same words', () => {
    expect(notifyFieldsOf({ label: 'Pick one', message: 'Which day?', needs_answer: true })).toEqual({ label: 'Needs your answer', message: 'Which day?', needsAnswer: true });
    expect(notifyFieldsOf({})).toEqual({ label: 'Ready for you', message: '', needsAnswer: false });
  });
});

describe('in the chat', () => {
  beforeEach(() => resetNotifyStoresForTest());
  it('outlines the reply, blue or red, until it is clicked', () => {
    const reply = show({ label: 'Draft ready', message: 'Pick a headline.' });
    expect(reply.textContent).toContain('Draft ready');
    expect(reply.getAttribute('data-tone')).toBe('blue');
    expect(reply.getAttribute('data-notify')).toBe('new');
    fireEvent.click(reply);
    expect(reply.getAttribute('data-notify')).toBe('seen');
    resetNotifyStoresForTest();
    expect(show({ label: 'x', needs_answer: true }).getAttribute('data-tone')).toBe('red');
  });
  const seenSomewhere = () => act(() => takeNewNotifies({ s: {} }));
  it('loses its outline when it was seen on another screen', () => {
    const reply = show({ label: 'Draft ready' });
    seenSomewhere();
    expect(reply.getAttribute('data-notify')).toBe('seen');
  });
  it('loses it on a screen left open on that chat with nobody at it', () => {
    setChatShown('s', true);
    const reply = show({ label: 'Draft ready' });
    seenSomewhere();
    expect(reply.getAttribute('data-notify')).toBe('seen');
  });
  it('keeps it on the screen where the person just opened the chat, until they tap it', () => {
    setChatShown('s', true); noteInputHere();
    const reply = show({ label: 'Draft ready' });
    seenSomewhere(); seenSomewhere();
    expect(reply.getAttribute('data-notify')).toBe('new');
    fireEvent.click(reply);
    expect(reply.getAttribute('data-notify')).toBe('seen');
  });
  it('has none on a screen that never heard it was new', () => {
    act(() => { setLatestNotify('s', 'n1'); seenSomewhere(); });
    expect(render(<Reply tool={call({ label: 'Draft ready' })} />).container.querySelector('.reply')!.getAttribute('data-notify')).toBe('seen');
  });
  it('is the latest until the person speaks; a helper\'s call never is', () => {
    let state: ChatState = new Map();
    const go = (a: Partial<ChatAction>) => { state = chatReducer(state, { sessionId: 's', ...a } as ChatAction); };
    go({ type: 'SESSION_INIT' } as any);
    go({ type: 'TRANSCRIPT_USER_MESSAGE', uuid: 'u1', text: 'go', timestamp: 1 } as any);
    go({ type: 'TRANSCRIPT_TOOL_USE', uuid: 't1', toolUseId: 'n1', toolName: 'NotifyUser', toolInput: { label: 'Draft ready' }, timestamp: 2 } as any);
    expect(state.get('s')!.latestNotify).toEqual({ toolUseId: 'n1', needsAnswer: false });
    go({ type: 'TRANSCRIPT_TOOL_USE', uuid: 't2', toolUseId: 'n2', toolName: 'NotifyUser', toolInput: { label: 'Mine' }, parentAgentToolUseId: 'task', timestamp: 3 } as any);
    expect(state.get('s')!.latestNotify!.toolUseId).toBe('n1');
    go({ type: 'TRANSCRIPT_USER_MESSAGE', uuid: 'u2', text: 'thanks', timestamp: 4 } as any);
    expect(state.get('s')!.latestNotify).toBeNull();
  });
});

describe('in the list', () => {
  it('its words replace the usual ones', () => {
    expect(render(<StatusPill color="blue" isActive={false} label="Draft ready" />).container.textContent).toBe('Draft ready');
    expect(render(<StatusPill color="amber" isActive={false} />).container.textContent).toBe('May need you');
  });
});
