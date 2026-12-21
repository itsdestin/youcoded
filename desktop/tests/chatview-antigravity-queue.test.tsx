// @vitest-environment jsdom
// ChatView's queue strip, rendered for an Antigravity chat (its waiting rows are renderer-local; no queue controls). Scaffolding mirrors
// chatview-empty-response-gate.test.tsx.
import React from 'react';
import { describe, it, expect, vi } from 'vitest';
import { render, cleanup } from '@testing-library/react';


function emptySessionState() {
  return {
    timeline: [] as any[],
    queuedMessages: [] as any[],
    toolCalls: new Map(),
    toolGroups: new Map(),
    assistantTurns: new Map(),
    activeTurnToolIds: new Set(),
    isThinking: false,
    promptProcessing: null,
    attentionState: 'ok',
    errorMessage: null,
    stallWarning: null,
    lastActivityAt: 0,
    lastOutputAt: 0,
    modelState: 'idle',
    modelInfo: null,
    modelLoadedBytes: 0,
    modelEverResident: false,
  };
}

const mocks = vi.hoisted(() => ({ state: {} as any }));

vi.mock('../src/renderer/state/chat-context', () => ({
  useChatState: () => mocks.state,
  useChatDispatch: () => vi.fn(),
}));

vi.mock('../src/renderer/state/ArtifactContext', () => {
  // ChatView reads the artifact store through narrow selectors (perf, 2026-09-23).
  const state = { drawerOpenBySession: {}, drawerExpanded: false };
  return {
    useArtifactSelector: (select: (s: any) => unknown) => select(state),
    useArtifactDispatch: () => vi.fn(),
  };
});

if (typeof (globalThis as any).IntersectionObserver === 'undefined') {
  (globalThis as any).IntersectionObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() { return []; }
  };
}


import ChatView from '../src/renderer/components/ChatView';

const waiting = [{ queueId: 'agy-1', content: 'steer this way', timestamp: 1, status: 'waiting' }];
const mount = (provider: string) => {
  mocks.state = { ...emptySessionState(), queuedMessages: waiting };
  const handlers = { onCancelQueued: vi.fn(), onEditQueued: vi.fn(), onSendQueuedNow: vi.fn() };
  const view = render(<ChatView sessionId="s1" visible={true} sessionActive={true} provider={provider as any} {...handlers} />);
  return { view, handlers };
};

describe('ChatView queue strip for an Antigravity chat', () => {
  it('shows the waiting row but none of the Cancel / Edit / Send now controls (agy has no queue to act on)', () => {
    const { view } = mount('antigravity');
    expect(view.getByText('steer this way')).toBeTruthy();
    expect(view.queryByRole('button', { name: /Interrupt and send now|Resume queue and send now/ })).toBeNull();
    expect(view.queryByRole('button', { name: /cancel|remove|edit/i })).toBeNull();
  });
  it('a Claude Code chat still offers its queue controls', () => {
    cleanup();
    const { view } = mount('claude');
    expect(view.getByRole('button', { name: 'Interrupt and send now' })).toBeTruthy();
  });
});
