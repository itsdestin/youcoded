import { describe, it, expect, beforeEach, vi } from 'vitest';
import { chatReducer } from '../src/renderer/state/chat-reducer';
import { projectTimeline } from '../src/renderer/state/timeline-presentation';
import { ChatState, ChatAction, serializeChatState, deserializeChatState, createSessionChatState } from '../src/renderer/state/chat-types';
import { hookEventToAction } from '../src/renderer/state/hook-dispatcher';
import { selectNativeStatusChips } from '../src/renderer/components/StatusBar';
import type { HookEvent } from '../src/shared/types';

// One waiting message appended to what the host's queue snapshot already said (the host announces the WHOLE queue; one-core R5-4a).
const queueRow = (st: any, sessionId: string, queueId: string, content: string, timestamp: number) =>
  dispatch(st, { type: 'QUEUE_SYNCED', sessionId, queue: [...(st.get(sessionId)?.queuedMessages ?? []), { queueId, content, timestamp }] } as any);

const SESSION = 'test-session';

function initState(): ChatState {
  const state: ChatState = new Map();
  return chatReducer(state, { type: 'SESSION_INIT', sessionId: SESSION });
}

function dispatch(state: ChatState, action: ChatAction): ChatState {
  return chatReducer(state, action);
}

describe('compaction boundary outcomes', () => {
  it('keeps the running reply and its tools intact when compaction fails', () => {
    let state = dispatch(initState(), {
      type: 'TRANSCRIPT_TOOL_USE', sessionId: SESSION, uuid: 'running-tool',
      toolUseId: 'tool-1', toolName: 'Bash', toolInput: { command: 'work' }, timestamp: 10,
    });
    const running = state.get(SESSION)!;
    state = dispatch(state, { type: 'COMPACTION_PENDING', sessionId: SESSION,
      cardId: 'compact-request', beforeContextTokens: 1000 });
    state = dispatch(state, { type: 'COMPACTION_COMPLETE', sessionId: SESSION,
      markerId: 'compact-refused', afterContextTokens: null, aborted: true });
    expect(state.get(SESSION)!.currentTurnId).toBe(running.currentTurnId);
    expect(state.get(SESSION)!.isThinking).toBe(running.isThinking);
    expect(state.get(SESSION)!.toolCalls.get('tool-1')).toEqual(running.toolCalls.get('tool-1'));
    expect(state.get(SESSION)!.activeTurnToolIds).toEqual(running.activeTurnToolIds);
  });

  it('does not mark unchanged history as summarized after a compaction failure', () => {
    let state = dispatch(initState(), { type: 'TRANSCRIPT_ASSISTANT_TEXT', sessionId: SESSION,
      uuid: 'old-answer', text: 'Still in context', timestamp: 10 });
    state = dispatch(state, { type: 'COMPACTION_PENDING', sessionId: SESSION,
      cardId: 'compact-request', beforeContextTokens: 1000 });
    state = dispatch(state, { type: 'COMPACTION_COMPLETE', sessionId: SESSION,
      markerId: 'compact-refused', afterContextTokens: null, aborted: true });
    expect(state.get(SESSION)!.timeline.some(e => e.kind === 'system-marker' && e.marker.variant === 'compact')).toBe(false);
  });

  it('keeps pending sends below model switch dividers and subsequent output', () => {
    let state = dispatch(initState(), { type: 'USER_PROMPT', sessionId: SESSION, content: 'Next question', timestamp: 9 });
    state = dispatch(state, { type: 'MODEL_SWITCH_MARKER', sessionId: SESSION,
      markerId: 'switch', timestamp: 10, label: 'Model switched' });
    state = dispatch(state, { type: 'TRANSCRIPT_ASSISTANT_TEXT', sessionId: SESSION,
      uuid: 'older-output', text: 'Finishing the earlier reply', timestamp: 11 });
    const tail = state.get(SESSION)!.timeline.at(-1);
    expect(tail?.kind).toBe('user');
    expect(tail?.kind === 'user' && tail.pending).toBe(true);
  });

  it('back-to-back model switches keep only where the user landed; a message between keeps both', () => {
    const labels = (s: ReturnType<typeof initState>) => s.get(SESSION)!.timeline.flatMap(e => e.kind === 'system-marker' ? [e.marker.label] : []);
    let state = dispatch(initState(), { type: 'USER_PROMPT', sessionId: SESSION, content: 'waiting', timestamp: 1 });
    for (const [id, label] of [['m1', 'Model switched to Haiku'], ['m2', 'Model switched to Sonnet'], ['m3', 'Model switched to Opus']]) {
      state = dispatch(state, { type: 'MODEL_SWITCH_MARKER', sessionId: SESSION, markerId: id, timestamp: 2, label });
    }
    expect(labels(state)).toEqual(['Model switched to Opus']);
    expect(state.get(SESSION)!.timeline.at(-1)?.kind).toBe('user');   // the pending send stays last
    state = dispatch(state, { type: 'TRANSCRIPT_USER_MESSAGE', sessionId: SESSION, uuid: 'u1', text: 'waiting', timestamp: 3 });
    state = dispatch(state, { type: 'MODEL_SWITCH_MARKER', sessionId: SESSION, markerId: 'm4', timestamp: 4, label: 'Model switched to Fable' });
    expect(labels(state)).toEqual(['Model switched to Opus', 'Model switched to Fable']);
  });
});

describe('pending send ordering around context operations', () => {
  it.each(['clear', 'compact', 'pending'] as const)('keeps a pending send last after %s', kind => {
    let state = dispatch(initState(), { type: 'USER_PROMPT', sessionId: SESSION, content: 'waiting', timestamp: 1 });
    const action: ChatAction = kind === 'clear' ? { type: 'CLEAR_TIMELINE', sessionId: SESSION, markerId: 'clear', timestamp: 2 }
      : kind === 'pending' ? { type: 'COMPACTION_PENDING', sessionId: SESSION, cardId: 'pending', beforeContextTokens: null }
      : { type: 'COMPACTION_COMPLETE', sessionId: SESSION, recorded: true, markerId: 'compact', timestamp: 2, afterContextTokens: 10 };
    state = dispatch(state, action);
    expect(state.get(SESSION)!.timeline.at(-1)?.kind).toBe('user');
  });
});

describe('boundaries within an active logical reply', () => {
  const text = (state: ChatState, value: string, uuid: string) => dispatch(state, {
    type: 'TRANSCRIPT_ASSISTANT_TEXT', sessionId: SESSION, text: value, uuid, partId: 'text-0', timestamp: 10,
  });
  const compact = (state: ChatState, id: string) => dispatch(state, { type: 'COMPACTION_COMPLETE',
    sessionId: SESSION, markerId: id, recorded: true, auto: true, timestamp: 20, afterContextTokens: 100 });
  const visible = (state: ChatState) => {
    const session = state.get(SESSION)!;
    const view = projectTimeline(session.timeline, session.assistantTurns);
    return view.timeline.flatMap(entry => entry.kind === 'system-marker' ? [entry.marker.id]
      : entry.kind === 'assistant-turn' ? view.assistantTurns.get(entry.turnId)!.segments
        .filter(s => s.type === 'text').map(s => s.content) : []);
  };

  it('keeps repeated compaction dividers between old and newly streamed text with reused part IDs', () => {
    let state = text(initState(), 'before', 'a');
    const logicalId = state.get(SESSION)!.currentTurnId;
    state = compact(state, 'first');
    state = text(state, 'between', 'b');
    state = compact(state, 'second');
    state = text(state, 'after', 'c');
    expect(visible(state)).toEqual(['before', 'first', 'between', 'second', 'after']);
    expect(state.get(SESSION)!.currentTurnId).toBe(logicalId);
    expect(state.get(SESSION)!.assistantTurns.size).toBe(1);
    expect(compact(state, 'first')).toBe(state);
  });

  it('deduplicates a saved boundary against the same boundary already inside a live turn', () => {
    let state = text(initState(), 'before', 'a');
    state = compact(state, 'compact-done-same');
    state = text(state, 'after', 'b');
    state = dispatch(state, { type: 'HISTORY_PAGE_LOADED', sessionId: SESSION, cursor: null, hasMore: false,
      events: [{ type: 'compact-summary', sessionId: SESSION, uuid: 'same', timestamp: 20,
        data: { autoCompaction: true, contextUsedAfter: 100, summary: 'saved' } }] });
    expect(visible(state)).toEqual(['before', 'compact-done-same', 'after']);
    expect(visible(deserializeChatState(serializeChatState(state)))).toEqual(visible(state));
  });

  it('keeps a model-switch divider before subsequent text and retracts it without losing content', () => {
    let state = text(initState(), 'before', 'a');
    state = dispatch(state, { type: 'MODEL_SWITCH_MARKER', sessionId: SESSION,
      markerId: 'model-cut', timestamp: 20, label: 'Model switched' });
    state = text(state, 'after', 'b');
    expect(visible(state)).toEqual(['before', 'model-cut', 'after']);
    state = dispatch(state, { type: 'MODEL_SWITCH_RETRACT', sessionId: SESSION, markerId: 'model-cut' });
    expect(visible(state)).toEqual(['before', 'after']);
  });

  it('keeps pre-boundary content when retry removes a post-boundary part with the same ID', () => {
    let state = text(initState(), 'before', 'a');
    state = compact(state, 'cut');
    state = text(state, 'discarded attempt', 'b');
    state = dispatch(state, { type: 'NATIVE_PARTS_DROPPED', sessionId: SESSION, partIds: ['text-0'] });
    state = text(state, 'replacement', 'c');
    expect(visible(state)).toEqual(['before', 'cut', 'replacement']);
  });

  it('keeps late tool results above the boundary and new tools below it', () => {
    let state = dispatch(initState(), { type: 'TRANSCRIPT_TOOL_USE', sessionId: SESSION,
      uuid: 't1', toolUseId: 'one', toolName: 'Read', toolInput: {}, timestamp: 10 });
    const firstGroup = state.get(SESSION)!.currentGroupId;
    state = compact(state, 'cut');
    state = dispatch(state, { type: 'TRANSCRIPT_TOOL_USE', sessionId: SESSION,
      uuid: 't2', toolUseId: 'two', toolName: 'Read', toolInput: {}, timestamp: 30 });
    expect(state.get(SESSION)!.currentGroupId).not.toBe(firstGroup);
    state = dispatch(state, { type: 'TRANSCRIPT_TOOL_RESULT', sessionId: SESSION,
      uuid: 'result', toolUseId: 'one', result: 'old result', isError: false });
    const session = state.get(SESSION)!;
    const view = projectTimeline(session.timeline, session.assistantTurns);
    expect(view.timeline.map(e => e.kind)).toEqual(['assistant-turn', 'system-marker', 'assistant-turn']);
    expect(session.toolCalls.get('one')!.status).toBe('complete');
    expect(session.toolGroups.get(firstGroup!)!.toolIds).toEqual(['one']);
  });

  it('ignores stale operation outcomes and preserves a newer identified spinner', () => {
    let state = dispatch(initState(), { type: 'COMPACTION_PENDING', sessionId: SESSION, cardId: 'new', beforeContextTokens: 200, timestamp: 20 } as ChatAction);
    const pending = state;
    state = dispatch(state, { type: 'COMPACTION_CANCELLED', sessionId: SESSION, operationId: 'old' } as ChatAction);
    expect(state).toBe(pending);
    state = dispatch(state, { type: 'COMPACTION_COMPLETE', sessionId: SESSION,
      operationId: 'old', markerId: 'old-failed', afterContextTokens: null, aborted: true } as ChatAction);
    expect(state).toBe(pending);
    state = dispatch(state, { type: 'COMPACTION_COMPLETE', sessionId: SESSION,
      operationId: 'old', markerId: 'old-success', afterContextTokens: 100, timestamp: 10, recorded: true } as ChatAction);
    expect(state.get(SESSION)!.compactionPending).toEqual(pending.get(SESSION)!.compactionPending);
    expect(state.get(SESSION)!.timeline.some(e => e.kind === 'compacting' && e.id === 'new')).toBe(true);
  });

  it('does not relocate or restart an already pending operation when its start is replayed', () => {
    let state = dispatch(initState(), { type: 'COMPACTION_PENDING', sessionId: SESSION,
      cardId: 'same', beforeContextTokens: 200, timestamp: 20 } as ChatAction);
    const original = state;
    state = dispatch(state, { type: 'COMPACTION_PENDING', sessionId: SESSION,
      cardId: 'same', beforeContextTokens: 200, timestamp: 999 } as ChatAction);
    expect(state).toBe(original);
    expect(state.get(SESSION)!.compactionPending!.startedAt).toBe(20);
  });
});

describe('transient native usage progress', () => {
  const usage = (inputTokens: number) => ({ inputTokens, outputTokens: 2, cacheReadTokens: 0, cacheCreationTokens: 0 });
  const heartbeat = (sessionId: string, inputTokens: number, timestamp: number, uuid: string): ChatAction => ({
    type: 'TRANSCRIPT_THINKING_HEARTBEAT', sessionId, usageProgress: usage(inputTokens), timestamp, uuid,
  });

  it.each(['/compact', '/clear'] as const)('lets measured progress replace the %s context override, but preserves it for usage-silent progress', (command) => {
    let s = dispatch(initState(), { type: 'NATIVE_HISTORY_REWRITTEN', sessionId: SESSION,
      uuid: `rewrite-${command}`, contextUsedTokens: 0 });
    const chips = () => selectNativeStatusChips(s.get(SESSION)!.inProgressUsage, 1000, s.get(SESSION)!.contextUsedOverride);
    s = dispatch(s, { type: 'TRANSCRIPT_THINKING_HEARTBEAT', sessionId: SESSION, timestamp: 100, uuid: 'silent',
      usageProgress: { ...usage(20), liveProgress: true } });
    expect(s.get(SESSION)!.contextUsedOverride).toBe(0);
    expect(chips()?.contextUsedTokens).toBe(0);
    s = dispatch(s, { type: 'TRANSCRIPT_THINKING_HEARTBEAT', sessionId: SESSION, timestamp: 101, uuid: 'measured',
      usageProgress: { ...usage(30), liveProgress: true, contextUsedTokens: 400 } });
    expect(s.get(SESSION)!.contextUsedOverride).toBeNull();
    expect(chips()?.contextUsedTokens).toBe(400);
    expect(chips()?.contextPct).toBe(60);
  });

  it('keeps two sessions independent and replaces cumulative progress without durable totals', () => {
    let s = dispatch(initState(), { type: 'SESSION_INIT', sessionId: 'other' });
    s = dispatch(s, heartbeat(SESSION, 10, 100, 'p1'));
    s = dispatch(s, heartbeat('other', 20, 101, 'p2'));
    s = dispatch(s, heartbeat(SESSION, 30, 102, 'p3'));
    expect(s.get(SESSION)!.inProgressUsage).toEqual(usage(30));
    expect(s.get('other')!.inProgressUsage).toEqual(usage(20));
    expect(s.get(SESSION)!.totals).toEqual(initState().get(SESSION)!.totals);
    expect(JSON.stringify(serializeChatState(s))).not.toContain('inProgressUsage');
    expect(deserializeChatState(serializeChatState(s)).get(SESSION)!.inProgressUsage).toBeNull();
  });

  it('clears measured progress on completion interruption and error', () => {
    for (const terminal of [
      { type: 'TRANSCRIPT_TURN_COMPLETE', sessionId: SESSION, uuid: 'end', timestamp: 201, stopReason: null, model: null, anthropicRequestId: null, usage: null },
      { type: 'TRANSCRIPT_INTERRUPT', sessionId: SESSION, uuid: 'end', timestamp: 201 },
      { type: 'NATIVE_SESSION_ERROR', sessionId: SESSION, message: 'failed' },
    ] as ChatAction[]) {
      let s = dispatch(initState(), heartbeat(SESSION, 10, 100, 'p1'));
      s = dispatch(s, terminal);
      expect(s.get(SESSION)!.inProgressUsage).toBeNull();
    }
  });

  it('clears confirmed idle replay but preserves progress for active replay', () => {
    const live = dispatch(initState(), heartbeat(SESSION, 10, 100, 'p1'));
    expect(dispatch(live, { type: 'TRANSCRIPT_REPLAY_COMPLETE', sessionId: SESSION, sessionIdle: false }).get(SESSION)!.inProgressUsage).toEqual(usage(10));
    expect(dispatch(live, { type: 'TRANSCRIPT_REPLAY_COMPLETE', sessionId: SESSION, sessionIdle: true }).get(SESSION)!.inProgressUsage).toBeNull();
  });

  it('fences late attach by host terminal time even when the renderer clock is behind or ahead', () => {
    for (const rendererTime of [1, 999_999]) {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(rendererTime);
      try {
        let s = dispatch(initState(), heartbeat(SESSION, 10, 100, 'old'));
        s = dispatch(s, { type: 'TRANSCRIPT_TURN_COMPLETE', sessionId: SESSION,
          uuid: 'end', timestamp: 110, stopReason: null, model: null, anthropicRequestId: null, usage: null });
        expect(s.get(SESSION)!.usageProgressAt).toBe(110);
        expect(dispatch(s, heartbeat(SESSION, 11, 105, 'late'))).toBe(s);
        // A later host measurement in a new turn must not be blocked by the
        // renderer's unrelated wall clock (even if it reads 999999).
        s = dispatch(s, { type: 'TRANSCRIPT_USER_MESSAGE', sessionId: SESSION,
          uuid: `user-${rendererTime}`, timestamp: 120, text: 'next' });
        s = dispatch(s, heartbeat(SESSION, 20, 130, 'next-progress'));
        expect(s.get(SESSION)!.inProgressUsage).toEqual(usage(20));
      } finally {
        clock.mockRestore();
      }
    }
  });

  it('fences attach after interrupted and failed turns using their host event stamps', () => {
    for (const terminal of [
      { type: 'TRANSCRIPT_INTERRUPT', sessionId: SESSION, uuid: 'interrupt', timestamp: 200, kind: 'plain' },
      { type: 'NATIVE_SESSION_ERROR', sessionId: SESSION, message: 'failed', timestamp: 200 },
    ] as ChatAction[]) {
      let s = dispatch(initState(), heartbeat(SESSION, 10, 100, 'old'));
      s = dispatch(s, terminal);
      expect(s.get(SESSION)!.inProgressUsage).toBeNull();
      expect(dispatch(s, heartbeat(SESSION, 10, 150, 'late'))).toBe(s);
    }
  });

  it('does not let progress-only late attach dismiss a newer stall, but an ordinary heartbeat clears it', () => {
    let s = dispatch(initState(), heartbeat(SESSION, 10, 100, 'old'));
    s = dispatch(s, { type: 'TRANSCRIPT_THINKING_HEARTBEAT', sessionId: SESSION,
      timestamp: 200, uuid: 'stall', stalled: true, stallWarning: { retryInMs: 5000, willRetry: false } });
    const stalled = s.get(SESSION)!;
    expect(stalled.attentionState).toBe('stalled');
    expect(dispatch(s, heartbeat(SESSION, 15, 150, 'attach'))).toBe(s);
    expect(s.get(SESSION)).toBe(stalled);
    s = dispatch(s, { type: 'TRANSCRIPT_THINKING_HEARTBEAT', sessionId: SESSION, timestamp: 210, uuid: 'resumed' });
    expect(s.get(SESSION)!.attentionState).toBe('ok');
    expect(s.get(SESSION)!.stallWarning).toBeNull();
    expect(s.get(SESSION)!.inProgressUsage).toEqual(usage(10));
  });

  it('an unrelated update that returns the chat to ok also drops the stall warning', () => {
    let s = dispatch(initState(), { type: 'USER_PROMPT', sessionId: SESSION, content: 'hi', timestamp: 1 } as ChatAction);
    s = dispatch(s, { type: 'TRANSCRIPT_THINKING_HEARTBEAT', sessionId: SESSION, stallWarning: { retryInMs: 15_000, willRetry: true } });
    expect(s.get(SESSION)!.attentionState).toBe('stuck');
    expect(s.get(SESSION)!.stallWarning).not.toBeNull();
    // A tool event (e.g. a helper's) writes 'ok'. Keeping the warning there made
    // ChatView swap the amber card for a "Retrying in 15s…" countdown.
    s = dispatch(s, { type: 'TRANSCRIPT_TOOL_USE', sessionId: SESSION, uuid: 'u-t1', toolUseId: 't1',
      toolName: 'Read', toolInput: { file_path: 'a.ts' }, timestamp: 2 } as ChatAction);
    expect(s.get(SESSION)!.attentionState).toBe('ok');
    expect(s.get(SESSION)!.stallWarning).toBeNull();
  });

  it('rejects stale attach progress and duplicate UUID without changing references', () => {
    let s = dispatch(initState(), heartbeat(SESSION, 30, 102, 'new'));
    expect(dispatch(s, heartbeat(SESSION, 10, 100, 'old'))).toBe(s);
    expect(dispatch(s, heartbeat(SESSION, 99, 103, 'new'))).toBe(s);
    s = dispatch(s, heartbeat(SESSION, 40, 104, 'newer'));
    expect(s.get(SESSION)!.inProgressUsage).toEqual(usage(40));
    s = dispatch(s, { type: 'TRANSCRIPT_THINKING_HEARTBEAT', sessionId: SESSION });
    expect(s.get(SESSION)!.inProgressUsage).toEqual(usage(40));
    s = dispatch(s, { type: 'TRANSCRIPT_TURN_COMPLETE', sessionId: SESSION,
      uuid: 'end', timestamp: 105, stopReason: null, model: null, anthropicRequestId: null, usage: null });
    expect(dispatch(s, heartbeat(SESSION, 30, 102, 'attach')).get(SESSION)!.inProgressUsage).toBeNull();
  });
});

