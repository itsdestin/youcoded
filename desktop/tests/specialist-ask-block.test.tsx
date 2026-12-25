// @vitest-environment jsdom
/** The nested SpecialistAskBlock's copy: the external-ask explainer, and no "waited, then carried on" line. */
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

describe('SpecialistAskBlock — copy', () => {
  it('an open ask shows no waited/carried-on line — the helper is simply waiting', () => {
    const { container } = renderBlock({});
    expect(container.textContent).not.toMatch(/waited|carried on|follow-up/i);
    expect(screen.queryByTestId('nested-ask-held')).toBeNull();
  });

  it('says when a command runs outside the sandbox or in the background', () => {
    renderBlock({ input: { command: 'npm test', run_in_background: true, dangerouslyDisableSandbox: true } });
    expect(screen.getByText('It keeps running in the background. It runs outside the sandbox.')).toBeTruthy();
  });

  it.each(['doom_loop', 'max_steps'])('%s: No answers at once, because nothing would read a note', (toolName) => {
    renderBlock({ toolName, input: {} });
    fireEvent.click(screen.getByRole('button', { name: 'No' }));
    expect((window as any).claude.session.respondToPermission).toHaveBeenCalledWith('native-req-1', { decision: { behavior: 'deny' } });
  });

  it('names the specialist and why Full Auto stopped a risky command in the nested card', () => {
    renderBlock({ input: { command: 'git push origin main' }, denyListed: true, permissionMode: 'full-auto' });
    expect(screen.getByText('Stopped before pushing code')).toBeTruthy();
    expect(screen.getByText('Wren requested this.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'No' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Allow for this session' })).toBeNull();
  });

  it('caps the compact permission panel at the popup card width', () => {
    render(
      <ChatProvider>
        <SpecialistAskBlock
          segment={segment({ input: { command: 'sudo systemctl restart nginx' }, denyListed: true, permissionMode: 'full-auto' })}
          sessionId="s1"
          specialistName="Wren"
          compact
          leading={<span>Wren wants to run a command</span>}
        />
      </ChatProvider>,
    );
    // jsdom has no layout; pin the width constraint on the real flex item.
    // Browser screenshots verify the resulting wrapping with the real stylesheet.
    const panel = screen.getByRole('button', { name: 'Yes' }).closest('.shrink-0');
    expect(panel).not.toBeNull();
    expect(panel!.classList.contains('max-w-full')).toBe(true);
    expect(panel!.textContent).toContain('This runs with full control of your computer.');
  });

  it('external (outside-the-folder) ask says the helper has to ask every time — and offers no Always allow', () => {
    renderBlock({ external: true });
    expect(screen.getByText(/outside the project folder/i).textContent).toBe(
      'This is outside the project folder, so Wren has to ask every time.',
    );
    // The copy does not mention "Always allow", so this is what pins that the button is absent.
    expect(screen.queryByRole('button', { name: /always allow/i })).toBeNull();
  });
});
