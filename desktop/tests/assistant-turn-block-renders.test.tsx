// @vitest-environment jsdom
// A working turn can hold hundreds of blocks. A new word or tool step redraws the block it lands in, and no other.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup } from '@testing-library/react';

const renders = vi.hoisted(() => new Map<string, number>());
const count = vi.hoisted(() => (key: string) => { renders.set(key, (renders.get(key) ?? 0) + 1); });

// Not memoised, so each redraw of the block around them is counted.
vi.mock('../src/renderer/components/MarkdownContent', () => ({
  default: ({ content }: { content: string }) => { count(content.slice(0, 6)); return <div>{content}</div>; },
}));
vi.mock('../src/renderer/components/ToolCard', () => ({
  default: ({ tool }: { tool: { toolUseId: string; status: string } }) => { count(tool.toolUseId); return <div>{`${tool.toolUseId} ${tool.status}`}</div>; },
  StackedSkillsCard: () => null,
}));

import AssistantTurnBubble from '../src/renderer/components/AssistantTurnBubble';
import type { AssistantTurn, AssistantTurnSegment } from '../src/renderer/state/chat-types';
import type { ToolCallState, ToolGroupState } from '../src/shared/types';

afterEach(() => { cleanup(); renders.clear(); });

const call = (id: string, status: ToolCallState['status'] = 'complete'): ToolCallState =>
  ({ toolUseId: id, toolName: 'Bash', input: { command: id }, status, response: 'ok' }) as ToolCallState;

function fixture() {
  const toolCalls = new Map([['t1', call('t1')], ['t2', call('t2')]]);
  const toolGroups = new Map<string, ToolGroupState>([['g1', { id: 'g1', toolIds: ['t1'] }], ['g2', { id: 'g2', toolIds: ['t2'] }]]);
  const segments: AssistantTurnSegment[] = [
    { type: 'text', content: 'first block', messageId: 'm1' },
    { type: 'tool-group', groupId: 'g1' },
    { type: 'text', content: 'second block', messageId: 'm2' },
    { type: 'tool-group', groupId: 'g2' },
  ];
  const turn: AssistantTurn = { id: 'turn', segments, timestamp: 1000, stopReason: null, model: null, usage: null, anthropicRequestId: null };
  return { turn, toolCalls, toolGroups, sessionId: 's', showTimestamps: true, streaming: true };
}

const times = (keys: string[]) => keys.map((k) => renders.get(k) ?? 0);

describe('AssistantTurnBubble redraws only the block that changed', () => {
  it('a streamed word and a new tool step leave the earlier blocks alone', () => {
    const p = fixture();
    const view = render(<AssistantTurnBubble {...p} />);
    renders.clear();

    const segments = [...p.turn.segments, { type: 'text' as const, content: 'third block', messageId: 'm3' }];
    const turn = { ...p.turn, segments };
    view.rerender(<AssistantTurnBubble {...p} turn={turn} />);
    // The block that stopped being last redraws once (it loses the time); the first is untouched.
    expect(times(['first ', 't1'])).toEqual([0, 0]);
    expect(times(['third '])).toEqual([1]);

    renders.clear();
    const toolCalls = new Map(p.toolCalls).set('t3', call('t3', 'running'));
    const toolGroups = new Map(p.toolGroups).set('g3', { id: 'g3', toolIds: ['t3'] });
    const more = { ...turn, segments: [...segments, { type: 'tool-group' as const, groupId: 'g3' }] };
    view.rerender(<AssistantTurnBubble {...p} turn={more} toolCalls={toolCalls} toolGroups={toolGroups} />);
    expect(times(['first ', 't1', 'second', 't2'])).toEqual([0, 0, 0, 0]);
    expect(times(['t3'])).toEqual([1]);
  });

  it('a result for an earlier step updates that block', () => {
    const p = fixture();
    p.toolCalls.set('t1', call('t1', 'running'));
    const view = render(<AssistantTurnBubble {...p} />);
    expect(view.container.textContent).toContain('t1 running');
    renders.clear();
    view.rerender(<AssistantTurnBubble {...p} toolCalls={new Map(p.toolCalls).set('t1', call('t1'))} />);
    expect(view.container.textContent).toContain('t1 complete');
    expect(times(['t2'])).toEqual([0]);
  });

  it('the block that stops being last gives up the time and copy button', () => {
    const p = { ...fixture(), streaming: false };
    const view = render(<AssistantTurnBubble {...p} />);
    const marks = () => [view.container.querySelectorAll('.bubble-timestamp').length, view.container.querySelectorAll('.assistant-bubble').length];
    expect(marks()).toEqual([1, 2]);
    const turn = { ...p.turn, segments: [...p.turn.segments, { type: 'text' as const, content: 'third block', messageId: 'm3' }] };
    view.rerender(<AssistantTurnBubble {...p} turn={turn} />);
    expect(marks()).toEqual([1, 3]);
    expect(view.container.querySelectorAll('.assistant-bubble')[2].querySelector('.bubble-timestamp')).not.toBeNull();
  });
});
