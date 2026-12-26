// @vitest-environment jsdom
/**
 * Pins which buttons the nested SpecialistAskBlock offers (and that an open
 * ask carries no held-ask marker).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent, render, screen, cleanup } from '@testing-library/react';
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

  it('says when a command runs outside the sandbox or in the background', () => {
    renderBlock({ input: { command: 'npm test', run_in_background: true, dangerouslyDisableSandbox: true } });
    expect(screen.getByText(/in the background/).textContent).toContain('outside the sandbox');
  });

  it.each(['doom_loop', 'max_steps'])('%s: No answers at once, because nothing would read a note', (toolName) => {
    renderBlock({ toolName, input: {} });
    fireEvent.click(screen.getByRole('button', { name: 'No' }));
    expect((window as any).claude.session.respondToPermission).toHaveBeenCalledWith('native-req-1', { decision: { behavior: 'deny' } });
  });

  it('a Full Auto risky-command stop names what stopped it and who asked, and offers No but no standing grant', () => {
    renderBlock({ input: { command: 'git push origin main' }, denyListed: true, permissionMode: 'full-auto' });
    expect(screen.getByText(/before pushing code/)).toBeTruthy();
    expect(screen.getByText('Wren requested this.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'No' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Allow for this session' })).toBeNull();
  });

  it('an admin command says it runs with full control, in the compact card too', () => {
    render(
      <ChatProvider>
        <SpecialistAskBlock
          segment={segment({ input: { command: 'sudo systemctl restart nginx' }, denyListed: true, permissionMode: 'full-auto' })}
          sessionId="s1"
          specialistName="Wren"
          compact
        />
      </ChatProvider>,
    );
    expect(screen.getByText(/full control of your/)).toBeTruthy();
  });

  it('external (outside-the-folder) ask offers no Always allow', () => {
    renderBlock({ external: true });
    expect(screen.queryByRole('button', { name: /always allow/i })).toBeNull();
  });
});
