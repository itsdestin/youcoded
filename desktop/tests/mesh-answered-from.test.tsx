// @vitest-environment jsdom
// Watching deck W-12 ("it should just be a line added inside of an active/complete permission card when expanded"): when ANOTHER of the person's devices answered a
// request that runs here, the card says "Allowed from Phone" / "Denied from Phone" inside its opened view, and nowhere else (no separate notice, nothing when collapsed).
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, fireEvent, render } from '@testing-library/react';
import ToolCard from '../src/renderer/components/ToolCard';
import { ChatProvider } from '../src/renderer/state/chat-context';
import { chatReducer } from '../src/renderer/state/chat-reducer';
import { hookEventToAction } from '../src/renderer/state/hook-dispatcher';
import type { ChatState } from '../src/renderer/state/chat-types';
import type { ToolCallState } from '../src/shared/types';

afterEach(cleanup);

const withAsk = (): ChatState => {
  let s: ChatState = new Map();
  s = chatReducer(s, { type: 'SESSION_INIT', sessionId: 's1' });
  s = chatReducer(s, { type: 'TRANSCRIPT_USER_MESSAGE', sessionId: 's1', uuid: 'm1', text: 'go', timestamp: 1 });
  s = chatReducer(s, { type: 'TRANSCRIPT_TOOL_USE', timestamp: 1, sessionId: 's1', uuid: 'u1', toolUseId: 't1', toolName: 'Bash', toolInput: { command: 'ls' } });
  return chatReducer(s, { type: 'PERMISSION_REQUEST', sessionId: 's1', toolName: 'Bash', input: { command: 'ls' }, requestId: 'r1' });
};
const closed = (payload: Record<string, unknown>) => hookEventToAction({ type: 'PermissionResolved', sessionId: 's1', payload: { _requestId: 'r1', ...payload }, timestamp: 1 } as never)!;

describe('the closing event names the device', () => {
  it('carries the device and the verdict into the action', () => {
    expect(closed({ answeredFrom: { device: 'Phone', allowed: true } })).toEqual({ type: 'PERMISSION_RESOLVED_ELSEWHERE', sessionId: 's1', requestId: 'r1', answeredFrom: { device: 'Phone', allowed: true } });
  });
  it('an answer from this device carries nothing (no name, no line)', () => {
    expect(closed({})).toEqual({ type: 'PERMISSION_RESOLVED_ELSEWHERE', sessionId: 's1', requestId: 'r1' });
  });
  it('a malformed name or verdict is dropped, never shown', () => {
    for (const bad of [{ device: 7, allowed: true }, { device: '', allowed: true }, { device: 'x'.repeat(81), allowed: true }, { device: 'Phone', allowed: 'yes' }, 'Phone']) {
      expect((closed({ answeredFrom: bad }) as { answeredFrom?: unknown }).answeredFrom).toBeUndefined();
    }
  });
  it('the card keeps it while the tool runs', () => {
    const after = chatReducer(withAsk(), closed({ answeredFrom: { device: 'Phone', allowed: false } }));
    expect(after.get('s1')!.toolCalls.get('t1')!.answeredFrom).toEqual({ device: 'Phone', allowed: false });
  });
});

describe('the card line', () => {
  const mount = (t: Partial<ToolCallState>) => render(<ChatProvider><ToolCard tool={{ toolUseId: 't1', toolName: 'Bash', input: { command: 'ls' }, status: 'running', ...t } as ToolCallState} sessionId="s1" /></ChatProvider>).container;
  const open = (c: HTMLElement) => fireEvent.click(c.querySelector('button')!);

  it('"Allowed from Phone" inside the opened card, and not before it is opened', () => {
    const c = mount({ answeredFrom: { device: 'Phone', allowed: true } });
    expect(c.querySelector('[data-testid="tool-card-answered-from"]')).toBeNull();
    open(c);
    expect(c.querySelector('[data-testid="tool-card-answered-from"]')?.textContent).toBe('Allowed from Phone');
  });
  it('"Denied from Phone" for a no, and the line stays on a finished card', () => {
    const c = mount({ status: 'complete', response: 'ok', answeredFrom: { device: 'Phone', allowed: false } });
    open(c);
    expect(c.querySelector('[data-testid="tool-card-answered-from"]')?.textContent).toBe('Denied from Phone');
  });
  it('no line on a card answered here', () => {
    const c = mount({});
    open(c);
    expect(c.querySelector('[data-testid="tool-card-answered-from"]')).toBeNull();
  });
});

describe('the screen that did the answering', () => {
  it('its card, already moved on, still gets the line when the request closes', () => {
    for (const answer of [{ type: 'PERMISSION_RESPONDED', sessionId: 's1', requestId: 'r1' }, { type: 'PERMISSION_ANSWER', sessionId: 's1', requestId: 'r1', step: 'pending' }] as const) {
      const answered = chatReducer(withAsk(), answer);
      const after = chatReducer(answered, closed({ answeredFrom: { device: 'Phone', allowed: true } }));
      expect(after.get('s1')!.toolCalls.get('t1')!.answeredFrom).toEqual({ device: 'Phone', allowed: true });
    }
  });
});
