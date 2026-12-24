// @vitest-environment jsdom
// Keyboard and screen-reader use of a chat: what gets spoken, what the answer buttons are called, and where focus
// goes after an answer.
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { ChatAnnouncer } from '../src/renderer/components/ChatAnnouncer';
import { ApprovalGroup } from '../src/renderer/components/tool-card/ApprovalGroup';
import type { AssistantTurn } from '../src/renderer/state/chat-types';
import type { ToolCallState } from '../src/shared/types';

afterEach(() => { cleanup(); vi.useRealTimers(); document.body.innerHTML = ''; });

const write = { toolUseId: 't1', requestId: 'r1', toolName: 'Write', input: { file_path: '/a/notes.md' }, status: 'awaiting-approval' } as unknown as ToolCallState;
const turns = new Map([['t', { id: 't', segments: [{ type: 'text', content: 'Done.' }] } as unknown as AssistantTurn]]);
const spoken = () => ['reply', 'ask'].map((k) => document.querySelector(`[data-announce="${k}"]`)!.textContent);

describe('ChatAnnouncer', () => {
  it('names the arrow keys only where they answer the card', () => {
    const silent = [{ ...write, toolName: 'ExitPlanMode' }, { ...write, specialist: { title: 'Wren' } }, { ...write, expired: true }];
    for (const ask of silent as unknown as ToolCallState[]) {
      render(<ChatAnnouncer visible asks={[ask]} thinking={false} turnId={null} turns={turns} />);
      expect(spoken()[1]).toMatch(/^Approval needed:/);
      expect(spoken()[1]).not.toContain('arrows');
      cleanup();
    }
  });

  it('says a question is waiting, naming the action, and says a reply arrived only once the turn ends', () => {
    const view = (p: Partial<React.ComponentProps<typeof ChatAnnouncer>>) => (
      <ChatAnnouncer visible asks={[]} thinking={false} turnId={null} turns={turns} {...p} />
    );
    const r = render(view({}));
    expect(spoken()).toEqual(['', '']);
    r.rerender(view({ thinking: true, turnId: 't' }));
    r.rerender(view({ thinking: true, turnId: 't', asks: [write] }));
    expect(spoken()).toEqual(['', 'Approval needed: Creating a file notes.md. Use left and right arrows to choose, then Enter']);
    r.rerender(view({ thinking: true, turnId: 't' }));
    r.rerender(view({}));
    expect(spoken()).toEqual(['Assistant replied', '']);
  });

  it('does not repeat an old reply when the chat is left and opened again', () => {
    const view = (thinking: boolean, visible = true) => <ChatAnnouncer visible={visible} asks={[]} thinking={thinking} turnId={thinking ? 't' : null} turns={turns} />;
    const r = render(view(true));
    r.rerender(view(false));
    expect(spoken()[0]).toBe('Assistant replied');
    r.rerender(view(false, false));
    r.rerender(view(false));
    expect(spoken()[0]).toBe('');
    // One that finished while the chat was away is still said on arrival.
    r.rerender(view(true, false));
    r.rerender(view(false, false));
    r.rerender(view(false));
    expect(spoken()[0]).toBe('Assistant replied');
  });

  it('says nothing for a chat that is not on screen, or one opened with its reply already there', () => {
    const r = render(<ChatAnnouncer visible asks={[]} thinking={false} turnId="t" turns={turns} />);
    expect(spoken()).toEqual(['', '']);
    r.rerender(<ChatAnnouncer visible={false} asks={[write]} thinking={false} turnId={null} turns={turns} />);
    expect(spoken()).toEqual(['', '']);
  });
});

describe('ChatAnnouncer key hints', () => {
  const show = (ask: unknown) => render(<ChatAnnouncer sessionId="s" visible asks={[ask as ToolCallState]} thinking={false} turnId={null} turns={turns} />);
  const question = { ...write, toolName: 'AskUserQuestion', input: { questions: [{ question: 'Which one?', options: [{ label: 'A' }] }] } };

  it('names the keys that answer a question card, and none once it cannot be answered', () => {
    show(question);
    expect(spoken()[1]).toBe('The assistant is asking: Which one?. Use up and down arrows to choose, Enter to select, Control Enter to send');
    cleanup();
    show({ ...question, expired: true });
    expect(spoken()[1]).not.toContain('arrows');
  });

  it('does not name the arrows for a helper hire that offers only No', async () => {
    const tiers = vi.fn(async () => ({ budget: null, frontier: null }));
    (window as any).claude = { specialists: { getDelegatedModels: tiers, list: async () => ({ definitions: [] }) } };
    const hire = { ...write, toolName: 'Task', input: { agent: 'explore', model: 'budget' }, automaticModels: { budget: false, frontier: false } };
    show(hire);
    await act(async () => { await Promise.resolve(); });
    expect(tiers).toHaveBeenCalled();
    expect(spoken()[1]).toMatch(/^Approval needed:/);
    expect(spoken()[1]).not.toContain('arrows');
    delete (window as any).claude;
  });
});

describe('ApprovalGroup', () => {
  function Card({ open }: { open: boolean }) {
    return <>
      <textarea className="input-bar-textarea" data-chat="s" aria-label="Message" />
      {open && <ApprovalGroup label="Approval needed: Creating a file notes.md" sessionId="s"><button>Yes</button></ApprovalGroup>}
    </>;
  }

  it('names the question its buttons answer', () => {
    render(<Card open />);
    expect(screen.getByRole('group', { name: 'Approval needed: Creating a file notes.md' })).toContainElement(screen.getByRole('button', { name: 'Yes' }));
  });

  it('returns focus to the message box after a keyboard answer, not after a tap', async () => {
    vi.useFakeTimers();
    for (const [detail, expected] of [[0, true], [1, false]] as const) {
      const r = render(<Card open />);
      screen.getByRole('button', { name: 'Yes' }).focus();
      fireEvent.click(screen.getByRole('button', { name: 'Yes' }), { detail });
      r.rerender(<Card open={false} />);
      await act(async () => { vi.runAllTimers(); });
      expect(document.activeElement === screen.getByRole('textbox')).toBe(expected);
      r.unmount();
    }
  });
});
