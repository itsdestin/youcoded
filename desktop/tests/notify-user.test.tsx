// @vitest-environment jsdom
// The assistant's notification: who gets the tool, and what the chat and the list show for a call.
import { describe, it, expect } from 'vitest';
import { render } from '@testing-library/react';
import AssistantTurnBubble from '../src/renderer/components/AssistantTurnBubble';
import { SubagentTimeline } from '../src/renderer/components/tool-views/SubagentTimeline';
import { ArtifactProvider } from '../src/renderer/state/ArtifactContext';
import { StatusPill } from '../src/renderer/components/header/session-marks';
import { notifyFieldsOf, isNotifyUserToolName, NOTIFY_INSTRUCTION } from '../src/shared/notify-user';
import { syncNotifyTool, NotifyUserTool } from '../src/main/harness/tools/notify-user';
import { resolveProfile } from '../src/main/harness/capability-profile';
import { sharedDoctrine } from '../src/main/harness/prompts/shared-doctrine';
import { HarnessSession } from '../src/main/harness/harness-session';
import { makeOpts } from './helpers/harness-fakes';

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
    expect(notifyFieldsOf({ label: 'Pick one', needs_answer: true })).toEqual({ label: 'Needs your answer', needsAnswer: true });
    expect(notifyFieldsOf({})).toEqual({ label: 'Ready for you', needsAnswer: false });
  });
});

describe('in the chat', () => {
  const reply = (text: string | null) => {
    const segments = [...(text ? [{ type: 'text', content: text, messageId: 'm1' }] : []), { type: 'tool-group', groupId: 'g1' }];
    const tool = { toolUseId: 'n1', toolName: 'mcp__youcoded__NotifyUser', input: { label: 'Draft ready' }, status: 'complete' };
    return render(
      <ArtifactProvider>
        <AssistantTurnBubble turn={{ id: 't1', segments, timestamp: 1 } as any} sessionId="s" showTimestamps={false}
          toolGroups={new Map([['g1', { id: 'g1', toolIds: ['n1'] }]]) as any} toolCalls={new Map([['n1', tool]]) as any} />
      </ArtifactProvider>).container;
  };
  it('the reply shows without a word of the notification', () => {
    const text = reply('Here is the draft.').textContent!;
    expect(text).toContain('Here is the draft.');
    expect(text).not.toMatch(/Draft ready|Notif/);
  });
  it('a reply holding nothing else draws no empty bubble', () => {
    expect(reply(null).querySelector('.assistant-bubble')).toBeNull();
  });
  it("a helper's own call is not a step in its card either", () => {
    const step = (toolUseId: string, toolName: string) => ({ type: 'tool', id: toolUseId, toolUseId, toolName, input: { label: 'Draft ready', command: 'ls' }, status: 'complete' });
    const text = render(<ArtifactProvider><SubagentTimeline sessionId="s" segments={[step('n1', 'mcp__youcoded__NotifyUser'), step('b1', 'Bash')] as any} /></ArtifactProvider>).container.textContent!;
    expect(text).toContain('ls');
    expect(text).not.toMatch(/Notif|Draft ready/);
  });
});

describe('in the list', () => {
  it('its words replace the usual ones', () => {
    expect(render(<StatusPill color="blue" isActive={false} note="Draft ready" />).container.textContent).toBe('Draft ready');
    expect(render(<StatusPill color="amber" isActive={false} />).container.textContent).toBe('May need you');
    // Words written for one light are not shown on another.
    expect(render(<StatusPill color="red" isActive={false} note="Draft ready" />).container.textContent).not.toContain('Draft ready');
  });
});
