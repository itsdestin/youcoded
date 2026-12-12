// A running workflow's progress in the chat state (state/workflow-progress-fact.ts), as the card and chip read it.
import { describe, it, expect } from 'vitest';
import { chatReducer } from '../src/renderer/state/chat-reducer';
import { createSessionChatState, type ChatState } from '../src/renderer/state/chat-types';

const S = 's1';
const base = (): ChatState => new Map([[S, createSessionChatState()]]);
const progress = (runId: string) => ({ runId, helpers: [] });

describe('WORKFLOW_PROGRESS', () => {
  it('keeps the latest progress per workflow call, and only eight', () => {
    let st = base();
    for (let i = 1; i <= 10; i++) st = chatReducer(st, { type: 'WORKFLOW_PROGRESS', sessionId: S, toolUseId: `t${i}`, progress: progress(`wf_${i}`) });
    st = chatReducer(st, { type: 'WORKFLOW_PROGRESS', sessionId: S, toolUseId: 't10', progress: progress('wf_10b') });
    const runs = st.get(S)!.workflowRuns!;
    expect(Object.keys(runs)).toEqual(['t3', 't4', 't5', 't6', 't7', 't8', 't9', 't10']);
    expect(runs.t10.runId).toBe('wf_10b');
  });
  it('ignores an unknown session', () => {
    const st = base();
    expect(chatReducer(st, { type: 'WORKFLOW_PROGRESS', sessionId: 'nope', toolUseId: 't', progress: progress('x') })).toBe(st);
  });
});