describe('a reply shows the time it was last updated', () => {
  const turnTime = (s: ChatState, turnId: string) => s.get(SESSION)!.assistantTurns.get(turnId)!.timestamp;

  it('moves forward with each text, tool step, tool result and the end of the reply', () => {
    const M = 60_000; // the bubble shows whole minutes, so the time moves a minute at a time
    let s = dispatch(initState(), { type: 'TRANSCRIPT_ASSISTANT_TEXT', sessionId: SESSION, uuid: 'a1', text: 'Looking', timestamp: 1 * M });
    const turnId = s.get(SESSION)!.currentTurnId!;
    expect(turnTime(s, turnId)).toBe(1 * M);
    s = dispatch(s, { type: 'TRANSCRIPT_TOOL_USE', sessionId: SESSION, uuid: 'a2', toolUseId: 't1', toolName: 'Bash', toolInput: {}, timestamp: 2 * M });
    expect(turnTime(s, turnId)).toBe(2 * M);
    s = dispatch(s, { type: 'TRANSCRIPT_TOOL_RESULT', sessionId: SESSION, uuid: 'u1', toolUseId: 't1', result: 'ok', isError: false, timestamp: 40 * M });
    expect(turnTime(s, turnId)).toBe(40 * M);
    s = dispatch(s, { type: 'TRANSCRIPT_ASSISTANT_TEXT', sessionId: SESSION, uuid: 'a3', text: 'Done', timestamp: 41 * M });
    s = dispatch(s, { type: 'TRANSCRIPT_TURN_COMPLETE', sessionId: SESSION, uuid: 'a3', timestamp: 42 * M,
      stopReason: null, model: null, anthropicRequestId: null, usage: null });
    expect(s.get(SESSION)!.currentTurnId).toBeNull();
    expect(turnTime(s, turnId)).toBe(42 * M);
  });

  it('a tool result within the same minute leaves the reply untouched (no copy of every reply)', () => {
    let s = dispatch(initState(), { type: 'TRANSCRIPT_TOOL_USE', sessionId: SESSION, uuid: 'a1', toolUseId: 't1', toolName: 'Bash', toolInput: {}, timestamp: 600_000 });
    const before = s.get(SESSION)!.assistantTurns;
    s = dispatch(s, { type: 'TRANSCRIPT_TOOL_RESULT', sessionId: SESSION, uuid: 'u1', toolUseId: 't1', result: 'ok', isError: false, timestamp: 630_000 });
    expect(s.get(SESSION)!.assistantTurns).toBe(before);
  });

  it('a reopened reply that starts with a tool step shows that step\'s time, not the moment it was reopened', () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(Date.UTC(2026, 9, 21, 22, 8));
      const yesterday = Date.UTC(2026, 9, 21, 0, 14);
      let s = dispatch(initState(), { type: 'TRANSCRIPT_TOOL_USE', sessionId: SESSION, uuid: 'a1', toolUseId: 't1', toolName: 'Read', toolInput: {}, timestamp: yesterday });
      const turnId = s.get(SESSION)!.currentTurnId!;
      expect(turnTime(s, turnId)).toBe(yesterday);
      s = dispatch(s, { type: 'TRANSCRIPT_TOOL_RESULT', sessionId: SESSION, uuid: 'a2', toolUseId: 't1', result: 'ok', isError: false, timestamp: yesterday + 240_000 });
      expect(turnTime(s, turnId)).toBe(yesterday + 240_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it('never moves backward for a late or replayed event', () => {
    let s = dispatch(initState(), { type: 'TRANSCRIPT_ASSISTANT_TEXT', sessionId: SESSION, uuid: 'a1', text: 'Hi', timestamp: 5_000 });
    const turnId = s.get(SESSION)!.currentTurnId!;
    s = dispatch(s, { type: 'TRANSCRIPT_TOOL_USE', sessionId: SESSION, uuid: 'a2', toolUseId: 't1', toolName: 'Bash', toolInput: {}, timestamp: 4_000 });
    expect(turnTime(s, turnId)).toBe(5_000);
  });

  it('leaves a finished reply alone when a later reply is running', () => {
    let s = dispatch(initState(), { type: 'TRANSCRIPT_ASSISTANT_TEXT', sessionId: SESSION, uuid: 'a1', text: 'First', timestamp: 60_000 });
    const first = s.get(SESSION)!.currentTurnId!;
    s = dispatch(s, { type: 'TRANSCRIPT_TURN_COMPLETE', sessionId: SESSION, uuid: 'a1', timestamp: 180_000,
      stopReason: null, model: null, anthropicRequestId: null, usage: null });
    s = dispatch(s, { type: 'TRANSCRIPT_USER_MESSAGE', sessionId: SESSION, uuid: 'u2', text: 'next', timestamp: 240_000 } as ChatAction);
    s = dispatch(s, { type: 'TRANSCRIPT_ASSISTANT_TEXT', sessionId: SESSION, uuid: 'a2', text: 'Second', timestamp: 600_000 });
    expect(turnTime(s, first)).toBe(180_000);
  });
});

describe('TRANSCRIPT_TURN_COMPLETE metadata', () => {
  let state: ChatState;

  beforeEach(() => {
    state = initState();
  });

  // Verifies Task 2.3: the reducer stamps stopReason/model/usage/anthropicRequestId
  // onto the in-flight turn before endTurn() clears currentTurnId.
  it('stores stopReason/model/usage/anthropicRequestId on the completing turn', () => {
    // Create an in-flight turn by dispatching assistant text. That populates
    // currentTurnId and adds an entry to assistantTurns with null metadata.
    state = dispatch(state, {
      type: 'TRANSCRIPT_ASSISTANT_TEXT',
      sessionId: SESSION,
      uuid: 'uuid-1',
      text: 'Hello from Claude',
      timestamp: 1000,
    });

    const turnId = state.get(SESSION)!.currentTurnId;
    expect(turnId).not.toBeNull();

    // Dispatch turn-complete with all four metadata fields populated.
    state = dispatch(state, {
      type: 'TRANSCRIPT_TURN_COMPLETE',
      sessionId: SESSION,
      uuid: 'uuid-done',
      timestamp: 2000,
      stopReason: 'max_tokens',
      model: 'claude-opus-4-7',
      anthropicRequestId: 'req_abc',
      usage: {
        inputTokens: 10,
        outputTokens: 4096,
        cacheReadTokens: 5,
        cacheCreationTokens: 2,
      },
    });

    const session = state.get(SESSION)!;
    const turn = session.assistantTurns.get(turnId!);
    expect(turn).toBeDefined();
    expect(turn!.stopReason).toBe('max_tokens');
    expect(turn!.model).toBe('claude-opus-4-7');
    expect(turn!.anthropicRequestId).toBe('req_abc');
    expect(turn!.usage).toEqual({
      inputTokens: 10,
      outputTokens: 4096,
      cacheReadTokens: 5,
      cacheCreationTokens: 2,
    });

    // endTurn() still fires: isThinking cleared, currentTurnId reset to null.
    expect(session.isThinking).toBe(false);
    expect(session.currentTurnId).toBeNull();
  });

  // Verifies Task 2.4: the reducer captures the model from the FIRST
  // assistant-text event so the model is visible on in-flight turns
  // (before turn-complete arrives).
  it('sets turn.model on first assistant-text when action carries model', () => {
    state = dispatch(state, {
      type: 'TRANSCRIPT_ASSISTANT_TEXT',
      sessionId: SESSION,
      uuid: 'uuid-text-1',
      text: 'Hello',
      timestamp: 1000,
      model: 'claude-sonnet-4-6',
    });

    const session = state.get(SESSION)!;
    const turnId = session.currentTurnId;
    expect(turnId).not.toBeNull();
    const turn = session.assistantTurns.get(turnId!);
    expect(turn).toBeDefined();
    expect(turn!.model).toBe('claude-sonnet-4-6');
  });

  // Once the turn has a model, a later text chunk without a model must not
  // overwrite it. Guard against clobbering the existing value.
  it('preserves existing turn.model when later assistant-text has no model', () => {
    state = dispatch(state, {
      type: 'TRANSCRIPT_ASSISTANT_TEXT',
      sessionId: SESSION,
      uuid: 'uuid-text-1',
      text: 'Hello',
      timestamp: 1000,
      model: 'claude-sonnet-4-6',
    });
    state = dispatch(state, {
      type: 'TRANSCRIPT_ASSISTANT_TEXT',
      sessionId: SESSION,
      uuid: 'uuid-text-2',
      text: 'More text',
      timestamp: 1100,
    });

    const session = state.get(SESSION)!;
    const turnId = session.currentTurnId!;
    const turn = session.assistantTurns.get(turnId);
    expect(turn!.model).toBe('claude-sonnet-4-6');
  });

  // Defensive path: turn-complete can arrive with no in-flight turn (edge case
  // where the reducer hasn't seen any assistant text yet). Must not throw.
  it('gracefully handles turn-complete with no in-flight turn (no crash)', () => {
    expect(state.get(SESSION)!.currentTurnId).toBeNull();

    expect(() => {
      state = dispatch(state, {
        type: 'TRANSCRIPT_TURN_COMPLETE',
        sessionId: SESSION,
        uuid: 'uuid-done',
        timestamp: 2000,
        stopReason: null,
        model: null,
        anthropicRequestId: null,
        usage: null,
      });
    }).not.toThrow();

    const session = state.get(SESSION)!;
    expect(session.isThinking).toBe(false);
    expect(session.currentTurnId).toBeNull();
    expect(session.assistantTurns.size).toBe(0);
  });

  it('reasoning: consecutive REASONING events with same partId merge into one segment', () => {
    // Thinking models (native harness) stream reasoning as per-token deltas
    // carrying a text payload + partId. Same partId → append to one segment
    // (unlike the text path, which appends whole blocks as new segments).
    // Without this, the collapsible reasoning block would render dozens of
    // tiny disclosures per turn.
    state = dispatch(state, { type: 'TRANSCRIPT_ASSISTANT_REASONING', sessionId: SESSION, uuid: 'r1', text: 'Let me ', timestamp: 1, partId: 'rprt_1' });
    state = dispatch(state, { type: 'TRANSCRIPT_ASSISTANT_REASONING', sessionId: SESSION, uuid: 'r2', text: 'think...', timestamp: 2, partId: 'rprt_1' });

    const turn = [...state.get(SESSION)!.assistantTurns.values()][0];
    expect(turn.segments.length).toBe(1);
    expect(turn.segments[0]).toMatchObject({ type: 'reasoning', content: 'Let me think...', partId: 'rprt_1' });
  });

  it('reasoning: different or missing partIds do NOT merge — each starts a new segment', () => {
    // The don't-over-merge half of the contract: merging is keyed strictly
    // on a matching partId. A new partId means a new reasoning part; an
    // undefined partId can never match, so those events always append.
    state = dispatch(state, { type: 'TRANSCRIPT_ASSISTANT_REASONING', sessionId: SESSION, uuid: 'r1', text: 'first part', timestamp: 1, partId: 'rprt_1' });
    state = dispatch(state, { type: 'TRANSCRIPT_ASSISTANT_REASONING', sessionId: SESSION, uuid: 'r2', text: 'second part', timestamp: 2, partId: 'rprt_2' });

    let turn = [...state.get(SESSION)!.assistantTurns.values()][0];
    expect(turn.segments.length).toBe(2);
    expect(turn.segments[0]).toMatchObject({ type: 'reasoning', content: 'first part', partId: 'rprt_1' });
    expect(turn.segments[1]).toMatchObject({ type: 'reasoning', content: 'second part', partId: 'rprt_2' });

    // Events with undefined partId each start a new segment — even
    // back-to-back (undefined never satisfies the merge predicate).
    state = dispatch(state, { type: 'TRANSCRIPT_ASSISTANT_REASONING', sessionId: SESSION, uuid: 'r3', text: 'no id A', timestamp: 3 });
    state = dispatch(state, { type: 'TRANSCRIPT_ASSISTANT_REASONING', sessionId: SESSION, uuid: 'r4', text: 'no id B', timestamp: 4 });

    turn = [...state.get(SESSION)!.assistantTurns.values()][0];
    expect(turn.segments.length).toBe(4);
    expect(turn.segments[2]).toMatchObject({ type: 'reasoning', content: 'no id A' });
    expect(turn.segments[3]).toMatchObject({ type: 'reasoning', content: 'no id B' });
  });

  it('reasoning: REASONING followed by TEXT produces two segments (reasoning then text)', () => {
    // The bubble splitter then attaches the reasoning to the following text
    // bubble as a collapsible disclosure. Reducer just keeps them as
    // distinct segments in order. (TEXT carries no partId on master.)
    state = dispatch(state, { type: 'TRANSCRIPT_ASSISTANT_REASONING', sessionId: SESSION, uuid: 'r1', text: 'thinking', timestamp: 1, partId: 'rprt_1' });
    state = dispatch(state, { type: 'TRANSCRIPT_ASSISTANT_TEXT', sessionId: SESSION, uuid: 't1', text: 'answer', timestamp: 2 });

    const turn = [...state.get(SESSION)!.assistantTurns.values()][0];
    expect(turn.segments.length).toBe(2);
    expect(turn.segments[0].type).toBe('reasoning');
    expect(turn.segments[1].type).toBe('text');
  });

  it('reasoning: REASONING action clears stale attentionState back to ok', () => {
    // Reasoning is genuine activity — bumps lastActivityAt and clears the
    // 'stuck' banner. Mirrors the existing TRANSCRIPT_THINKING_HEARTBEAT
    // behavior so thinking models don't surface false-positive stuck banners
    // while reasoning is streaming.
    state = dispatch(state, { type: 'ATTENTION_STATE_CHANGED', sessionId: SESSION, state: 'stuck' });
    expect(state.get(SESSION)!.attentionState).toBe('stuck');
    state = dispatch(state, { type: 'TRANSCRIPT_ASSISTANT_REASONING', sessionId: SESSION, uuid: 'r1', text: 'x', timestamp: 1, partId: 'rprt_1' });
    expect(state.get(SESSION)!.attentionState).toBe('ok');
  });
});

// ---------------------------------------------------------------------------
// PERMISSION_REQUEST → running-tool matching (2026-07-10 review fix)
// ---------------------------------------------------------------------------
describe('PERMISSION_REQUEST tool matching', () => {
  let state: ChatState;

  const toolUse = (toolUseId: string, toolName: string, toolInput: Record<string, unknown>): ChatAction => ({
    type: 'TRANSCRIPT_TOOL_USE',
    sessionId: SESSION,
    uuid: `uuid-${toolUseId}`,
    toolUseId,
    toolName,
    toolInput,
    timestamp: 1000,
  } as ChatAction);

  beforeEach(() => {
    state = initState();
  });

  it('attaches approval to the running tool whose input matches, not the first same-name tool', () => {
    // Two Bash tools running in parallel — the permission is for the SECOND.
    state = dispatch(state, toolUse('tool-a', 'Bash', { command: 'ls' }));
    state = dispatch(state, toolUse('tool-b', 'Bash', { command: 'rm -rf build' }));

    state = dispatch(state, {
      type: 'PERMISSION_REQUEST',
      sessionId: SESSION,
      toolName: 'Bash',
      input: { command: 'rm -rf build' },
      requestId: 'req-1',
    });

    const session = state.get(SESSION)!;
    expect(session.toolCalls.get('tool-b')!.status).toBe('awaiting-approval');
    expect(session.toolCalls.get('tool-b')!.requestId).toBe('req-1');
    expect(session.toolCalls.get('tool-a')!.status).toBe('running');
  });

  it('carries permissionMode onto the tool entry, on the matched AND synthetic paths', () => {
    // Matched-running-tool path.
    state = dispatch(state, toolUse('tool-a', 'Bash', { command: 'git push origin master' }));
    state = dispatch(state, {
      type: 'PERMISSION_REQUEST',
      sessionId: SESSION,
      toolName: 'Bash',
      input: { command: 'git push origin master' },
      requestId: 'req-fa',
      denyListed: true,
      permissionMode: 'full-auto',
    });
    expect(state.get(SESSION)!.toolCalls.get('tool-a')!.permissionMode).toBe('full-auto');

    // Permission-before-transcript synthetic path (no running tool to match).
    state = dispatch(state, {
      type: 'PERMISSION_REQUEST',
      sessionId: SESSION,
      toolName: 'Bash',
      input: { command: 'sudo ls' },
      requestId: 'req-syn',
      denyListed: true,
      permissionMode: 'full-auto',
    });
    const syn = [...state.get(SESSION)!.toolCalls.values()].find((t) => t.requestId === 'req-syn')!;
    expect(syn.permissionMode).toBe('full-auto');
  });

  it('matches input regardless of key order', () => {
    state = dispatch(state, toolUse('tool-a', 'Write', { file_path: '/x', content: 'one' }));
    state = dispatch(state, toolUse('tool-b', 'Write', { content: 'two', file_path: '/y' }));

    state = dispatch(state, {
      type: 'PERMISSION_REQUEST',
      sessionId: SESSION,
      toolName: 'Write',
      input: { file_path: '/y', content: 'two' },
      requestId: 'req-2',
    });

    const session = state.get(SESSION)!;
    expect(session.toolCalls.get('tool-b')!.status).toBe('awaiting-approval');
    expect(session.toolCalls.get('tool-a')!.status).toBe('running');
  });

  it('falls back to the first same-name running tool when no input matches', () => {
    // Pins the pre-existing fallback: hook input shape may not always mirror
    // the transcript's toolInput — degrading to name-match must keep working.
    state = dispatch(state, toolUse('tool-a', 'Bash', { command: 'ls' }));
    state = dispatch(state, toolUse('tool-b', 'Bash', { command: 'pwd' }));

    state = dispatch(state, {
      type: 'PERMISSION_REQUEST',
      sessionId: SESSION,
      toolName: 'Bash',
      input: { command: 'echo mismatched' },
      requestId: 'req-3',
    });

    const session = state.get(SESSION)!;
    const awaiting = ['tool-a', 'tool-b'].filter(
      (id) => session.toolCalls.get(id)!.status === 'awaiting-approval',
    );
    expect(awaiting).toEqual(['tool-a']);
  });

  // 2026-08-16: main now RE-ANNOUNCES every still-pending ask on a heartbeat so
  // a card that never rendered (or that a later event overwrote) heals itself
  // instead of hanging the turn forever. That makes PERMISSION_REQUEST a
  // REPEATABLE action — these four pin what a repeat must and must not do.
  describe('re-delivered by the heartbeat', () => {
    it('is a no-op — identical state object — when the card is already awaiting approval', () => {
      state = dispatch(state, toolUse('tool-a', 'Bash', { command: 'ls' }));
      state = dispatch(state, {
        type: 'PERMISSION_REQUEST', sessionId: SESSION, toolName: 'Bash', input: { command: 'ls' }, requestId: 'req-hb',
      });
      const settled = state;
      state = dispatch(state, {
        type: 'PERMISSION_REQUEST', sessionId: SESSION, toolName: 'Bash', input: { command: 'ls' }, requestId: 'req-hb',
      });
      // Reference equality, not deep equality: a fresh object every 3s would
      // re-render the whole timeline for nothing.
      expect(state).toBe(settled);
    });

    it('never binds a SECOND card when another same-name tool is running', () => {
      // The hazard the heartbeat introduces: tier-2 matches by NAME only, so a
      // repeat could hand the same requestId to an unrelated running card and
      // put Allow/Deny buttons on two cards for one ask.
      state = dispatch(state, toolUse('tool-a', 'Bash', { command: 'ls' }));
      state = dispatch(state, {
        type: 'PERMISSION_REQUEST', sessionId: SESSION, toolName: 'Bash', input: { command: 'ls' }, requestId: 'req-hb',
      });
      state = dispatch(state, toolUse('tool-b', 'Bash', { command: 'pwd' }));
      state = dispatch(state, {
        type: 'PERMISSION_REQUEST', sessionId: SESSION, toolName: 'Bash', input: { command: 'ls' }, requestId: 'req-hb',
      });

      const session = state.get(SESSION)!;
      const awaiting = [...session.toolCalls.values()].filter((t) => t.status === 'awaiting-approval');
      expect(awaiting).toHaveLength(1);
      expect(session.toolCalls.get('tool-a')!.status).toBe('awaiting-approval');
      expect(session.toolCalls.get('tool-b')!.status).toBe('running');
    });

    it('RE-BINDS a card whose ask was wiped — the whole point of the heartbeat', () => {
      // Reproduces the shipped stuck-turn shape: the card held the ask, then a
      // later event overwrote it back to plain 'running' with no requestId, so
      // no buttons rendered while main was still waiting. The next heartbeat
      // must put the ask back rather than mint a duplicate.
      state = dispatch(state, toolUse('tool-a', 'Read', { file_path: '/x' }));
      state = dispatch(state, {
        type: 'PERMISSION_REQUEST', sessionId: SESSION, toolName: 'Read', input: { file_path: '/x' }, requestId: 'req-hb',
      });
      const session0 = state.get(SESSION)!;
      const wiped = new Map(session0.toolCalls);
      wiped.set('tool-a', { ...wiped.get('tool-a')!, status: 'running', requestId: undefined });
      state = new Map(state).set(SESSION, { ...session0, toolCalls: wiped });

      state = dispatch(state, {
        type: 'PERMISSION_REQUEST', sessionId: SESSION, toolName: 'Read', input: { file_path: '/x' }, requestId: 'req-hb',
      });

      const session = state.get(SESSION)!;
      expect(session.toolCalls.get('tool-a')!.status).toBe('awaiting-approval');
      expect(session.toolCalls.get('tool-a')!.requestId).toBe('req-hb');
      expect([...session.toolCalls.values()].filter((t) => t.requestId === 'req-hb')).toHaveLength(1);
    });

    it('re-creates the card entirely when it was lost (transcript replay / re-dock)', () => {
      state = dispatch(state, {
        type: 'PERMISSION_REQUEST', sessionId: SESSION, toolName: 'Read', input: { file_path: '/x' }, requestId: 'req-hb',
      });
      const session0 = state.get(SESSION)!;
      // Replay rebuilt the timeline from the JSONL, which has no record of a
      // pending ask — the card is simply gone (ROADMAP bug, 2026-08-16).
      state = new Map(state).set(SESSION, { ...session0, toolCalls: new Map(), activeTurnToolIds: new Set() });

      state = dispatch(state, {
        type: 'PERMISSION_REQUEST', sessionId: SESSION, toolName: 'Read', input: { file_path: '/x' }, requestId: 'req-hb',
      });

      const session = state.get(SESSION)!;
      const card = session.toolCalls.get('perm-req-hb');
      expect(card?.status).toBe('awaiting-approval');
      // Load-bearing: ChatView renders awaiting cards from activeTurnToolIds,
      // and AssistantTurnBubble deliberately skips them — an awaiting card
      // outside that Set renders NOWHERE.
      expect(session.activeTurnToolIds.has('perm-req-hb')).toBe(true);
    });
  });

  it('still creates a synthetic entry when no running tool exists', () => {
    state = dispatch(state, {
      type: 'PERMISSION_REQUEST',
      sessionId: SESSION,
      toolName: 'Bash',
      input: { command: 'echo hi' },
      requestId: 'req-4',
    });

    const session = state.get(SESSION)!;
    const syn = session.toolCalls.get('perm-req-4');
    expect(syn).toBeDefined();
    expect(syn!.status).toBe('awaiting-approval');
  });

  // Task 13: denyListed must survive onto the tool so ToolCard can gate the
  // consequence-warning "Always allow". Covers both the matched-tool branch and
  // the synthetic-entry branch.
  it('carries denyListed onto the matched running tool', () => {
    state = dispatch(state, toolUse('tool-a', 'Bash', { command: 'rm -rf /' }));
    state = dispatch(state, {
      type: 'PERMISSION_REQUEST',
      sessionId: SESSION,
      toolName: 'Bash',
      input: { command: 'rm -rf /' },
      requestId: 'native-req-5',
      denyListed: true,
    });
    expect(state.get(SESSION)!.toolCalls.get('tool-a')!.denyListed).toBe(true);
  });

  it('carries denyListed onto a synthetic entry', () => {
    state = dispatch(state, {
      type: 'PERMISSION_REQUEST',
      sessionId: SESSION,
      toolName: 'Bash',
      input: { command: 'rm -rf /' },
      requestId: 'native-req-6',
      denyListed: true,
    });
    expect(state.get(SESSION)!.toolCalls.get('perm-native-req-6')!.denyListed).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// PERMISSION_RESPONDED → synthetic budget gates (max_steps / doom_loop)
// Regression: a budget gate is a synthetic ask with no real tool execution, so
// no TRANSCRIPT_TOOL_RESULT ever closes its card. If the card stays 'running'
// after the response, endTurn() force-fails it 'Turn ended' on a normal finish.
// The card must close 'complete' on response. (The tier-3 "first running tool of

// ---------------------------------------------------------------------------
// Preparing card × permission ask ordering (2026-08-16, Destin's Specialists 1b
// Test 1 hang). Main emits tool-use THEN the ask; the renderer batches
// transcript events into an animation frame but dispatches hook events at once,
// so the reducer sees NATIVE_TOOL_PREPARING → PERMISSION_REQUEST →
// TRANSCRIPT_TOOL_USE. The ask binds to the preparing card (status 'running');
// the late tool-use used to overwrite that entry wholesale — status back to
// 'running', requestId gone — so the Allow/Deny buttons never rendered and the
// turn hung on an ask nobody could answer.
// ---------------------------------------------------------------------------
describe('TRANSCRIPT_TOOL_USE landing on a preparing card that already holds an ask', () => {
  it('keeps awaiting-approval + requestId (and the ask metadata) when the real tool-use supersedes the preparing card', () => {
    let state = initState();
    state = dispatch(state, {
      type: 'NATIVE_TOOL_PREPARING', sessionId: SESSION, toolCallId: 'call-1', toolName: 'Task', chars: 120,
    });
    state = dispatch(state, {
      type: 'PERMISSION_REQUEST', sessionId: SESSION, toolName: 'Task',
      input: { agent: 'explorer', prompt: 'find config', work_dir: '/p', description: 'd' },
      requestId: 'req-prep', denyListed: false, external: false, permissionMode: 'ask',
    });
    // Sanity: the ask bound to the preparing card.
    expect(state.get(SESSION)!.toolCalls.get('call-1')!.status).toBe('awaiting-approval');

    state = dispatch(state, {
      type: 'TRANSCRIPT_TOOL_USE', sessionId: SESSION, uuid: 'uuid-call-1', toolUseId: 'call-1', toolName: 'Task',
      toolInput: { agent: 'explorer', prompt: 'find config', work_dir: '/p', description: 'd' }, timestamp: 1000,
    } as ChatAction);

    const tool = state.get(SESSION)!.toolCalls.get('call-1')!;
    expect(tool.status).toBe('awaiting-approval');
    expect(tool.requestId).toBe('req-prep');
    expect(tool.permissionMode).toBe('ask');
    expect(tool.preparing).toBeFalsy();
    expect(tool.input).toEqual({ agent: 'explorer', prompt: 'find config', work_dir: '/p', description: 'd' });
    // Still exactly one card — superseded in place, never duplicated.
    expect([...state.get(SESSION)!.toolCalls.keys()].filter((k) => k === 'call-1' || k.startsWith('perm-'))).toEqual(['call-1']);
  });

  it('a preparing card with NO ask still becomes a plain running tool (unchanged path)', () => {
    let state = initState();
    state = dispatch(state, {
      type: 'NATIVE_TOOL_PREPARING', sessionId: SESSION, toolCallId: 'call-2', toolName: 'Bash', chars: 10,
    });
    state = dispatch(state, {
      type: 'TRANSCRIPT_TOOL_USE', sessionId: SESSION, uuid: 'uuid-call-2', toolUseId: 'call-2', toolName: 'Bash',
      toolInput: { command: 'ls' }, timestamp: 1000,
    } as ChatAction);
    const tool = state.get(SESSION)!.toolCalls.get('call-2')!;
    expect(tool.status).toBe('running');
    expect(tool.requestId).toBeUndefined();
    expect(tool.preparing).toBeFalsy();
  });
});

// any name" fallback this also used to cite was deleted 2026-08-09.)
// ---------------------------------------------------------------------------
// 2026-08-16: a host-injected user-role turn (a delivered specialist report,
// TranscriptEvent.data.injected = 'specialist-report') must carry its marker
// onto the timeline entry so ChatView can draw it as a system
// notice rather than the user's own bubble.
describe('TRANSCRIPT_USER_MESSAGE carries the host-injected marker', () => {
  it('stamps `injected` on the appended entry, and leaves a real user message unmarked', () => {
    let state = initState();
    state = dispatch(state, {
      type: 'TRANSCRIPT_USER_MESSAGE', sessionId: SESSION, uuid: 'u-inj', timestamp: 1000,
      text: '[Background specialist finished] Vega completed the task.', injected: 'specialist-report',
      injectedMeta: { childId: 'c1', title: 'Vega', agentType: 'researcher', status: 'completed', steps: 3 },
    });
    state = dispatch(state, {
      type: 'TRANSCRIPT_USER_MESSAGE', sessionId: SESSION, uuid: 'u-real', timestamp: 2000, text: 'thanks',
    });
    const entries = state.get(SESSION)!.timeline.filter((e) => e.kind === 'user') as Extract<import('../src/renderer/state/chat-types').TimelineEntry, { kind: 'user' }>[];
    expect(entries).toHaveLength(2);
    expect(entries[0].injected).toBe('specialist-report');
    expect(entries[0].injectedMeta).toEqual({ childId: 'c1', title: 'Vega', agentType: 'researcher', status: 'completed', steps: 3 });
    expect(entries[0].message.content).toContain('[Background specialist finished]');
    expect(entries[1].injected).toBeUndefined();
  });
});

describe('TRANSCRIPT_USER_MESSAGE suppresses the redundant /compact bubble', () => {
  // CC writes a bare `/compact` user line into the JSONL on BOTH the typed path
  // and the resume-from-summary path. CompactingCard is the intended feedback
  // for that event, so the bubble is pure duplication — but everything else the
  // event drives (turn state, uuid dedup) must still happen.
  it('drops the bubble for /compact but still starts the turn', () => {
    let state = initState();
    state = dispatch(state, {
      type: 'TRANSCRIPT_USER_MESSAGE', sessionId: SESSION, uuid: 'u-compact', timestamp: 1000,
      text: '/compact',
    });
    const session = state.get(SESSION)!;
    expect(session.timeline.filter((e) => e.kind === 'user')).toHaveLength(0);
    expect(session.isThinking).toBe(true);
    expect(session.seenUuids.has('u-compact')).toBe(true);
  });

  it('drops it with focus instructions too', () => {
    let state = initState();
    state = dispatch(state, {
      type: 'TRANSCRIPT_USER_MESSAGE', sessionId: SESSION, uuid: 'u-c2', timestamp: 1000,
      text: '/compact focus on the auth work',
    });
    expect(state.get(SESSION)!.timeline.filter((e) => e.kind === 'user')).toHaveLength(0);
  });

  it('keeps a real message that merely mentions /compact', () => {
    let state = initState();
    state = dispatch(state, {
      type: 'TRANSCRIPT_USER_MESSAGE', sessionId: SESSION, uuid: 'u-real', timestamp: 1000,
      text: 'why did /compact take so long?',
    });
    expect(state.get(SESSION)!.timeline.filter((e) => e.kind === 'user')).toHaveLength(1);
  });

  // The suppression MUST sit below the confirm arm. The `\/compact` escape
  // hatch is passthrough text, so InputBar does dispatch an optimistic bubble
  // for it; dropping its confirmation would leave `pending` set forever and
  // useSubmitConfirmation would fire a stray recovery keystroke.
  it('still confirms an optimistic /compact bubble instead of stranding it pending', () => {
    let state = initState();
    state = dispatch(state, {
      type: 'USER_PROMPT', sessionId: SESSION, content: '/compact', timestamp: 1000,
    });
    state = dispatch(state, {
      type: 'TRANSCRIPT_USER_MESSAGE', sessionId: SESSION, uuid: 'u-esc', timestamp: 1001,
      text: '/compact',
    });
    const users = state.get(SESSION)!.timeline.filter((e) => e.kind === 'user') as any[];
    expect(users).toHaveLength(1);
    expect(users[0].pending).toBe(false);
  });

  // Reload/resume replays CC's JSONL. Without the same rule on that path, every
  // bubble the live fix removed grows back on reload. Since perf cycle 2 the
  // path is HISTORY_PAGE_LOADED, which replays real transcript events through
  // the same per-event cases — so the suppression is inherited rather than
  // duplicated, and this test pins that it really is.
  it('drops the echo from replayed history too', () => {
    let state = initState();
    const ev = (type: string, uuid: string, text: string, ts: number) =>
      ({ type, sessionId: SESSION, uuid, timestamp: ts, data: { text } }) as any;
    state = dispatch(state, {
      type: 'HISTORY_PAGE_LOADED', sessionId: SESSION, cursor: null, hasMore: false,
      events: [
        ev('user-message', 'h1', 'first question', 1),
        ev('user-message', 'h2', '/compact', 2),
        ev('assistant-text', 'h3', 'an answer', 3),
        ev('user-message', 'h4', 'second question', 4),
      ],
    });
    const users = state.get(SESSION)!.timeline.filter((e) => e.kind === 'user') as any[];
    expect(users.map((e) => e.message.content)).toEqual(['first question', 'second question']);
    // The assistant turn either side of it must survive untouched.
    expect(state.get(SESSION)!.timeline.filter((e) => e.kind === 'assistant-turn')).toHaveLength(1);
  });
});

// A resumed conversation's first page can land before the session's chat
// state exists: App creates that state from the session:created announcement,
// which is applied at the next render, while the resume fetches the page at
// once. Dropping the page there opened resumed sessions EMPTY, depending on
// which won (Destin, 2026-09-24: "whether the messages/history loads or not is
// inconsistent"; a dev instance logged page-before-init for 2 of 3 sessions).
describe('HISTORY_PAGE_LOADED for a session with no chat state yet', () => {
  const ev = (type: string, uuid: string, text: string, ts: number) =>
    ({ type, sessionId: SESSION, uuid, timestamp: ts, data: { text } }) as any;
  const page: ChatAction = {
    type: 'HISTORY_PAGE_LOADED', sessionId: SESSION, cursor: null, hasMore: false,
    events: [ev('user-message', 'p1', 'hi', 1), ev('assistant-text', 'p2', 'Hi! What can I help with?', 2)],
  };

  it('keeps the page instead of dropping it', () => {
    const state = dispatch(new Map(), page);
    const users = state.get(SESSION)?.timeline.filter((e) => e.kind === 'user') as any[] | undefined;
    expect(users?.map((e) => e.message.content)).toEqual(['hi']);
  });

  it('a SESSION_INIT that arrives afterwards leaves the loaded history in place', () => {
    let state = dispatch(new Map(), page);
    state = dispatch(state, { type: 'SESSION_INIT', sessionId: SESSION });
    expect(state.get(SESSION)!.timeline.filter((e) => e.kind === 'user')).toHaveLength(1);
  });
});

describe('PERMISSION_RESPONDED budget gates', () => {
  let state: ChatState;

  const budgetAsk = (requestId: string, toolName: 'max_steps' | 'doom_loop', input: Record<string, unknown>): ChatAction => ({
    type: 'PERMISSION_REQUEST',
    sessionId: SESSION,
    toolName,
    input,
    requestId,
  });
  const responded = (requestId: string): ChatAction => ({
    type: 'PERMISSION_RESPONDED',
    sessionId: SESSION,
    requestId,
  });

  beforeEach(() => {
    state = initState();
  });

  it('closes a max_steps card complete (not running) on response', () => {
    state = dispatch(state, budgetAsk('req-1', 'max_steps', { steps: 50 }));
    state = dispatch(state, responded('req-1'));

    const card = state.get(SESSION)!.toolCalls.get('perm-req-1')!;
    expect(card.status).toBe('complete');
    expect(card.requestId).toBeUndefined();
  });

  it('a same-turn re-trip synthesizes a FRESH card instead of reusing the orphan', () => {
    state = dispatch(state, budgetAsk('req-1', 'max_steps', { steps: 50 }));
    state = dispatch(state, responded('req-1'));
    // Second trip in the same turn — different requestId, larger step count.
    state = dispatch(state, budgetAsk('req-2', 'max_steps', { steps: 100 }));

    const session = state.get(SESSION)!;
    // The first card stays closed; a brand-new synthetic card is awaiting approval.
    expect(session.toolCalls.get('perm-req-1')!.status).toBe('complete');
    const fresh = session.toolCalls.get('perm-req-2')!;
    expect(fresh.status).toBe('awaiting-approval');
    expect(fresh.requestId).toBe('req-2');
    expect(fresh.input).toEqual({ steps: 100 });
  });

  it('turn completion does NOT force-fail an answered budget-gate card', () => {
    state = dispatch(state, budgetAsk('req-1', 'max_steps', { steps: 50 }));
    state = dispatch(state, responded('req-1'));
    state = dispatch(state, { type: 'TRANSCRIPT_TURN_COMPLETE', sessionId: SESSION } as ChatAction);

    const card = state.get(SESSION)!.toolCalls.get('perm-req-1')!;
    expect(card.status).toBe('complete');
    expect(card.error).toBeUndefined();
  });

  it('a real tool still returns to running on response (budget-gate carve-out is scoped)', () => {
    state = dispatch(state, {
      type: 'TRANSCRIPT_TOOL_USE',
      sessionId: SESSION,
      uuid: 'uuid-tool-a',
      toolUseId: 'tool-a',
      toolName: 'Bash',
      toolInput: { command: 'ls' },
      timestamp: 1000,
    } as ChatAction);
    state = dispatch(state, {
      type: 'PERMISSION_REQUEST',
      sessionId: SESSION,
      toolName: 'Bash',
      input: { command: 'ls' },
      requestId: 'req-9',
    });
    state = dispatch(state, responded('req-9'));

    expect(state.get(SESSION)!.toolCalls.get('tool-a')!.status).toBe('running');
  });
});

// ---------------------------------------------------------------------------
// hookEventToAction — native denyListed passthrough (Task 13)
// ---------------------------------------------------------------------------
describe('hookEventToAction PermissionRequest', () => {
  it('passes denyListed from the broker payload into the action', () => {
    const action = hookEventToAction({
      type: 'PermissionRequest',
      sessionId: SESSION,
      payload: {
        _requestId: 'native-abc',
        tool_name: 'Bash',
        tool_input: { command: 'git push --force' },
        denyListed: true,
      },
      timestamp: Date.now(),
    } as HookEvent);
    expect(action).not.toBeNull();
    expect(action!.type).toBe('PERMISSION_REQUEST');
    expect((action as any).denyListed).toBe(true);
  });

  it('leaves denyListed undefined for a CC event without it', () => {
    const action = hookEventToAction({
      type: 'PermissionRequest',
      sessionId: SESSION,
      payload: {
        _requestId: 'cc-xyz',
        tool_name: 'Bash',
        tool_input: { command: 'ls' },
        permission_suggestions: ['Bash(ls:*)'],
      },
      timestamp: Date.now(),
    } as HookEvent);
    expect((action as any).denyListed).toBeUndefined();
    expect((action as any).permissionSuggestions).toEqual(['Bash(ls:*)']);
  });
});

// ---------------------------------------------------------------------------
// Native runtime reducer paths (Task 11): text partId merge + NATIVE_SESSION_ERROR
// ---------------------------------------------------------------------------
describe('native runtime reducer paths', () => {
  let state: ChatState;

  beforeEach(() => {
    state = initState();
  });

  it('TRANSCRIPT_ASSISTANT_TEXT with partId merges same-part deltas into one segment', () => {
    // Native harness streams text as per-token deltas carrying a shared partId;
    // same partId → append to the last text segment (mirrors reasoning).
    state = dispatch(state, { type: 'TRANSCRIPT_ASSISTANT_TEXT', sessionId: SESSION, uuid: 't1', text: 'Hello ', timestamp: 1, partId: 'p1' });
    state = dispatch(state, { type: 'TRANSCRIPT_ASSISTANT_TEXT', sessionId: SESSION, uuid: 't2', text: 'world', timestamp: 2, partId: 'p1' });

    const turn = [...state.get(SESSION)!.assistantTurns.values()][0];
    expect(turn.segments.length).toBe(1);
    expect(turn.segments[0]).toMatchObject({ type: 'text', content: 'Hello world', partId: 'p1' });
  });

  it('does NOT over-merge: a new partId or an interleaved reasoning segment starts a new text segment', () => {
    // text p1 → reasoning r1 → text p2 → segments types [text, reasoning, text].
    // The reasoning segment breaks adjacency, and p2 differs from p1 anyway, so
    // the second text can never merge into the first.
    state = dispatch(state, { type: 'TRANSCRIPT_ASSISTANT_TEXT', sessionId: SESSION, uuid: 't1', text: 'A', timestamp: 1, partId: 'p1' });
    state = dispatch(state, { type: 'TRANSCRIPT_ASSISTANT_REASONING', sessionId: SESSION, uuid: 'r1', text: 'thinking', timestamp: 2, partId: 'rprt_1' });
    state = dispatch(state, { type: 'TRANSCRIPT_ASSISTANT_TEXT', sessionId: SESSION, uuid: 't2', text: 'B', timestamp: 3, partId: 'p2' });

    const turn = [...state.get(SESSION)!.assistantTurns.values()][0];
    expect(turn.segments.map((s) => s.type)).toEqual(['text', 'reasoning', 'text']);
    expect(turn.segments[0]).toMatchObject({ type: 'text', content: 'A', partId: 'p1' });
    expect(turn.segments[2]).toMatchObject({ type: 'text', content: 'B', partId: 'p2' });
  });

  it('two adjacent text deltas with DIFFERENT partIds do not merge (partId mismatch alone forces a new segment)', () => {
    // Isolates the last.partId === action.partId clause: both segments are
    // type 'text' and adjacent (no reasoning between), so the ONLY thing
    // preventing a merge is the mismatched partId.
    state = dispatch(state, { type: 'TRANSCRIPT_ASSISTANT_TEXT', sessionId: SESSION, uuid: 't1', text: 'A', timestamp: 1, partId: 'p1' });
    state = dispatch(state, { type: 'TRANSCRIPT_ASSISTANT_TEXT', sessionId: SESSION, uuid: 't2', text: 'B', timestamp: 2, partId: 'p2' });

    const turn = [...state.get(SESSION)!.assistantTurns.values()][0];
    expect(turn.segments.length).toBe(2);
    expect(turn.segments[0]).toMatchObject({ type: 'text', content: 'A', partId: 'p1' });
    expect(turn.segments[1]).toMatchObject({ type: 'text', content: 'B', partId: 'p2' });
  });

  it('events WITHOUT partId keep the whole-block append (CC path untouched)', () => {
    // CC's transcript path sends whole text blocks with no partId — undefined
    // never satisfies the merge predicate, so each stays its own segment.
    state = dispatch(state, { type: 'TRANSCRIPT_ASSISTANT_TEXT', sessionId: SESSION, uuid: 't1', text: 'first block', timestamp: 1 });
    state = dispatch(state, { type: 'TRANSCRIPT_ASSISTANT_TEXT', sessionId: SESSION, uuid: 't2', text: 'second block', timestamp: 2 });

    const turn = [...state.get(SESSION)!.assistantTurns.values()][0];
    expect(turn.segments.length).toBe(2);
    expect(turn.segments[0]).toMatchObject({ type: 'text', content: 'first block' });
    expect(turn.segments[1]).toMatchObject({ type: 'text', content: 'second block' });
  });

  it('NATIVE_SESSION_ERROR ends the turn and surfaces attentionState error + message', () => {
    state = dispatch(state, { type: 'USER_PROMPT', sessionId: SESSION, content: 'do a thing', timestamp: 1 });
    expect(state.get(SESSION)!.isThinking).toBe(true);

    state = dispatch(state, { type: 'NATIVE_SESSION_ERROR', sessionId: SESSION, message: 'Rate limit exceeded' });

    const session = state.get(SESSION)!;
    expect(session.isThinking).toBe(false);
    expect(session.attentionState).toBe('error');
    expect(session.errorMessage).toBe('Rate limit exceeded');
    expect(session.currentTurnId).toBeNull();
  });

  it('the next user prompt clears the error state', () => {
    state = dispatch(state, { type: 'USER_PROMPT', sessionId: SESSION, content: 'first', timestamp: 1 });
    state = dispatch(state, { type: 'NATIVE_SESSION_ERROR', sessionId: SESSION, message: 'boom' });
    expect(state.get(SESSION)!.attentionState).toBe('error');

    // Typing again is the retry — clears both attentionState and errorMessage.
    state = dispatch(state, { type: 'USER_PROMPT', sessionId: SESSION, content: 'retry', timestamp: 2 });
    const session = state.get(SESSION)!;
    expect(session.attentionState).toBe('ok');
    expect(session.errorMessage).toBeNull();
  });

  // Connection trust (2026-09-18): the error's code picks the card's button, so
  // it is stored with the message, cleared with it, and survives a phone
  // reconnect (the snapshot) — otherwise a reconnecting phone loses the button.
  it('an error code is stored, cleared by the next prompt, and survives the snapshot', () => {
    state = dispatch(state, { type: 'USER_PROMPT', sessionId: SESSION, content: 'first', timestamp: 1 });
    state = dispatch(state, { type: 'NATIVE_SESSION_ERROR', sessionId: SESSION, message: 'm', errorCode: 'openrouter-credit-short' });
    expect(state.get(SESSION)!.errorCode).toBe('openrouter-credit-short');
    expect(deserializeChatState(serializeChatState(state)).get(SESSION)!.errorCode).toBe('openrouter-credit-short');
    state = dispatch(state, { type: 'USER_PROMPT', sessionId: SESSION, content: 'again', timestamp: 2 });
    expect(state.get(SESSION)!.errorCode).toBeNull();
  });

  it('NATIVE_MODEL_STATE_CHANGED sets modelState + modelInfo without touching turn state', () => {
    state = dispatch(state, { type: 'USER_PROMPT', sessionId: SESSION, content: 'hi', timestamp: 1 });
    expect(state.get(SESSION)!.isThinking).toBe(true);

    state = dispatch(state, { type: 'NATIVE_MODEL_STATE_CHANGED', sessionId: SESSION, state: 'loading', modelId: 'Qwen-2B', sizeBytes: 2_000_000_000 });
    let s = state.get(SESSION)!;
    expect(s.modelState).toBe('loading');
    expect(s.modelInfo).toEqual({ modelId: 'Qwen-2B', sizeBytes: 2_000_000_000 });
    expect(s.isThinking).toBe(true); // model residency is orthogonal to the turn

    state = dispatch(state, { type: 'NATIVE_MODEL_STATE_CHANGED', sessionId: SESSION, state: 'sleeping', modelId: 'Qwen-2B', sizeBytes: 2_000_000_000 });
    expect(state.get(SESSION)!.modelState).toBe('sleeping');

    // No-op when unchanged → same object reference (cheap, no needless render).
    const before = state.get(SESSION)!;
    state = dispatch(state, { type: 'NATIVE_MODEL_STATE_CHANGED', sessionId: SESSION, state: 'sleeping', modelId: 'Qwen-2B', sizeBytes: 2_000_000_000 });
    expect(state.get(SESSION)!).toBe(before);
  });

  it('NATIVE_MODEL_STATE_CHANGED re-renders on load-progress bytes even when state is unchanged', () => {
    state = dispatch(state, { type: 'NATIVE_MODEL_STATE_CHANGED', sessionId: SESSION, state: 'loading', modelId: 'Qwen-9B', sizeBytes: 9_000_000_000, loadedBytes: 1_000_000_000 });
    expect(state.get(SESSION)!.modelLoadedBytes).toBe(1_000_000_000);

    // Same state, MORE bytes resident → must produce a new object (progress bar advances).
    const before = state.get(SESSION)!;
    state = dispatch(state, { type: 'NATIVE_MODEL_STATE_CHANGED', sessionId: SESSION, state: 'loading', modelId: 'Qwen-9B', sizeBytes: 9_000_000_000, loadedBytes: 6_000_000_000 });
    expect(state.get(SESSION)!).not.toBe(before);
    expect(state.get(SESSION)!.modelLoadedBytes).toBe(6_000_000_000);

    // Identical bytes → no-op (same reference).
    const same = state.get(SESSION)!;
    state = dispatch(state, { type: 'NATIVE_MODEL_STATE_CHANGED', sessionId: SESSION, state: 'loading', modelId: 'Qwen-9B', sizeBytes: 9_000_000_000, loadedBytes: 6_000_000_000 });
    expect(state.get(SESSION)!).toBe(same);
  });

  it('modelEverResident does not carry over to a different model after a switch', () => {
    state = dispatch(state, { type: 'NATIVE_MODEL_STATE_CHANGED', sessionId: SESSION, state: 'loaded', modelId: 'Qwen-2B', sizeBytes: 2_000_000_000 });
    expect(state.get(SESSION)!.modelEverResident).toBe(true);
    state = dispatch(state, { type: 'NATIVE_MODEL_STATE_CHANGED', sessionId: SESSION, state: 'unloaded', modelId: 'Gemma-12B', sizeBytes: 9_000_000_000 });
    expect(state.get(SESSION)!.modelEverResident).toBe(false);
    expect(state.get(SESSION)!.modelInfo?.modelId).toBe('Gemma-12B');
  });

  it('modelEverResident latches on first loaded and stays true through sleep/unload', () => {
    // Fresh session's cold state: not yet resident → the Reload prompt must NOT
    // key on this (ModelLoadingBar shows the loading bar instead).
    state = dispatch(state, { type: 'NATIVE_MODEL_STATE_CHANGED', sessionId: SESSION, state: 'unloaded', modelId: 'Qwen-2B', sizeBytes: 2_000_000_000 });
    expect(state.get(SESSION)!.modelEverResident).toBe(false);

    state = dispatch(state, { type: 'NATIVE_MODEL_STATE_CHANGED', sessionId: SESSION, state: 'loading', modelId: 'Qwen-2B', sizeBytes: 2_000_000_000 });
    expect(state.get(SESSION)!.modelEverResident).toBe(false);

    // First time fully loaded → latch true.
    state = dispatch(state, { type: 'NATIVE_MODEL_STATE_CHANGED', sessionId: SESSION, state: 'loaded', modelId: 'Qwen-2B', sizeBytes: 2_000_000_000 });
    expect(state.get(SESSION)!.modelEverResident).toBe(true);

    // Idle sleep after use → still true, so the Reload prompt is now valid.
    state = dispatch(state, { type: 'NATIVE_MODEL_STATE_CHANGED', sessionId: SESSION, state: 'sleeping', modelId: 'Qwen-2B', sizeBytes: 2_000_000_000 });
    expect(state.get(SESSION)!.modelEverResident).toBe(true);
  });

  // ---- Task 12: queued messages leave the timeline — docked strip list ----
  describe('QUEUE_SYNCED / QUEUED_MESSAGE_REMOVED', () => {
    it('QUEUED_MESSAGE_REMOVED removes only the matching entry, leaving others untouched', () => {
      state = dispatch(state, { type: 'USER_PROMPT', sessionId: SESSION, content: 'keep me (sent)', timestamp: 1 });
      state = queueRow(state, SESSION, 'q-1', 'cancel me', 2);
      state = queueRow(state, SESSION, 'q-2', 'keep me (queued)', 3);
      expect(state.get(SESSION)!.timeline).toHaveLength(1); // only the sent-path bubble
      expect(state.get(SESSION)!.queuedMessages).toHaveLength(2);

      state = dispatch(state, { type: 'QUEUED_MESSAGE_REMOVED', sessionId: SESSION, queueId: 'q-1' });

      expect(state.get(SESSION)!.timeline).toHaveLength(1); // untouched
      expect(state.get(SESSION)!.queuedMessages).toEqual([{ queueId: 'q-2', content: 'keep me (queued)', timestamp: 3 }]);
    });

    it('is a no-op when the drain already won the race (TRANSCRIPT_USER_MESSAGE confirmed first)', () => {
      state = queueRow(state, SESSION, 'q-1', 'racer', 1);
      // Confirm arrives first — the drain-side removal (TRANSCRIPT_USER_MESSAGE) already cleared the list entry.
      state = dispatch(state, { type: 'TRANSCRIPT_USER_MESSAGE', sessionId: SESSION, uuid: 'u-1', text: 'racer', timestamp: 2 });
      const before = state.get(SESSION)!;
      expect(before.queuedMessages).toEqual([]);
      expect(before.timeline).toHaveLength(1);

      state = dispatch(state, { type: 'QUEUED_MESSAGE_REMOVED', sessionId: SESSION, queueId: 'q-1' });

      // No-op: same object reference, timeline entry still present and confirmed.
      expect(state.get(SESSION)!).toBe(before);
      expect(state.get(SESSION)!.timeline).toHaveLength(1);
    });

    it('is a no-op for an unknown session id', () => {
      state = queueRow(state, SESSION, 'q-1', 'irrelevant', 1);
      const before = state;
      state = dispatch(state, { type: 'QUEUED_MESSAGE_REMOVED', sessionId: 'ghost-session', queueId: 'q-1' });
      expect(state).toBe(before);
    });
  });

  // Step 3 (2026-08-17, broadened): the session's STARTING context (context
  // transparency — local or cloud, truncated or not).
  describe('SESSION_CONTEXT', () => {
    const record = {
      modelLabel: 'qwen2.5-coder:14b',
      contextWindowTokens: 16384,
      summary: 'Context was trimmed to fit qwen2.5-coder:14b’s window.',
      systemPrompt: 'You are YouCoded…',
      projectInstructions: {
        path: '/repo/CLAUDE.md',
        text: '# CLAUDE.md\n…',
        truncated: true,
        note: '3 of 12 sections kept (headings only)',
      },
      skills: [
        { id: 's1', label: 'theme-builder', path: '/repo/SKILL.md', truncated: true, note: 'body cut' },
        { id: 's2', label: 'chatsearch', path: '/repo/SKILL.md' },
      ],
      tools: ['Read', 'Write', 'Edit'],
      droppedMcpServers: ['docs-index'],
    };

    it('stores the starting-context record on session state', () => {
      state = dispatch(state, { type: 'SESSION_CONTEXT', sessionId: SESSION, context: record });
      expect(state.get(SESSION)!.sessionContext).toEqual(record);
    });

    it('accepts a null context (host has not reported yet)', () => {
      state = dispatch(state, { type: 'SESSION_CONTEXT', sessionId: SESSION, context: null });
      expect(state.get(SESSION)!.sessionContext).toBeNull();
    });

    it('is idempotent — re-firing the identical record returns the same reference', () => {
      state = dispatch(state, { type: 'SESSION_CONTEXT', sessionId: SESSION, context: record });
      const before = state.get(SESSION)!;
      state = dispatch(state, { type: 'SESSION_CONTEXT', sessionId: SESSION, context: record });
      expect(state.get(SESSION)!).toBe(before);
    });

    it('round-trips through the chat serializers', () => {
      state = dispatch(state, { type: 'SESSION_CONTEXT', sessionId: SESSION, context: record });
      const ser = serializeChatState(state);
      const restored = deserializeChatState(ser);
      expect(restored.get(SESSION)!.sessionContext).toEqual(record);
    });

    it('is a no-op for an unknown session id', () => {
      const before = state;
      state = dispatch(state, { type: 'SESSION_CONTEXT', sessionId: 'ghost-session', context: record });
      expect(state).toBe(before);
    });
  });
});

// 2026-09-16 smoothness sweep, A3: per-word work must not grow with the chat.
// Every streamed word used to COPY the set of every uuid the session had ever
// seen (`new Set(session.seenUuids).add(uuid)`), so a 4,000-word reply did
// ~8M copies and the last paragraph lurched. The set is append-only and
// nothing renders it, so the reducer now appends in place — its one documented
// purity exception (see markSeen's WHY). Pinned by identity, not timing.
describe('seen-uuid dedup appends in place', () => {
  const text = (uuid: string, t = 'w'): ChatAction => ({ type: 'TRANSCRIPT_ASSISTANT_TEXT', sessionId: SESSION, uuid, text: t, timestamp: 1 });
  const turnText = (s: ChatState) => {
    const sess = s.get(SESSION)!;
    return [...sess.assistantTurns.values()].flatMap((t) => t.segments).filter((seg) => seg.type === 'text').map((seg: any) => seg.content).join('');
  };

  it('a streamed word keeps the seenUuids Set identity and records the uuid', () => {
    let state = dispatch(initState(), text('u0'));
    const before = state.get(SESSION)!.seenUuids;
    state = dispatch(state, text('u1'));
    expect(state.get(SESSION)!.seenUuids).toBe(before);
    expect(before.has('u1')).toBe(true);
  });

  it('a duplicate uuid is still dropped and leaves the state untouched', () => {
    let state = dispatch(initState(), text('u0', 'a'));
    state = dispatch(state, text('u1', 'b'));
    const before = state;
    state = dispatch(state, text('u1', 'b'));
    expect(state).toBe(before);
    expect(turnText(state)).toBe('ab');
  });

  it('a user message, a skill invocation and a turn end record their uuids the same way', () => {
    let state = dispatch(initState(), { type: 'TRANSCRIPT_USER_MESSAGE', sessionId: SESSION, uuid: 'um1', text: 'hi', timestamp: 1 } as ChatAction);
    const set = state.get(SESSION)!.seenUuids;
    expect(set.has('um1')).toBe(true);
    state = dispatch(state, text('t1'));
    state = dispatch(state, { type: 'TRANSCRIPT_TURN_COMPLETE', sessionId: SESSION, uuid: 'tc1', usage: { input_tokens: 1, output_tokens: 1 } } as unknown as ChatAction);
    expect(state.get(SESSION)!.seenUuids).toBe(set);
    expect(set.has('t1')).toBe(true);
    expect(set.has('tc1')).toBe(true);
  });

  it('a session that started without a set (legacy snapshot) still records uuids', () => {
    let state = initState();
    const bare = { ...state.get(SESSION)!, seenUuids: undefined as unknown as Set<string> };
    state = new Map(state).set(SESSION, bare);
    state = dispatch(state, { type: 'TRANSCRIPT_SKILL_INVOKED', sessionId: SESSION, uuid: 'sk1', skillId: 'x', displayName: 'x', timestamp: 1 } as ChatAction);
    expect(state.get(SESSION)!.seenUuids.has('sk1')).toBe(true);
  });
});

// SESSION_MOVED — another device took over this session's lease. It ONLY ends
// the in-flight turn cleanly (endTurn); it appends no timeline marker. The
// holder destroys the session immediately after, so any appended marker would be
// wiped by SESSION_REMOVE back-to-back and never render. The user-facing
// "this session was taken over on <device>" surface is App.tsx's MovedGate, not
// the timeline. These tests pin that endTurn still runs and NO marker is added.
describe('SESSION_MOVED reducer action', () => {
  let state: ChatState;

  beforeEach(() => {
    state = initState();
  });

  it('mid-turn: clears isThinking, fails running tools with "Turn ended", appends NO marker', () => {
    // Start a turn + emit a tool so there is in-flight state to tear down.
    state = dispatch(state, {
      type: 'TRANSCRIPT_USER_MESSAGE',
      sessionId: SESSION,
      uuid: 'u1',
      text: 'hi',
      timestamp: 1000,
    });
    state = dispatch(state, {
      type: 'TRANSCRIPT_TOOL_USE', timestamp: 1,
      sessionId: SESSION,
      uuid: 'u2',
      toolUseId: 'tool-1',
      toolName: 'Bash',
      toolInput: { command: 'ls' },
    });
    expect(state.get(SESSION)!.isThinking).toBe(true);
    expect(state.get(SESSION)!.toolCalls.get('tool-1')!.status).toBe('running');

    const timelineLenBefore = state.get(SESSION)!.timeline.length;

    state = dispatch(state, {
      type: 'SESSION_MOVED',
      sessionId: SESSION,
      device: 'MacBook Pro',
    });

    const session = state.get(SESSION)!;
    // endTurn() effects
    expect(session.isThinking).toBe(false);
    expect(session.activeTurnToolIds.size).toBe(0);
    expect(session.toolCalls.get('tool-1')!.status).toBe('failed');
    expect(session.toolCalls.get('tool-1')!.error).toBe('Turn ended');
    // Attention resets to 'ok' — this is a clean turn end, NOT a terminal error state.
    expect(session.attentionState).toBe('ok');

    // NO system marker is appended (the Moved Gate is the surface now) and the
    // timeline length is otherwise unchanged.
    const markers = session.timeline.filter((e) => e.kind === 'system-marker');
    expect(markers.length).toBe(0);
    expect(session.timeline.length).toBe(timelineLenBefore);
  });

  it('idle: no marker, no spurious tool changes', () => {
    const before = state.get(SESSION)!;
    expect(before.isThinking).toBe(false);
    expect(before.timeline.length).toBe(0);

    state = dispatch(state, {
      type: 'SESSION_MOVED',
      sessionId: SESSION,
      device: 'Linux Desktop',
    });

    const session = state.get(SESSION)!;
    expect(session.toolCalls.size).toBe(0);
    expect(session.isThinking).toBe(false);
    const markers = session.timeline.filter((e) => e.kind === 'system-marker');
    expect(markers.length).toBe(0);
  });

  it('unknown sessionId: returns state unchanged (no throw)', () => {
    const before = state;
    const after = dispatch(state, {
      type: 'SESSION_MOVED',
      sessionId: 'no-such-session',
      device: 'Phantom',
    });
    expect(after).toBe(before);
  });
});

describe('reducer session totals', () => {
  const SID = 's1';
  const start = (): ChatState => chatReducer(new Map(), { type: 'SESSION_INIT', sessionId: SID });

  const turnComplete = (usage: any, uuid: string) => ({
    type: 'TRANSCRIPT_TURN_COMPLETE' as const,
    sessionId: SID, uuid, timestamp: 1,
    stopReason: 'end_turn', model: 'm', anthropicRequestId: null, usage,
  });

  it('sums usage across turns', () => {
    let s = start();
    s = chatReducer(s, turnComplete({ inputTokens: 100, outputTokens: 10, cacheReadTokens: 0, cacheCreationTokens: 0 }, 'u1'));
    s = chatReducer(s, turnComplete({ inputTokens: 200, outputTokens: 20, cacheReadTokens: 0, cacheCreationTokens: 0 }, 'u2'));
    expect(s.get(SID)!.totals.inputTokens).toBe(300);
    expect(s.get(SID)!.totals.outputTokens).toBe(30);
  });

  it('counts a turn exactly once, even when the watcher re-delivers it', () => {
    // The watcher's re-emit contract and re-dock replay both RE-DELIVER
    // turn-complete ("the reducer absorbs them"), and addTurnUsage is not
    // idempotent. This was latent until 2026-09-03, when the In:/Out:/Cached:
    // chips started reading a Claude Code session's totals — before that
    // nothing displayed them, so a double count was invisible. Re-docking a
    // session would otherwise have inflated every number on the bar.
    let s = start();
    const usage = { inputTokens: 1_000, outputTokens: 90, cacheReadTokens: 800, cacheCreationTokens: 20 };
    s = chatReducer(s, turnComplete(usage, 'dup-1'));
    s = chatReducer(s, turnComplete(usage, 'dup-1'));   // same turn, re-delivered
    s = chatReducer(s, turnComplete(usage, 'dup-1'));   // and again
    expect(s.get(SID)!.totals.inputTokens).toBe(1_000);
    expect(s.get(SID)!.totals.outputTokens).toBe(90);
    expect(s.get(SID)!.totals.cacheReadTokens).toBe(800);
    // A genuinely different turn still adds.
    s = chatReducer(s, turnComplete(usage, 'dup-2'));
    expect(s.get(SID)!.totals.inputTokens).toBe(2_000);
  });

  it('does not count a SUBAGENT turn-complete twice — the subagent-usage event owns that', () => {
    let s = start();
    s = chatReducer(s, {
      ...turnComplete({ inputTokens: 500, outputTokens: 50, cacheReadTokens: 0, cacheCreationTokens: 0 }, 'u3'),
      parentAgentToolUseId: 'parent-tool-1',
      agentId: 'child-1',
    } as any);
    expect(s.get(SID)!.totals.inputTokens).toBe(0);
  });

  it('counts edited lines from a tool result exactly once, even on a duplicate emit', () => {
    let s = start();
    const patch = [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, lines: [' ctx', '-a', '+b', '+c'] }];
    const use = { type: 'TRANSCRIPT_TOOL_USE' as const, sessionId: SID, uuid: 'tu', timestamp: 1, toolUseId: 't1', toolName: 'Edit', toolInput: {} };
    const result = { type: 'TRANSCRIPT_TOOL_RESULT' as const, sessionId: SID, uuid: 'tr', timestamp: 2, toolUseId: 't1', toolName: 'Edit', result: 'ok', isError: false, structuredPatch: patch };
    s = chatReducer(s, use as any);
    s = chatReducer(s, result as any);
    s = chatReducer(s, result as any);   // duplicate delivery (replay overlapping live)
    expect(s.get(SID)!.totals.linesAdded).toBe(2);
    expect(s.get(SID)!.totals.linesRemoved).toBe(1);
  });

  it('counts a SPECIALIST edit — the segment path, not the main tool-call path', () => {
    let s = start();
    const patch = [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 3, lines: ['+x', '+y', '+z'] }];
    s = chatReducer(s, { type: 'TRANSCRIPT_TOOL_USE', sessionId: SID, uuid: 'p1', timestamp: 1, toolUseId: 'task-1', toolName: 'Task', toolInput: {} } as any);
    s = chatReducer(s, { type: 'TRANSCRIPT_TOOL_USE', sessionId: SID, uuid: 'c1', timestamp: 2, toolUseId: 'ct-1', toolName: 'Write', toolInput: {}, parentAgentToolUseId: 'task-1', agentId: 'child-1' } as any);
    s = chatReducer(s, { type: 'TRANSCRIPT_TOOL_RESULT', sessionId: SID, uuid: 'c2', timestamp: 3, toolUseId: 'ct-1', toolName: 'Write', result: 'ok', isError: false, structuredPatch: patch, parentAgentToolUseId: 'task-1', agentId: 'child-1' } as any);
    expect(s.get(SID)!.totals.linesAdded).toBe(3);
  });

  it('counts a SPECIALIST edit exactly once, even on a duplicate emit, as the main timeline does', () => {
    let s = start();
    const patch = [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 3, lines: ['+x', '+y', '+z'] }];
    s = chatReducer(s, { type: 'TRANSCRIPT_TOOL_USE', sessionId: SID, uuid: 'p3', timestamp: 1, toolUseId: 'task-3', toolName: 'Task', toolInput: {} } as any);
    s = chatReducer(s, { type: 'TRANSCRIPT_TOOL_USE', sessionId: SID, uuid: 'c3', timestamp: 2, toolUseId: 'ct-3', toolName: 'Write', toolInput: {}, parentAgentToolUseId: 'task-3', agentId: 'child-1' } as any);
    const result = { type: 'TRANSCRIPT_TOOL_RESULT' as const, sessionId: SID, uuid: 'c4', timestamp: 3, toolUseId: 'ct-3', toolName: 'Write', result: 'ok', isError: false, structuredPatch: patch, parentAgentToolUseId: 'task-3', agentId: 'child-1' };
    s = chatReducer(s, result as any);
    s = chatReducer(s, result as any);   // duplicate delivery (replay overlapping live)
    expect(s.get(SID)!.totals.linesAdded).toBe(3);
  });

  it('main timeline: an orphan tool result — no preceding tool-use for that toolUseId — contributes nothing, even on duplicate delivery', () => {
    let s = start();
    const patch = [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, lines: [' ctx', '-a', '+b', '+c'] }];
    // No TRANSCRIPT_TOOL_USE for 'missing-tool' ever dispatched — this simulates
    // a dropped/malformed tool-use line, which this codebase treats as a real
    // possibility (see the once-only guard comments above the reducer cases).
    const result = { type: 'TRANSCRIPT_TOOL_RESULT' as const, sessionId: SID, uuid: 'tr-orphan', timestamp: 2, toolUseId: 'missing-tool', toolName: 'Edit', result: 'ok', isError: false, structuredPatch: patch };
    s = chatReducer(s, result as any);
    s = chatReducer(s, result as any);   // duplicate delivery
    expect(s.get(SID)!.totals.linesAdded).toBe(0);
    expect(s.get(SID)!.totals.linesRemoved).toBe(0);
  });

  it('specialist: an orphan specialist tool result — no preceding tool-use under the parent — contributes nothing, even on duplicate delivery', () => {
    let s = start();
    const patch = [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 3, lines: ['+x', '+y', '+z'] }];
    // The parent Agent tool-call DOES exist (otherwise applySubagentEvent bails
    // entirely before reaching the patch guard), but no TRANSCRIPT_TOOL_USE ever
    // created a 'ct-orphan' segment under it.
    s = chatReducer(s, { type: 'TRANSCRIPT_TOOL_USE', sessionId: SID, uuid: 'p4', timestamp: 1, toolUseId: 'task-4', toolName: 'Task', toolInput: {} } as any);
    const result = { type: 'TRANSCRIPT_TOOL_RESULT' as const, sessionId: SID, uuid: 'c-orphan', timestamp: 3, toolUseId: 'ct-orphan', toolName: 'Write', result: 'ok', isError: false, structuredPatch: patch, parentAgentToolUseId: 'task-4', agentId: 'child-1' };
    s = chatReducer(s, result as any);
    s = chatReducer(s, result as any);   // duplicate delivery
    expect(s.get(SID)!.totals.linesAdded).toBe(0);
    expect(s.get(SID)!.totals.linesRemoved).toBe(0);
  });

  // Task 17: the two new totals fields, seen through the real reducer.
  // NOTE: there is no reducer path that calls addSubagentUsage yet — a
  // specialist's spend is meant to arrive as its own subagent-usage event
  // (see the WHY block above the addTurnUsage call in chat-reducer.ts), which
  // main does not emit yet. So what the reducer can be held to today is the
  // other half: a parent turn's cost is NEVER specialist spend, and a
  // specialist's own turn-complete still contributes nothing at all.
  it('a parent turn with a cost is not counted as specialist spend', () => {
    let s = start();
    s = chatReducer(s, turnComplete({ inputTokens: 100, outputTokens: 10, costUsd: 0.5 }, 'u10'));
    const totals = s.get(SID)!.totals;
    expect(totals.costUsd).toBeCloseTo(0.5, 10);
    expect(totals.specialistCostUsd).toBe(0);
    expect(totals.specialistRuns).toBe(0);
  });

  it('a SPECIALIST turn-complete adds no cost and no specialist spend — its own event owns that', () => {
    let s = start();
    s = chatReducer(s, {
      ...turnComplete({ inputTokens: 500, outputTokens: 50, costUsd: 0.9 }, 'u11'),
      parentAgentToolUseId: 'parent-tool-2',
      agentId: 'child-2',
    } as any);
    const totals = s.get(SID)!.totals;
    expect(totals.costUsd).toBe(0);
    expect(totals.specialistCostUsd).toBe(0);
  });

  it('carries a free-to-run turn through to the session totals', () => {
    let s = start();
    s = chatReducer(s, turnComplete({ inputTokens: 100, outputTokens: 10, free: true }, 'u12'));
    const totals = s.get(SID)!.totals;
    expect(totals.anyFree).toBe(true);
    expect(totals.anyUnpriced).toBe(false);
    expect(totals.anyPriced).toBe(false);
  });

  it('survives serialization', async () => {
    const { serializeChatState, deserializeChatState } = await import('../src/renderer/state/chat-types');
    let s = start();
    s = chatReducer(s, turnComplete({ inputTokens: 7, outputTokens: 3, cacheReadTokens: 1, cacheCreationTokens: 0 }, 'u9'));
    const back = deserializeChatState(serializeChatState(s));
    expect(back.get(SID)!.totals.inputTokens).toBe(7);
  });

  it('gives a pre-field snapshot empty totals rather than undefined', async () => {
    const { deserializeChatState, createSessionChatState } = await import('../src/renderer/state/chat-types');
    const legacy: any = { sessions: [[SID, { ...createSessionChatState(), toolCalls: [], toolGroups: [], assistantTurns: [], activeTurnToolIds: [], seenUuids: [], totals: undefined }]] };
    const back = deserializeChatState(legacy);
    expect(back.get(SID)!.totals.inputTokens).toBe(0);
  });
});

// A Claude Code ask that ends without a user decision carries WHY
// (hook-relay.ts / EventBridge.kt). Only 'hook-closed' — the hook's far end went
// away while Claude Code's own menu may still be on screen — KEEPS the card.
describe('PERMISSION_EXPIRED keeps or settles the card by reason', () => {
  function withAsk(toolName = 'Bash'): ChatState {
    return dispatch(initState(), { type: 'PERMISSION_REQUEST', sessionId: SESSION, toolName, input: {}, requestId: 'r1' } as ChatAction);
  }
  const expire = (s: ChatState, reason?: 'app-timeout' | 'delivery-failed' | 'hook-closed') =>
    dispatch(s, { type: 'PERMISSION_EXPIRED', sessionId: SESSION, requestId: 'r1', ...(reason ? { reason } : {}) } as ChatAction);
  const card = (s: ChatState, id = 'perm-r1') => s.get(SESSION)!.toolCalls.get(id)!;

  it("'hook-closed' keeps the card waiting: awaiting-approval, expired, no requestId, no error", async () => {
    const { hasPendingInteraction, canRetrySubmit } = await import('../src/renderer/state/pty-input-gate');
    const s = expire(withAsk(), 'hook-closed');
    expect(card(s)).toMatchObject({ status: 'awaiting-approval', expired: true });
    expect(card(s).requestId).toBeUndefined();
    expect(card(s).error).toBeUndefined();
    // Still counts as pending: nothing may be typed into Claude Code's live menu.
    expect(hasPendingInteraction(s.get(SESSION)!)).toBe(true);
    expect(canRetrySubmit(s.get(SESSION)!)).toBe(false);
  });

  it("'app-timeout' fails the card and says YouCoded declined it", () => {
    const t = card(expire(withAsk(), 'app-timeout'));
    expect(t.status).toBe('failed');
    expect(t.expired).toBeUndefined();
    expect(t.error).toMatch(/No answer came in time, so YouCoded declined this request/);
  });

  it("a reason this build does not know ('unroutable' from an older host) settles the card like no reason", () => {
    const s = dispatch(withAsk(), { type: 'PERMISSION_EXPIRED', sessionId: SESSION, requestId: 'r1', reason: 'unroutable' } as unknown as ChatAction);
    expect(card(s)).toMatchObject({ status: 'failed' });
    expect(card(s).expired).toBeUndefined();
  });

  it("no reason (native broker, older client) and 'delivery-failed' settle the card, never keep it", () => {
    for (const reason of [undefined, 'delivery-failed'] as const) {
      const t = card(expire(withAsk(), reason));
      expect(t.status).toBe('failed');
      expect(t.expired).toBeUndefined();
      expect(t.error).toMatch(/closed before an answer reached it/);
    }
  });

  it('the hook dispatcher passes a known reason through and drops an unknown one', () => {
    const evt = (r: unknown) => ({ type: 'PermissionExpired', sessionId: SESSION, payload: { _requestId: 'r1', _reason: r }, timestamp: 0 } as unknown as HookEvent);
    expect(hookEventToAction(evt('hook-closed'))).toMatchObject({ type: 'PERMISSION_EXPIRED', reason: 'hook-closed' });
    expect(hookEventToAction(evt('something-new'))).not.toHaveProperty('reason');
    expect(hookEventToAction(evt(undefined))).not.toHaveProperty('reason');
  });

  it('PERMISSION_CARD_RESOLVED quietly completes a kept card, and leaves a live ask alone', () => {
    const settled = dispatch(expire(withAsk(), 'hook-closed'), { type: 'PERMISSION_CARD_RESOLVED', sessionId: SESSION, toolUseId: 'perm-r1' });
    expect(card(settled)).toMatchObject({ status: 'complete' });
    expect(card(settled).expired).toBeUndefined();
    expect(card(settled).error).toBeUndefined();
    const live = dispatch(withAsk(), { type: 'PERMISSION_CARD_RESOLVED', sessionId: SESSION, toolUseId: 'perm-r1' });
    expect(card(live).status).toBe('awaiting-approval');
  });

  it('a kept card the turn then fails keeps its failure — a late settle cannot erase it', () => {
    let s = expire(withAsk(), 'hook-closed');
    s = dispatch(s, { type: 'SESSION_PROCESS_EXITED', sessionId: SESSION, exitCode: 1 } as ChatAction);
    expect(card(s)).toMatchObject({ status: 'failed' });
    expect(card(s).expired).toBeUndefined();
    const before = card(s).error;
    s = dispatch(s, { type: 'PERMISSION_CARD_RESOLVED', sessionId: SESSION, toolUseId: 'perm-r1' });
    expect(card(s)).toMatchObject({ status: 'failed', error: before });
  });

  it('PERMISSION_CARD_RESOLVED requires awaiting-approval, not just the flag', () => {
    const s = withAsk();
    const toolCalls = new Map(s.get(SESSION)!.toolCalls);
    toolCalls.set('perm-r1', { ...toolCalls.get('perm-r1')!, status: 'failed', error: 'real failure', expired: true });
    const stale = new Map(s); stale.set(SESSION, { ...s.get(SESSION)!, toolCalls });
    const after = dispatch(stale, { type: 'PERMISSION_CARD_RESOLVED', sessionId: SESSION, toolUseId: 'perm-r1' });
    expect(card(after)).toMatchObject({ status: 'failed', error: 'real failure' });
  });

  it('a kept placeholder stays kept when the real tool-use replaces it, and can still be settled', () => {
    let s = expire(withAsk(), 'hook-closed');
    s = dispatch(s, { type: 'TRANSCRIPT_TOOL_USE', timestamp: 1, sessionId: SESSION, uuid: 'u1', toolUseId: 'toolu_1', toolName: 'Bash', toolInput: {} } as ChatAction);
    expect([...s.get(SESSION)!.toolCalls.keys()].filter((k) => k.startsWith('perm-'))).toEqual([]);
    expect(card(s, 'toolu_1')).toMatchObject({ status: 'awaiting-approval', expired: true });
    s = dispatch(s, { type: 'PERMISSION_CARD_RESOLVED', sessionId: SESSION, toolUseId: 'toolu_1' });
    expect(card(s, 'toolu_1').status).toBe('complete');
  });

  it('a re-emitted tool-use does not reset a kept card to running (the send gates must keep holding)', async () => {
    const { hasPendingInteraction } = await import('../src/renderer/state/pty-input-gate');
    let s = expire(withAsk(), 'hook-closed');
    const use = { type: 'TRANSCRIPT_TOOL_USE', timestamp: 1, sessionId: SESSION, uuid: 'u1', toolUseId: 'toolu_1', toolName: 'Bash', toolInput: {} } as ChatAction;
    s = dispatch(dispatch(s, use), use);
    expect(card(s, 'toolu_1')).toMatchObject({ status: 'awaiting-approval', expired: true });
    expect(hasPendingInteraction(s.get(SESSION)!)).toBe(true);
  });

  it("the tool's own result settles a kept card and clears the flag (answered in the terminal)", () => {
    let s = expire(withAsk(), 'hook-closed');
    s = dispatch(s, { type: 'TRANSCRIPT_TOOL_USE', timestamp: 1, sessionId: SESSION, uuid: 'u1', toolUseId: 'toolu_1', toolName: 'Bash', toolInput: {} } as ChatAction);
    const ok = dispatch(s, { type: 'TRANSCRIPT_TOOL_RESULT', sessionId: SESSION, uuid: 'u2', toolUseId: 'toolu_1', result: 'ok', isError: false } as ChatAction);
    expect(card(ok, 'toolu_1')).toMatchObject({ status: 'complete' });
    expect(card(ok, 'toolu_1').expired).toBeUndefined();
    const bad = dispatch(s, { type: 'TRANSCRIPT_TOOL_RESULT', sessionId: SESSION, uuid: 'u3', toolUseId: 'toolu_1', result: 'no', isError: true } as ChatAction);
    expect(card(bad, 'toolu_1').expired).toBeUndefined();
  });

  it('a kept card survives the remote-client snapshot round trip', () => {
    const s = expire(withAsk(), 'hook-closed');
    const back = deserializeChatState(serializeChatState(s));
    expect(back.get(SESSION)!.toolCalls.get('perm-r1')).toMatchObject({ status: 'awaiting-approval', expired: true });
  });
});

// The chat reducer must not copy a session's
// whole Maps (toolCalls, toolGroups, assistantTurns — none of which ever shrink)
// before knowing whether anything will change. These pin the copy-on-write
// contract that replaced it:
//   • a no-op returns the SAME state object (nothing re-renders), and
//   • a change that leaves a Map untouched keeps that Map's identity, while
//   • the change itself still lands, and the PREVIOUS state is never mutated.

const COW = 'cow-session';

function cowInit(): ChatState {
  return chatReducer(new Map(), { type: 'SESSION_INIT', sessionId: COW });
}

const cowToolUse = (toolUseId: string, toolName = 'Bash', toolInput: Record<string, unknown> = { command: toolUseId }): ChatAction => ({
  type: 'TRANSCRIPT_TOOL_USE', sessionId: COW, uuid: `u-${toolUseId}`, toolUseId, toolName, toolInput, timestamp: 1,
} as ChatAction);

const cowPreparing = (toolCallId: string, chars: number, cleared?: boolean): ChatAction => ({
  type: 'NATIVE_TOOL_PREPARING', sessionId: COW, toolCallId, toolName: 'Bash', chars, ...(cleared ? { cleared } : {}),
} as ChatAction);

// Deep snapshot of the parts a copy-on-write bug would corrupt in place.
function cowSnapshot(state: ChatState) {
  const s = state.get(COW)!;
  return JSON.stringify({
    toolCalls: [...s.toolCalls.entries()],
    toolGroups: [...s.toolGroups.entries()],
    assistantTurns: [...s.assistantTurns.entries()],
    timeline: s.timeline,
    active: [...s.activeTurnToolIds],
  });
}

describe('chat reducer copy-on-write', () => {
  it('a second tool joining the open group keeps the assistantTurns Map (the turn did not change)', () => {
    const one = chatReducer(cowInit(), cowToolUse('t1'));
    const before = cowSnapshot(one);
    const two = chatReducer(one, cowToolUse('t2'));
    const a = one.get(COW)!;
    const b = two.get(COW)!;

    expect(b.assistantTurns).toBe(a.assistantTurns);
    expect(b.timeline).toBe(a.timeline);
    // The group DID change: new Map, both ids, same group.
    expect(b.toolGroups).not.toBe(a.toolGroups);
    expect(b.currentGroupId).toBe(a.currentGroupId);
    expect(b.toolGroups.get(b.currentGroupId!)!.toolIds).toEqual(['t1', 't2']);
    expect(b.toolCalls.get('t2')!.status).toBe('running');
    // And the earlier state was not written through.
    expect(cowSnapshot(one)).toBe(before);
  });

  it('a re-emitted tool-use keeps both the toolGroups and assistantTurns Maps', () => {
    const one = chatReducer(chatReducer(cowInit(), cowToolUse('t1')), cowToolUse('t2'));
    const again = chatReducer(one, cowToolUse('t1'));
    expect(again.get(COW)!.toolGroups).toBe(one.get(COW)!.toolGroups);
    expect(again.get(COW)!.assistantTurns).toBe(one.get(COW)!.assistantTurns);
    expect(again.get(COW)!.toolGroups.get(again.get(COW)!.currentGroupId!)!.toolIds).toEqual(['t1', 't2']);
  });

  it('a tool opening a new group in an EXISTING turn copies assistantTurns without mutating the old one', () => {
    let s = chatReducer(cowInit(), {
      type: 'TRANSCRIPT_ASSISTANT_TEXT', sessionId: COW, uuid: 'txt-1', text: 'hi', timestamp: 1,
    } as ChatAction);
    const before = cowSnapshot(s);
    const prev = s;
    s = chatReducer(s, cowToolUse('t1'));
    const turnId = s.get(COW)!.currentTurnId!;
    expect(turnId).toBe(prev.get(COW)!.currentTurnId);
    expect(s.get(COW)!.assistantTurns).not.toBe(prev.get(COW)!.assistantTurns);
    expect(s.get(COW)!.assistantTurns.get(turnId)!.segments.map((x) => x.type)).toEqual(['text', 'tool-group']);
    expect(cowSnapshot(prev)).toBe(before);
  });

  it('NATIVE_TOOL_PREPARING no-ops return the same state object', () => {
    const real = chatReducer(cowInit(), cowToolUse('t1'));
    // Progress tick for a card the real tool-use already superseded.
    expect(chatReducer(real, cowPreparing('t1', 40))).toBe(real);
    // Clear of a card that is not preparing, and of an unknown card.
    expect(chatReducer(real, cowPreparing('t1', 0, true))).toBe(real);
    expect(chatReducer(real, cowPreparing('nope', 0, true))).toBe(real);
  });

  it('NATIVE_TOOL_PREPARING still updates and clears a preparing card without touching the old state', () => {
    const prep = chatReducer(cowInit(), cowPreparing('p1', 5));
    const before = cowSnapshot(prep);
    const ticked = chatReducer(prep, cowPreparing('p1', 50));
    expect(ticked.get(COW)!.toolCalls.get('p1')!.preparingChars).toBe(50);
    const cleared = chatReducer(ticked, cowPreparing('p1', 0, true));
    expect(cleared.get(COW)!.toolCalls.has('p1')).toBe(false);
    expect(cowSnapshot(prep)).toBe(before);
  });

  it('an orphan tool result keeps the toolCalls Map', () => {
    const s = chatReducer(cowInit(), cowToolUse('t1'));
    const out = chatReducer(s, {
      type: 'TRANSCRIPT_TOOL_RESULT', sessionId: COW, uuid: 'r-x', timestamp: 2, toolUseId: 'never-seen', toolName: 'Bash', result: 'ok', isError: false,
    } as ChatAction);
    expect(out.get(COW)!.toolCalls).toBe(s.get(COW)!.toolCalls);
  });

  it('a PERMISSION_REQUEST heartbeat for an ask already awaiting is a same-object no-op', () => {
    let s = chatReducer(cowInit(), cowToolUse('t1', 'Read', { file_path: '/a' }));
    s = chatReducer(s, { type: 'PERMISSION_REQUEST', sessionId: COW, toolName: 'Read', input: { file_path: '/a' }, requestId: 'req-1' } as ChatAction);
    expect(s.get(COW)!.toolCalls.get('t1')!.status).toBe('awaiting-approval');
    expect(chatReducer(s, { type: 'PERMISSION_REQUEST', sessionId: COW, toolName: 'Read', input: { file_path: '/a' }, requestId: 'req-1' } as ChatAction)).toBe(s);
  });
});

describe('a sent message the computer may not have received', () => {
  const sent = (sendId?: string): ChatState => dispatch(initState(), { type: 'USER_PROMPT', sessionId: SESSION, content: 'hello', timestamp: 1, ...(sendId ? { sendId } : {}) } as ChatAction);
  const bubble = (s: ChatState) => s.get(SESSION)!.timeline.find((e) => e.kind === 'user') as any;

  it('carries its id on the bubble, takes a note, changes it and clears it, touching only that bubble', () => {
    let s = dispatch(sent('id1'), { type: 'USER_PROMPT', sessionId: SESSION, content: 'other', timestamp: 2, sendId: 'id2' } as ChatAction);
    expect(bubble(s).sendId).toBe('id1');
    s = dispatch(s, { type: 'SEND_NOTE', sessionId: SESSION, sendId: 'id1', note: 'unsure' });
    expect(bubble(s).sendNote).toBe('unsure');
    expect((s.get(SESSION)!.timeline[1] as any).sendNote).toBeUndefined();
    s = dispatch(s, { type: 'SEND_NOTE', sessionId: SESSION, sendId: 'id1', note: 'not-sent' });
    expect(bubble(s).sendNote).toBe('not-sent');
    s = dispatch(s, { type: 'SEND_NOTE', sessionId: SESSION, sendId: 'id1', note: null });
    expect(bubble(s).sendNote).toBeUndefined();
  });

  it('the same note again, a note for an unknown id and a note for a bubble already confirmed are the very same state back', () => {
    const s = dispatch(sent('id1'), { type: 'SEND_NOTE', sessionId: SESSION, sendId: 'id1', note: 'unsure' });
    expect(dispatch(s, { type: 'SEND_NOTE', sessionId: SESSION, sendId: 'id1', note: 'unsure' })).toBe(s);
    expect(dispatch(s, { type: 'SEND_NOTE', sessionId: SESSION, sendId: 'nobody', note: 'not-sent' })).toBe(s);
    const confirmed = dispatch(s, { type: 'TRANSCRIPT_USER_MESSAGE', sessionId: SESSION, text: 'hello', timestamp: 3, uuid: 'e1' } as ChatAction);
    expect(dispatch(confirmed, { type: 'SEND_NOTE', sessionId: SESSION, sendId: 'id1', note: 'not-sent' })).toBe(confirmed);
  });

  it('discarding removes just that unconfirmed bubble', () => {
    let s = dispatch(sent('id1'), { type: 'USER_PROMPT', sessionId: SESSION, content: 'keep', timestamp: 2, sendId: 'id2' } as ChatAction);
    s = dispatch(s, { type: 'SEND_DISCARD', sessionId: SESSION, sendId: 'id1' });
    expect(s.get(SESSION)!.timeline.map((e: any) => e.message?.content)).toEqual(['keep']);
    expect(dispatch(s, { type: 'SEND_DISCARD', sessionId: SESSION, sendId: 'id1' })).toBe(s);
  });

  it('a message that never arrived stops the spinner it started when nothing else is running, but never a running turn\'s', () => {
    const idle = sent('id1');
    expect(idle.get(SESSION)!.isThinking).toBe(true);                         // the optimistic send put it up
    expect(dispatch(idle, { type: 'SEND_NOTE', sessionId: SESSION, sendId: 'id1', note: 'unsure' }).get(SESSION)!.isThinking).toBe(true);   // not known: left alone
    expect(dispatch(idle, { type: 'SEND_NOTE', sessionId: SESSION, sendId: 'id1', note: 'not-sent' }).get(SESSION)!.isThinking).toBe(false);
    expect(dispatch(idle, { type: 'SEND_DISCARD', sessionId: SESSION, sendId: 'id1' }).get(SESSION)!.isThinking).toBe(false);
    // A turn was already running when this was sent mid-stream: it keeps its spinner.
    let busy = dispatch(initState(), { type: 'TRANSCRIPT_USER_MESSAGE', sessionId: SESSION, text: 'first', timestamp: 1, uuid: 'u0' } as ChatAction);
    busy = dispatch(busy, { type: 'TRANSCRIPT_ASSISTANT_TEXT', sessionId: SESSION, text: 'working', timestamp: 2, uuid: 'a0', turnId: 't1' } as ChatAction);
    busy = dispatch(busy, { type: 'USER_PROMPT', sessionId: SESSION, content: 'more', timestamp: 3, sendId: 'id9' } as ChatAction);
    expect(busy.get(SESSION)!.currentTurnId).toBeTruthy();
    expect(dispatch(busy, { type: 'SEND_NOTE', sessionId: SESSION, sendId: 'id9', note: 'not-sent' }).get(SESSION)!.isThinking).toBe(true);
  });
});

// ---- Interrupts, replay dedup, tool cards, permission identity, queue, silent turns ----
const tu = (toolUseId: string, toolName = 'Bash', toolInput: unknown = { command: 'ls' }, uuid = `u-${toolUseId}`) =>
  ({ type: 'TRANSCRIPT_TOOL_USE', timestamp: 1, sessionId: SESSION, uuid, toolUseId, toolName, toolInput }) as ChatAction;
const perm = (requestId: string, toolName: string, input: unknown) =>
  ({ type: 'PERMISSION_REQUEST', sessionId: SESSION, requestId, toolName, input }) as ChatAction;
const userMsg = (uuid: string, text: string, timestamp = 1) =>
  ({ type: 'TRANSCRIPT_USER_MESSAGE', sessionId: SESSION, uuid, text, timestamp }) as ChatAction;
const toolText = (s: ChatState) =>
  [...s.get(SESSION)!.assistantTurns.values()].flatMap((t) => t.segments).filter((x) => x.type === 'text') as any[];
const userCount = (s: ChatState) => s.get(SESSION)!.timeline.filter((e) => e.kind === 'user').length;
const cardCount = (s: ChatState, id: string) =>
  // Count rendered slots (group.toolIds), not Map entries: a doubled id is a doubled card on screen.
  [...s.get(SESSION)!.toolGroups.values()].flatMap((g) => g.toolIds).filter((x) => x === id).length;
const calls = (s: ChatState) => s.get(SESSION)!.toolCalls;
const question = (s: ChatState, id: string) => ((calls(s).get(id)!.input as any).questions[0].question);

describe('TRANSCRIPT_INTERRUPT', () => {
  function inFlight(): ChatState {
    const session = createSessionChatState();
    session.currentTurnId = 'turn-1';
    session.isThinking = true;
    session.toolCalls.set('tool-1', { toolUseId: 'tool-1', toolName: 'Bash', status: 'running', input: {} } as any);
    session.toolCalls.set('tool-2', { toolUseId: 'tool-2', toolName: 'Edit', status: 'awaiting-approval', input: {} } as any);
    session.activeTurnToolIds.add('tool-1').add('tool-2');
    session.assistantTurns.set('turn-1', { id: 'turn-1', segments: [], timestamp: 1000, stopReason: null, model: null, usage: null, anthropicRequestId: null });
    return new Map([[SESSION, session]]);
  }
  const interrupt = (s: ChatState, sessionId = SESSION) =>
    dispatch(s, { type: 'TRANSCRIPT_INTERRUPT', sessionId, uuid: 'u-1', timestamp: 2000, kind: 'plain' });

  it('stamps the turn interrupted, fails running/awaiting tools, and clears turn-scoped state', () => {
    const session = interrupt(inFlight()).get(SESSION)!;
    expect(session.assistantTurns.get('turn-1')?.stopReason).toBe('interrupted');
    for (const id of ['tool-1', 'tool-2']) {
      expect(session.toolCalls.get(id)?.status).toBe('failed');
      expect((session.toolCalls.get(id) as any).error).toBe('Turn interrupted');
    }
    expect(session.isThinking).toBe(false);
    expect(session.currentTurnId).toBeNull();
    expect(session.activeTurnToolIds.size).toBe(0);
    expect(session.attentionState).toBe('ok');
  });

  it('is safe with no turn in flight, and returns the same state for an unknown session', () => {
    const idle = interrupt(initState()).get(SESSION)!;
    expect(idle.isThinking).toBe(false);
    expect(idle.currentTurnId).toBeNull();
    const state = inFlight();
    expect(interrupt(state, 'no-such-session')).toBe(state);
  });
});

describe('transcript replay dedup', () => {
  // After a renderer reload the replay and the live stream both deliver; the reducer dedups on the JSONL line uuid.
  it('drops a repeated user message and a repeated assistant text with the same uuid', () => {
    let state = dispatch(dispatch(initState(), userMsg('user-uuid-1', 'hello')), userMsg('user-uuid-1', 'hello'));
    expect(userCount(state)).toBe(1);
    const text = { type: 'TRANSCRIPT_ASSISTANT_TEXT', sessionId: SESSION, uuid: 'a1', text: 'the answer', timestamp: 2000 } as ChatAction;
    state = dispatch(dispatch(state, text), text);
    expect(toolText(state)).toHaveLength(1);
  });

  it('keeps two messages with the same text but different uuids ("yes yes yes"): dedup is never content-based', () => {
    const state = dispatch(dispatch(initState(), userMsg('u-a', 'yes')), userMsg('u-b', 'yes', 1001));
    expect(userCount(state)).toBe(2);
  });

  it('merges native streaming deltas (fresh uuid each, shared partId) instead of dropping them', () => {
    let state = dispatch(initState(), { type: 'TRANSCRIPT_ASSISTANT_TEXT', sessionId: SESSION, uuid: 'd1', text: 'Hel', timestamp: 1, partId: 'text-0' });
    state = dispatch(state, { type: 'TRANSCRIPT_ASSISTANT_TEXT', sessionId: SESSION, uuid: 'd2', text: 'lo', timestamp: 2, partId: 'text-0' });
    expect(toolText(state).map((s) => s.content)).toEqual(['Hello']);
  });

  it('confirms a pending optimistic bubble, then drops the replayed duplicate', () => {
    let state = dispatch(initState(), { type: 'USER_PROMPT', sessionId: SESSION, content: 'run it', timestamp: 900 });
    state = dispatch(dispatch(state, userMsg('confirm-uuid', 'run it', 1000)), userMsg('confirm-uuid', 'run it', 1000));
    expect(userCount(state)).toBe(1);
    expect(state.get(SESSION)!.timeline.find((e) => e.kind === 'user')).toMatchObject({ pending: false });
  });
});

describe('tool cards do not duplicate on re-emit', () => {
  // The watcher deliberately re-emits tool-use for a repeated uuid (a rewritten CC line may carry new tool_use
  // blocks), so the reducer absorbs repeats by toolUseId, not uuid — a uuid guard would swallow new tools.
  const ask = tu('toolu_ask_1', 'AskUserQuestion', { questions: [{ question: 'Which?', header: 'Pick', options: [] }] }, 'line-uuid-1');

  it('renders one card for a re-emitted tool_use, also after the turn ended (stale currentGroupId minted a 2nd group)', () => {
    let state = dispatch(dispatch(dispatch(initState(), ask), ask), ask);
    expect(cardCount(state, 'toolu_ask_1')).toBe(1);
    state = dispatch(state, { type: 'TRANSCRIPT_TURN_COMPLETE', sessionId: SESSION, uuid: 'turn-1' } as any);
    state = dispatch(state, ask);
    expect(cardCount(state, 'toolu_ask_1')).toBe(1);
    expect(state.get(SESSION)!.toolGroups.size).toBe(1);
  });

  it('still renders a genuinely new tool that shares the rewritten line uuid', () => {
    const state = dispatch(dispatch(initState(), ask), { ...tu('toolu_bash_2', 'Bash', { command: 'ls' }), uuid: 'line-uuid-1' } as ChatAction);
    expect(cardCount(state, 'toolu_ask_1')).toBe(1);
    expect(cardCount(state, 'toolu_bash_2')).toBe(1);
  });

  it('does not mint a second perm-* placeholder for a re-delivered requestId', () => {
    const p = perm('req-1', 'AskUserQuestion', (ask as any).toolInput);
    const state = dispatch(dispatch(dispatch(initState(), ask), p), p);
    expect(cardCount(state, 'toolu_ask_1')).toBe(1);
    expect([...calls(state).keys()].filter((k) => k.startsWith('perm-'))).toHaveLength(0);
  });
});

describe('a permission ask renders the input it is about', () => {
  // The 2nd AskUserQuestion of a session used to re-display the 1st one's questions: PERMISSION_REQUEST bound to an
  // older same-name card (hook beats the watcher) and never refreshed its input.
  const Q1 = { questions: [{ question: 'Which framework?', header: 'Framework', options: [{ label: 'React' }] }] };
  const Q2 = { questions: [{ question: 'Which database?', header: 'Database', options: [{ label: 'Postgres' }] }] };
  const ASK = 'AskUserQuestion';
  const responded = (requestId: string) => ({ type: 'PERMISSION_RESPONDED', sessionId: SESSION, requestId }) as ChatAction;
  const awaiting = (s: ChatState, requestId: string) =>
    [...calls(s).values()].find((t) => t.requestId === requestId && t.status === 'awaiting-approval');

  it('shows the NEW questions when a later ask binds to an earlier answered ask card', () => {
    let state = dispatch(dispatch(dispatch(initState(), tu('toolu_ask_1', ASK, Q1)), perm('req-1', ASK, Q1)), responded('req-1'));
    state = dispatch(state, perm('req-2', ASK, Q2));
    expect((awaiting(state, 'req-2')!.input as any).questions[0].question).toBe('Which database?');
  });

  it('does not strand an answered perm-* placeholder as a permanent match target', () => {
    // Answering before the watcher delivers tool_use used to leave the placeholder 'running' forever.
    let state = dispatch(dispatch(initState(), perm('req-1', ASK, Q1)), responded('req-1'));
    state = dispatch(state, tu('toolu_ask_1', ASK, Q1));
    state = dispatch(state, { type: 'TRANSCRIPT_TOOL_RESULT', sessionId: SESSION, uuid: 'u2', toolUseId: 'toolu_ask_1', result: 'answered', isError: false } as any);
    expect([...calls(state).entries()].filter(([id, t]) => id.startsWith('perm-') && t.status === 'running')).toHaveLength(0);
  });

  it('does not let a later same-name tool_use steal an answered placeholder', () => {
    let state = dispatch(dispatch(initState(), perm('req-1', ASK, Q1)), responded('req-1'));
    state = dispatch(state, tu('toolu_ask_2', ASK, Q2));
    expect(question(state, 'toolu_ask_2')).toBe('Which database?');
    expect(question(state, 'perm-req-1')).toBe('Which framework?');
  });

  it('does not swap input onto a card of a DIFFERENT tool, nor blank a card when the hook omits tool_input', () => {
    let state = dispatch(dispatch(initState(), tu('toolu_bash_1')), perm('req-1', ASK, Q1));
    expect((calls(state).get('toolu_bash_1')!.input as any).command).toBe('ls');
    state = dispatch(dispatch(initState(), tu('toolu_ask_1', ASK, Q1)), perm('req-2', ASK, {}));
    expect(question(state, 'toolu_ask_1')).toBe('Which framework?');
  });

  it('still prefers the exact-input match over an older same-name card', () => {
    const state = dispatch(dispatch(dispatch(initState(), tu('toolu_ask_1', ASK, Q1)), tu('toolu_ask_2', ASK, Q2)), perm('req-2', ASK, Q2));
    expect(awaiting(state, 'req-2')?.toolUseId).toBe('toolu_ask_2');
    expect(question(state, 'toolu_ask_1')).toBe('Which framework?');
  });

  // Consent bug (2026-08-09): "Allow Bash 1?" was shown while the buttons authorised Read.
  it('does not bind an ask to a running tool with a DIFFERENT name; it gets its own card naming its tool', () => {
    const state = dispatch(dispatch(initState(), tu('toolu_bash_1')), perm('req-read-1', 'Read', { file_path: '/etc/hosts' }));
    const bash = calls(state).get('toolu_bash_1')!;
    expect(bash).toMatchObject({ toolName: 'Bash', status: 'running' });
    expect(bash.requestId).toBeUndefined();
    expect(calls(state).get('perm-req-read-1')).toMatchObject({ toolName: 'Read', status: 'awaiting-approval' });
  });
});

describe('queued messages leave the timeline', () => {
  // A queued native send only touches queuedMessages — never the timeline or turn state — and joins the timeline at
  // the END when TRANSCRIPT_USER_MESSAGE drains it (a frozen enqueue-time position put it above still-streaming content).
  function streaming(): ChatState {
    const session = createSessionChatState();
    Object.assign(session, { currentTurnId: 't1', currentGroupId: 'g1', isThinking: true });
    return new Map([[SESSION, session]]);
  }

  it('a queue snapshot touches neither the timeline nor the live turn', () => {
    const sess = queueRow(streaming(), SESSION, 'q-1', 'next msg', 5).get(SESSION)!;
    expect(sess).toMatchObject({ currentTurnId: 't1', currentGroupId: 'g1', timeline: [] });
    expect(sess.queuedMessages).toEqual([{ queueId: 'q-1', content: 'next msg', timestamp: 5 }]);
  });

  it('a snapshot for an unknown session, and removal of an unknown queueId or session, return the same state', () => {
    const empty: ChatState = new Map();
    expect(queueRow(empty, 'ghost', 'q-1', 'x', 1)).toBe(empty);
    const state = queueRow(initState(), SESSION, 'q-1', 'first', 1);
    expect(dispatch(state, { type: 'QUEUED_MESSAGE_REMOVED', sessionId: SESSION, queueId: 'ghost-id' })).toBe(state);
    expect(dispatch(state, { type: 'QUEUED_MESSAGE_REMOVED', sessionId: 'ghost-session', queueId: 'q-1' })).toBe(state);
  });

  it('a drained queued message with no pending bubble lands at the END mid-stream, and the OLDEST same-content entry is removed', () => {
    let state = queueRow(queueRow(streaming(), SESSION, 'q-1', 'hi', 1), SESSION, 'q-2', 'hi', 2);
    state = dispatch(state, userMsg('u-1', 'hi', 3));
    const sess = state.get(SESSION)!;
    expect(sess.timeline).toHaveLength(1);
    expect(sess.timeline[0]).toMatchObject({ kind: 'user', pending: false });
    expect('queued' in sess.timeline[0]).toBe(false);
    expect(sess.queuedMessages).toEqual([{ queueId: 'q-2', content: 'hi', timestamp: 2 }]);
  });

  it('a sent-path pending bubble is confirmed in place; a queued entry with the same content is still cleaned up', () => {
    let state = dispatch(initState(), { type: 'USER_PROMPT', sessionId: SESSION, content: 'same text', timestamp: 1 });
    state = queueRow(state, SESSION, 'q-1', 'same text', 2);
    state = dispatch(state, userMsg('u-1', 'same text', 3));
    expect(state.get(SESSION)!.timeline).toHaveLength(1);
    expect(state.get(SESSION)!.timeline[0]).toMatchObject({ kind: 'user', pending: false });
    expect(state.get(SESSION)!.queuedMessages).toEqual([]);
  });
});

describe('tool-group collapse', () => {
  // Group membership comes from currentGroupId; text/reasoning reset it on purpose, heartbeats must not.
  const groupOf = (s: ChatState, id: string) => [...s.get(SESSION)!.toolGroups.values()].find((g) => g.toolIds.includes(id))?.id;

  it('tools batched in one step share one group', () => {
    const state = ['t1', 't2', 't3'].reduce((s, id) => dispatch(s, tu(id)), initState());
    expect(groupOf(state, 't1')).toBeDefined();
    expect(groupOf(state, 't1')).toBe(groupOf(state, 't2'));
    expect(groupOf(state, 't2')).toBe(groupOf(state, 't3'));
    expect(state.get(SESSION)!.toolGroups.size).toBe(1);
  });

  it.each([
    ['a reasoning delta', { type: 'TRANSCRIPT_ASSISTANT_REASONING', sessionId: SESSION, uuid: 'r-1', text: 'thinking', timestamp: 1000 }, 2],
    ['a thinking heartbeat', { type: 'TRANSCRIPT_THINKING_HEARTBEAT', sessionId: SESSION }, 1],
    ['a stall-warning heartbeat', { type: 'TRANSCRIPT_THINKING_HEARTBEAT', sessionId: SESSION, stallWarning: { retryInMs: 5000, willRetry: true } }, 1],
  ])('%s between tools yields %i group(s)', (_n, between, groups) => {
    const state = [tu('t1'), between as ChatAction, tu('t2')].reduce(dispatch, initState());
    expect(state.get(SESSION)!.toolGroups.size).toBe(groups);
    expect(groupOf(state, 't1') === groupOf(state, 't2')).toBe(groups === 1);
  });
});

describe('COMPACTION_COMPLETE for a native auto-compaction', () => {
  it('inserts a compact marker without compactionPending (it bypasses the stale-event guard), but a non-auto stale event is ignored', () => {
    const state = initState();
    expect(state.get(SESSION)!.compactionPending).toBeNull();
    const next = dispatch(state, { type: 'COMPACTION_COMPLETE', sessionId: SESSION, markerId: 'auto-marker-1', afterContextTokens: null, auto: true, summary: 'Earlier: user asked X; did Y.' });
    const marker = next.get(SESSION)!.timeline.find((e) => e.kind === 'system-marker') as any;
    expect(marker.marker).toMatchObject({ variant: 'compact', summary: 'Earlier: user asked X; did Y.' });
    expect(dispatch(state, { type: 'COMPACTION_COMPLETE', sessionId: SESSION, markerId: 'stale-marker', afterContextTokens: null })).toBe(state);
  });
});

describe('TRANSCRIPT_REPLAY_COMPLETE reaping', () => {
  const replayDone = (s: ChatState, sessionIdle: boolean, sessionId = SESSION) =>
    dispatch(s, { type: 'TRANSCRIPT_REPLAY_COMPLETE', sessionId, sessionIdle } as ChatAction);

  it('fails a tool left running by an interrupted transcript (not "complete": it may never have run) when the session is idle', () => {
    const state = replayDone(dispatch(initState(), tu('toolu_1', 'Bash', { command: 'sleep 1000' })), true);
    const tool = calls(state).get('toolu_1')!;
    expect(tool.status).toBe('failed');
    expect(tool.error).toMatch(/closed/i);
    expect(state.get(SESSION)!.isThinking).toBe(false);
  });

  it('leaves a completed tool alone, leaves a running tool alone when the session is NOT idle (re-dock mid-turn), and ignores an unknown session', () => {
    let done = dispatch(initState(), tu('toolu_1'));
    done = dispatch(done, { type: 'TRANSCRIPT_TOOL_RESULT', sessionId: SESSION, uuid: 'u-2', toolUseId: 'toolu_1', result: 'a.txt', isError: false } as any);
    expect(calls(replayDone(done, true)).get('toolu_1')!.status).toBe('complete');
    expect(calls(replayDone(dispatch(initState(), tu('toolu_1')), false)).get('toolu_1')!.status).toBe('running');
    const state = initState();
    expect(replayDone(state, true, 'nope')).toBe(state);
  });
});

describe('NATIVE_TOOL_PREPARING', () => {
  const prep = (chars: number, extra: Record<string, unknown> = {}) =>
    ({ type: 'NATIVE_TOOL_PREPARING', sessionId: SESSION, toolCallId: 'c1', toolName: 'Write', chars, ...extra }) as ChatAction;
  const firstGroupId = (s: ChatState) => [...s.get(SESSION)!.toolGroups.values()][0].id;

  it('creates a running+preparing card in a group; later progress changes only the count', () => {
    let state = dispatch(initState(), prep(0));
    const session = state.get(SESSION)!;
    expect(session.toolCalls.get('c1')).toMatchObject({ toolUseId: 'c1', toolName: 'Write', status: 'running', preparing: true, preparingChars: 0, input: {} });
    expect(cardCount(state, 'c1')).toBe(1);
    expect(session.activeTurnToolIds.has('c1')).toBe(true);
    const groupId = firstGroupId(state);
    state = dispatch(dispatch(state, prep(512)), prep(2048));
    expect(calls(state).size).toBe(1);
    expect(calls(state).get('c1')!.preparingChars).toBe(2048);
    expect(cardCount(state, 'c1')).toBe(1);
    expect(firstGroupId(state)).toBe(groupId);
  });

  it('TRANSCRIPT_TOOL_USE with the same id supersedes it IN PLACE (provider id is shared; idempotent group placement)', () => {
    let state = dispatch(initState(), prep(2048));
    const groupId = firstGroupId(state);
    state = dispatch(state, tu('c1', 'Write', { file_path: 'a.ts', content: 'x' }));
    expect(calls(state).get('c1')).toMatchObject({ status: 'running', input: { file_path: 'a.ts', content: 'x' } });
    expect(calls(state).get('c1')!.preparing).toBeUndefined();
    expect(cardCount(state, 'c1')).toBe(1);
    expect(firstGroupId(state)).toBe(groupId);
  });

  it('cleared prunes the card, its emptied group and turn segment; it is a no-op once the id is a real tool card', () => {
    let state = dispatch(initState(), prep(2048));
    const turnId = state.get(SESSION)!.currentTurnId!;
    const cleared = dispatch(state, prep(2048, { cleared: true })).get(SESSION)!;
    expect(cleared.toolCalls.has('c1')).toBe(false);
    expect(cleared.activeTurnToolIds.has('c1')).toBe(false);
    expect(cleared.toolGroups.size).toBe(0);
    expect(cleared.assistantTurns.get(turnId)!.segments).toEqual([]);
    // A retry-clear racing a landed tool-use must not delete a real card whose result is still coming.
    state = dispatch(dispatch(state, tu('c1', 'Write', { file_path: 'a.ts' })), prep(2048, { cleared: true }));
    expect(calls(state).get('c1')!.input).toEqual({ file_path: 'a.ts' });
  });

  it('endTurn DELETES preparing cards (no tool ever ran) but still FAILS real running ones', () => {
    let state = dispatch(dispatch(initState(), prep(2048)), tu('real-1'));
    state = dispatch(state, { type: 'TRANSCRIPT_TURN_COMPLETE', sessionId: SESSION, uuid: 'u-2', timestamp: 2000 } as any);
    expect(calls(state).has('c1')).toBe(false);
    expect(calls(state).get('real-1')!.status).toBe('failed');
  });
});

describe('TRANSCRIPT_TURN_COMPLETE for a fully-silent turn', () => {
  // Turns are minted by content actions, so a contentless turn had nowhere to show its honest stopReason.
  const complete = (over: Record<string, unknown> = {}) =>
    ({ type: 'TRANSCRIPT_TURN_COMPLETE', sessionId: SESSION, uuid: 'u-1', timestamp: 1000, model: null, anthropicRequestId: null, usage: null, stopReason: 'empty_response', ...over }) as any;
  const turns = (s: ChatState) => [...s.get(SESSION)!.assistantTurns.values()];
  const turnRows = (s: ChatState) => s.get(SESSION)!.timeline.filter((e: any) => e.kind === 'assistant-turn');

  it('mints a footer-only turn for an abnormal stopReason, stamped with the EVENT timestamp, and still ends the turn', () => {
    const state = dispatch(initState(), complete({ model: 'stealth/ox-alpha', usage: { inputTokens: 21, outputTokens: 5 }, timestamp: 12345 }));
    const session = state.get(SESSION)!;
    const [turn] = turns(state);
    expect(turns(state)).toHaveLength(1);
    expect(turn).toMatchObject({ segments: [], stopReason: 'empty_response', model: 'stealth/ox-alpha', timestamp: 12345 });
    expect(turn.usage).toMatchObject({ inputTokens: 21, outputTokens: 5 });
    expect(session.timeline.some((e: any) => e.kind === 'assistant-turn' && e.turnId === turn.id)).toBe(true);
    expect(session.currentTurnId).toBeNull();
    expect(session.isThinking).toBe(false);
  });

  it('end_turn with no content creates no ghost turn', () => {
    const state = dispatch(initState(), complete({ stopReason: 'end_turn' }));
    expect(turns(state)).toHaveLength(0);
    expect(state.get(SESSION)!.timeline).toEqual([]);
  });

  it('the mint is idempotent by uuid: replayed turn-completes never add a ghost turn, with or without real content', () => {
    // Replay drops content actions via seenUuids, so currentTurnId is null when the turn-complete re-arrives.
    let state = [complete(), complete(), complete()].reduce(dispatch, initState());
    expect(turns(state)).toHaveLength(1);
    expect(turnRows(state)).toHaveLength(1);

    const text = { type: 'TRANSCRIPT_ASSISTANT_TEXT', sessionId: SESSION, uuid: 'text-1', timestamp: 900, text: 'partial answer' } as ChatAction;
    const maxed = complete({ uuid: 'u-2', stopReason: 'max_tokens' });
    state = [text, maxed, text, maxed].reduce(dispatch, initState());
    expect(turns(state)).toHaveLength(1);
    expect(turnRows(state)).toHaveLength(1);
    expect(turns(state)[0].stopReason).toBe('max_tokens');
  });
});

describe('the "Couldn\'t compact" failure card', () => {
  const kinds = (st: ChatState) => st.get(SESSION)!.timeline.map((e) => e.kind);
  const failed = (st: ChatState) => dispatch(st, { type: 'CONTROL_FAILURE_CARD', sessionId: SESSION, op: 'compact', detail: 'model unavailable' });

  it('sits above a pending message bubble, not under it', () => {
    let st = dispatch(initState(), { type: 'USER_PROMPT', sessionId: SESSION, content: 'hi', timestamp: 1 } as ChatAction);
    st = failed(st);
    expect(kinds(st)).toEqual(['control-failure', 'user']);
  });

  it('is replaced, not doubled, when the same command fails again', () => {
    const st = failed(failed(initState()));
    expect(kinds(st)).toEqual(['control-failure']);
  });

  it('leaves when Try again works', () => {
    const st = dispatch(failed(initState()), { type: 'CONTROL_FAILURE_CLEARED', sessionId: SESSION, op: 'compact' });
    expect(kinds(st)).toEqual([]);
  });

  it('leaves when the chat\'s next turn starts', () => {
    const st = dispatch(failed(initState()), { type: 'USER_PROMPT', sessionId: SESSION, content: 'next', timestamp: 2 } as ChatAction);
    expect(kinds(st)).toEqual(['user']);
  });

  it('survives a fill reset, because the fill brings no copy of it', () => {
    const st = dispatch(failed(initState()), { type: 'SESSION_FILL_RESET', sessionId: SESSION });
    expect(kinds(st)).toEqual(['control-failure']);
  });

  it('is not part of a serialised copy of the chat', () => {
    const copy = serializeChatState(failed(initState())).sessions[0][1];
    expect(copy.timeline).toEqual([]);
  });
});
