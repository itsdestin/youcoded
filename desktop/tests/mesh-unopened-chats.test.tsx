// @vitest-environment jsdom
// A chat that could not start at launch keeps its tab, in its place, until it starts or the person closes it.
import { describe, it, expect, vi, afterEach } from 'vitest';
import React from 'react';
import { renderHook, act, cleanup } from '@testing-library/react';
import { ChatProvider } from '../src/renderer/state/chat-context';
import { useSessionRegistry } from '../src/renderer/hooks/useSessionRegistry';
import { forgetUnopened, useUnopenedChats } from '../src/renderer/hooks/use-unopened-chats';
import { arriving } from '../src/renderer/state/session-registry';

afterEach(cleanup);
const chat = (id: string) => arriving({ id, name: id, cwd: '/w', provider: 'native' } as never, { started: true });

describe('a chat that could not start at launch', () => {
  it('gets a tab in its place with the failed resume’s sentence, and loses it once the chat starts', async () => {
    const forgetReopen = vi.fn(async () => ({ ok: true }));
    (window as any).claude = { session: { forgetReopen, reopenList: async () => [{ id: 'c2', skipPermissions: false, provider: 'native', name: 'Middle', cwd: '/w', projectSlug: '-w', place: 1, error: 'model gone' }] } };
    const select = vi.fn();
    const hook = renderHook(({ ready }) => {
      const [state, registry] = useSessionRegistry();
      useUnopenedChats({ ready, sessions: state.sessions, registry, select, remove: (id) => registry.dispatch({ type: 'remove', id }) });
      return { state, registry };
    }, { wrapper: ChatProvider as React.FC<{ children: React.ReactNode }>, initialProps: { ready: false } });
    act(() => hook.result.current.registry.dispatch({ type: 'add', arriving: [chat('c1'), chat('c3')] }));
    await act(async () => { hook.rerender({ ready: true }); });

    const { state } = hook.result.current;
    expect(state.sessions.map((s) => s.id)).toEqual(['c1', 'unopened:c2', 'c3']);
    const info = state.ended.get('unopened:c2')!;
    expect(info.failed).toContain('model gone');
    expect(info.resume).toEqual({ claudeSessionId: 'c2', projectSlug: '-w', projectPath: '/w' });
    forgetUnopened(info);
    expect(forgetReopen).toHaveBeenCalledWith(['c2']);

    await act(async () => hook.result.current.registry.dispatch({ type: 'add', arriving: [chat('c2')] }));
    expect(hook.result.current.state.sessions.map((s) => s.id)).toEqual(['c1', 'c3', 'c2']);
  });
});

describe('a chat that could not start at launch and has been on another device', () => {
  it('loses its placeholder when it starts from a newer file of the same chat', async () => {
    (window as any).claude = { session: { reopenList: async () => [{ id: 'own', skipPermissions: false, provider: 'claude', name: 'Back', cwd: '/w', projectSlug: '-w', place: 0 }] } };
    const hook = renderHook(() => {
      const [state, registry] = useSessionRegistry();
      useUnopenedChats({ ready: true, sessions: state.sessions, registry, select: () => {}, remove: (id) => registry.dispatch({ type: 'remove', id }) });
      return { state, registry };
    }, { wrapper: ChatProvider as React.FC<{ children: React.ReactNode }> });
    await act(async () => {});
    expect(hook.result.current.state.sessions.map((s) => s.id)).toEqual(['unopened:own']);
    await act(async () => hook.result.current.registry.dispatch({ type: 'add', arriving: [arriving({ id: 't1', name: 'Back', cwd: '/w', provider: 'claude', resumeSessionId: 'now-file', chatId: 'claude-code:own' } as never, { started: true })] }));
    expect(hook.result.current.state.sessions.map((s) => s.id)).toEqual(['t1']);
  });
});
