// @vitest-environment jsdom
// While the computer running a watched chat cannot be heard, nothing in the view looks as if it is still going; when it fills the view again, what is true shows.
import React from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import BrailleSpinner, { StillContext } from '../src/renderer/components/BrailleSpinner';
import { useStreamingGate } from '../src/renderer/hooks/useStreamingGate';
import { ChatProvider, useChatDispatch, useSessionSelector } from '../src/renderer/state/chat-context';
import { applyWatchState, resetWatchStates, useWatchQuiet } from '../src/renderer/state/watch-state';

const SID = 'watched';
const thinking = (s: { isThinking: boolean }) => s.isThinking;
const watch = (state: string) => act(() => { applyWatchState({ sessionId: SID, hostDevice: 'laptop', version: 'ab', state }); });
let seen = { stop: false, thinking: false };
let dispatch: ReturnType<typeof useChatDispatch>;
function Probe(): React.JSX.Element {
  dispatch = useChatDispatch();
  seen = { stop: useStreamingGate(SID), thinking: useSessionSelector(SID, thinking, false) };
  return <StillContext.Provider value={useWatchQuiet(SID)}><BrailleSpinner /></StillContext.Provider>;
}

afterEach(() => { cleanup(); resetWatchStates(); });

describe('a watched chat in mid-reply', () => {
  it.each(['host-offline', 'gone', 'not-hosted'])('shows no spinner or Stop once its computer is %s, until it answers again', (away) => {
    const view = render(<ChatProvider><Probe /></ChatProvider>);
    act(() => { dispatch({ type: 'SESSION_INIT', sessionId: SID }); dispatch({ type: 'USER_PROMPT', sessionId: SID, content: 'hi', timestamp: 1 }); });
    watch('live');
    const spins = () => !!view.container.querySelector('.braille-spinner');
    expect([seen.stop, seen.thinking, spins()]).toEqual([true, true, true]);
    watch(away);
    expect([seen.stop, seen.thinking, spins()]).toEqual([false, false, false]);
    watch('connecting');   // (asking again is not an answer)
    expect([seen.stop, seen.thinking, spins()]).toEqual([false, false, false]);
    watch('live');
    expect([seen.stop, seen.thinking, spins()]).toEqual([true, true, true]);
  });
});
