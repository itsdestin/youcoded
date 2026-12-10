// @vitest-environment jsdom
/**
 * Pins which buttons the nested SpecialistAskBlock offers (and that an open
 * ask carries no held-ask marker).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup } from '@testing-library/react';
import React from 'react';
import { SpecialistAskBlock } from '../src/renderer/components/specialists/SpecialistAskBlock';
import { ChatProvider } from '../src/renderer/state/chat-context';
import type { SubagentSegment } from '../src/shared/types';

type ToolSegment = Extract<SubagentSegment, { type: 'tool' }>;

beforeEach(() => {
  (window as any).claude = {
    session: { respondToPermission: vi.fn().mockResolvedValue(true) },
    remote: { broadcastAction: vi.fn() },
  };
});

afterEach(cleanup);

function segment(over: Partial<ToolSegment> = {}): ToolSegment {
  return {
    type: 'tool',
    id: 'seg-1',
    toolUseId: 'tu-1',
    toolName: 'Bash',
    input: { command: 'echo hi' },
    status: 'awaiting-approval',
    requestId: 'native-req-1',
    ...over,
  };
}

function renderBlock(segOver: Partial<ToolSegment>) {
  return render(
    <ChatProvider>
      <SpecialistAskBlock segment={segment(segOver)} sessionId="s1" specialistName="Wren" />
    </ChatProvider>,
  );
}

describe('SpecialistAskBlock — buttons', () => {
  it('an open ask shows no held-ask marker — the helper is simply waiting', () => {
    renderBlock({});
    expect(screen.queryByTestId('nested-ask-held')).toBeNull();
  });

  it('a Full Auto risky-command stop offers Deny and no outside-edits button', () => {
    renderBlock({ input: { command: 'git push origin main' }, denyListed: true, permissionMode: 'full-auto' });
    expect(screen.getByRole('button', { name: 'Deny' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Allow outside edits for this session' })).toBeNull();
  });

  it('external (outside-the-folder) ask offers no Always allow', () => {
    renderBlock({ external: true });
    expect(screen.queryByRole('button', { name: /always allow/i })).toBeNull();
  });
});
