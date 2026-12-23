// @vitest-environment jsdom
// The app root must not redraw on every streamed word: the three hooks it uses on the streaming
// session return values whose identity survives text deltas. 40 deltas → 0 renders, and tool steps that
// are not tasks → 0, while a task call and a turn ending still re-render (so the selectors cannot go dead).
import React from 'react';
import { describe, it, expect, afterEach } from 'vitest';
import { render, act, cleanup } from '@testing-library/react';
import { ChatProvider, useChatStore, useSessionIsThinking, type ChatStore } from '../src/renderer/state/chat-context';
import type { ChatAction } from '../src/renderer/state/chat-types';
import { useSessionTasks } from '../src/renderer/hooks/useSessionTasks';
import { usePendingPromptActive } from '../src/renderer/state/startup-dialog-store';
import ToolBody from '../src/renderer/components/tool-views/ToolBody';
import { TRUST_PROMPT_TITLE } from '../src/shared/ink-select-parser';
import type { ToolCallState } from '../src/shared/types';

const SID = 's1';
let renders = 0;

function Probe() {
  renders++;
  useSessionTasks(SID);
  usePendingPromptActive(SID);
  useSessionIsThinking(SID);
  return null;
}

function Harness({ onStore }: { onStore: (s: ChatStore) => void }) {
  onStore(useChatStore());
  return <Probe />;
}

function mount(): ChatStore {
  let store!: ChatStore;
  render(<ChatProvider><Harness onStore={(s) => { store = s; }} /></ChatProvider>);
  act(() => { store.dispatch({ type: 'SESSION_INIT', sessionId: SID }); });
  return store;
}

const text = (i: number): ChatAction => ({ type: 'TRANSCRIPT_ASSISTANT_TEXT', sessionId: SID, uuid: `u${i}`, text: 'word ', timestamp: i } as ChatAction);

afterEach(() => { cleanup(); renders = 0; });

describe('the app root and a streaming reply', () => {
  it('40 streamed words cause 0 re-renders of a component using all three root hooks', () => {
    const store = mount();
    act(() => { store.dispatch(text(0)); }); // creates the turn; the first delta is a structural change
    const before = renders;
    act(() => { for (let i = 1; i <= 40; i++) store.dispatch(text(i)); });
    expect(renders - before).toBe(0);
  });

  it('a task call re-renders (the tasks changed) and another tool call does not', () => {
    const store = mount();
    act(() => { store.dispatch(text(0)); });
    const call = (id: string, toolName: string) => act(() => {
      store.dispatch({ type: 'TRANSCRIPT_TOOL_USE', sessionId: SID, uuid: `uuid-${id}`, toolUseId: id, toolName, toolInput: { command: 'ls', subject: 'One' }, timestamp: 5 } as ChatAction);
    });
    // The first tool call of a turn also flips what the other two hooks read, so measure from the second.
    call('call-0', 'Bash');
    const before = renders;
    call('call-1', 'Bash');
    expect(renders - before).toBe(0);
    call('call-2', 'TaskCreate');
    expect(renders - before).toBe(1);
  });

  it('the turn ending still re-renders (isThinking flipped)', () => {
    const store = mount();
    // A sent message, so the chat really is thinking when the turn ends.
    act(() => { store.dispatch({ type: 'USER_PROMPT', sessionId: SID, content: 'hi', timestamp: 0 } as ChatAction); });
    act(() => { store.dispatch(text(0)); });
    const before = renders;
    act(() => { store.dispatch({ type: 'TRANSCRIPT_TURN_COMPLETE', sessionId: SID } as ChatAction); });
    expect(renders - before).toBe(1);
  });
});

// The pending-prompt selector caches its timeline scan by array identity, so it is run through the real
// store across timeline changes.
describe('the pending-prompt flag and a streaming reply', () => {
  it('flips on when the prompt lands and off when it is answered, and ignores words in between', () => {
    let store!: ChatStore;
    let renders2 = 0;
    let active = false;
    function Gate() { renders2++; active = usePendingPromptActive(SID); return null; }
    function Grab() { store = useChatStore(); return null; }
    render(<ChatProvider><Grab /><Gate /></ChatProvider>);
    act(() => { store.dispatch({ type: 'SESSION_INIT', sessionId: SID }); store.dispatch(text(0)); });
    const before = renders2;
    act(() => { for (let i = 1; i <= 5; i++) store.dispatch(text(i)); });
    expect(renders2 - before).toBe(0);
    expect(active).toBe(false);
    act(() => { store.dispatch({ type: 'SHOW_PROMPT', sessionId: SID, promptId: 'p1', title: TRUST_PROMPT_TITLE, buttons: [{ label: 'Yes', input: '1' }] } as ChatAction); });
    expect(active).toBe(true);
    act(() => { for (let i = 6; i <= 10; i++) store.dispatch(text(i)); });
    expect(active).toBe(true);
    act(() => { store.dispatch({ type: 'COMPLETE_PROMPT', sessionId: SID, promptId: 'p1', selection: 'Yes' } as ChatAction); });
    expect(active).toBe(false);
  });
});

// An expanded tool card's body must not subscribe to the whole session. Nothing above it re-renders on
// a dispatch here, so a Profiler commit count is the body's own.
describe('an expanded tool card and a streaming reply', () => {
  const bash: ToolCallState = {
    id: 'x', toolUseId: 'toolu_1', toolName: 'Bash', status: 'complete',
    input: { command: 'ls', description: 'List files' }, response: 'a\nb\n',
  } as ToolCallState;

  it('40 streamed words cause 0 re-renders of the body', () => {
    let store!: ChatStore;
    let commits = 0;
    function Grab() { store = useChatStore(); return null; }
    render(
      <ChatProvider>
        <Grab />
        <React.Profiler id="body" onRender={() => { commits++; }}>
          <ToolBody tool={bash} sessionId={SID} />
        </React.Profiler>
      </ChatProvider>,
    );
    act(() => { store.dispatch({ type: 'SESSION_INIT', sessionId: SID }); store.dispatch(text(0)); });
    const before = commits;
    act(() => { for (let i = 1; i <= 40; i++) store.dispatch(text(i)); });
    expect(commits - before).toBe(0);
  });

  it('a tool event still re-renders the body (the task map may have changed)', () => {
    let store!: ChatStore;
    let commits = 0;
    function Grab() { store = useChatStore(); return null; }
    render(
      <ChatProvider>
        <Grab />
        <React.Profiler id="body" onRender={() => { commits++; }}>
          <ToolBody tool={bash} sessionId={SID} />
        </React.Profiler>
      </ChatProvider>,
    );
    act(() => { store.dispatch({ type: 'SESSION_INIT', sessionId: SID }); store.dispatch(text(0)); });
    const before = commits;
    act(() => {
      store.dispatch({ type: 'TRANSCRIPT_TOOL_USE', sessionId: SID, uuid: 'uuid-call-2', toolUseId: 'call-2', toolName: 'Bash', toolInput: { command: 'ls' }, timestamp: 6 } as ChatAction);
    });
    expect(commits - before).toBe(1);
  });
});
