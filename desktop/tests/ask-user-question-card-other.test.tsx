// @vitest-environment jsdom
// The question form, one question a page. Words typed with nothing picked are the answer; beside a single pick they
// are a note sent as `notes[question]`; beside several they join the list.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent } from '@testing-library/react';
import ToolCard from '../src/renderer/components/ToolCard';
import { ChatProvider } from '../src/renderer/state/chat-context';
import type { ToolCallState } from '../src/shared/types';

let respond: ReturnType<typeof vi.fn>;
beforeEach(() => {
  respond = vi.fn().mockResolvedValue(true);
  (window as any).claude = { session: { respondToPermission: respond }, remote: { broadcastAction: vi.fn() } };
});
afterEach(cleanup);

const askTool = (multiSelect = false): ToolCallState => ({
  toolUseId: 'tool-q',
  toolName: 'AskUserQuestion',
  input: { questions: [{ question: 'Which color?', header: 'Color', multiSelect, options: [{ label: 'Blue' }, { label: 'Red' }] }] },
  status: 'awaiting-approval',
  requestId: 'native-q1',
} as ToolCallState);

const renderCard = (tool: ToolCallState) =>
  render(<ChatProvider><ToolCard tool={tool} sessionId="s1" /></ChatProvider>);

const submit = () => screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement;
const next = () => screen.getByRole('button', { name: 'Next' }) as HTMLButtonElement;
const back = () => screen.getByRole('button', { name: 'Back' });
const option = (name: RegExp, role = 'radio') => screen.getByRole(role, { name });
const on = (el: HTMLElement) => el.getAttribute('aria-checked') === 'true';
const box = () => screen.getByRole('textbox') as HTMLTextAreaElement;
const type = (value: string) => fireEvent.change(box(), { target: { value } });
const sentInput = () => respond.mock.calls[0][1].decision.updatedInput;
const two = (requestId: string, question = 'Same?'): ToolCallState => ({
  ...askTool(), requestId,
  input: { questions: [
    { question, header: 'One', multiSelect: false, options: [{ label: 'Blue' }, { label: 'Red' }] },
    { question, header: 'Two', multiSelect: false, options: [{ label: 'Green' }, { label: 'Yellow' }] },
  ] },
});

describe('AskUserQuestion card', () => {
  it('keeps duplicate-worded native choices and notes independent through keyboard, Back and Send', async () => {
    renderCard(two('native-q1'));
    expect(next().disabled).toBe(true);
    fireEvent.click(option(/^Blue/));
    type('lighter shade');
    fireEvent.click(next());
    // The keyboard answers the page on show, never the one before.
    fireEvent.keyDown(window, { key: 'ArrowDown' });
    fireEvent.keyDown(window, { key: 'ArrowUp' });
    (document.activeElement as HTMLElement).blur();
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(on(option(/^Green/))).toBe(true);
    expect(box().value).toBe('');
    fireEvent.click(option(/^Green/)); // taken back, so the typed words are the answer
    expect(submit().disabled).toBe(true);
    type('teal trim');
    fireEvent.click(back());
    expect(on(option(/^Blue/))).toBe(true);
    expect(box().value).toBe('lighter shade');
    fireEvent.click(next());
    expect(box().value).toBe('teal trim');
    fireEvent.click(submit());
    await vi.waitFor(() => expect(respond).toHaveBeenCalledTimes(1));
    expect(sentInput().orderedAnswers).toEqual([{ answer: 'Blue', note: 'lighter shade' }, { answer: 'teal trim' }]);
  });

  it('turning the page puts the keyboard on its first choice, never on nothing', () => {
    renderCard(two('native-q1'));
    expect(document.activeElement).toBe(document.body); // appearing takes no focus
    fireEvent.click(option(/^Blue/));
    fireEvent.click(next());
    expect(document.activeElement).toBe(option(/^Green/));
    expect(on(option(/^Green/))).toBe(false);
    fireEvent.click(back());
    expect(document.activeElement).toBe(option(/^Blue/));
  });

  it('every page is reachable, and nothing can be sent from a page before the last', async () => {
    const tool = askTool();
    tool.input = { questions: ['a', 'b', 'c', 'd'].map((q) => ({ question: `Question ${q}?`, header: q, multiSelect: false, options: [{ label: `${q}1` }, { label: `${q}2` }] })) };
    renderCard(tool);
    for (const [i, q] of ['a', 'b', 'c', 'd'].entries()) {
      expect(screen.getByText(`Question ${q}?`)).toBeTruthy();
      expect(screen.getByText(`${i + 1} of 4`)).toBeTruthy();
      expect(screen.queryByRole('button', { name: 'Send' }) !== null).toBe(i === 3);
      fireEvent.click(option(new RegExp(`^${q}2`)));
      fireEvent.click(i === 3 ? submit() : next());
    }
    await vi.waitFor(() => expect(respond).toHaveBeenCalledTimes(1));
    expect(sentInput().answers).toEqual({ 'Question a?': 'a2', 'Question b?': 'b2', 'Question c?': 'c2', 'Question d?': 'd2' });
  });

  it('resets answers when the same tool card receives a new pending request ID', () => {
    const tool = askTool();
    const mounted = renderCard(tool);
    fireEvent.click(option(/^Blue/));
    expect(submit().disabled).toBe(false);
    mounted.rerender(<ChatProvider><ToolCard tool={{ ...tool, requestId: 'native-q2' }} sessionId="s1" /></ChatProvider>);
    expect(submit().disabled).toBe(true);
    expect(on(option(/^Blue/))).toBe(false);
  });

  it('preserves legacy wording-keyed CC duplicate choices and submission without ordered answers', async () => {
    const tool = two('cc-question-duplicate');
    renderCard(tool);
    fireEvent.click(option(/^Blue/));
    type('shared note');
    fireEvent.click(next());
    // Claude Code keys by wording: the second pick replaces the first in the one legacy payload key.
    expect(box().value).toBe('shared note');
    fireEvent.click(option(/^Green/));
    fireEvent.click(back());
    expect(on(option(/^Blue/))).toBe(false);
    fireEvent.click(next());
    expect(on(option(/^Green/))).toBe(true);
    fireEvent.click(submit());
    await vi.waitFor(() => expect(respond).toHaveBeenCalledTimes(1));
    expect(sentInput()).toEqual({ questions: tool.input.questions, answers: { 'Same?': 'Green' },
      notes: { 'Same?': 'shared note' }, annotations: { 'Same?': { notes: 'shared note' } } });
  });

  it('retains independent native selections after an unconfirmed response and resends the same order', async () => {
    respond.mockRejectedValueOnce(new Error('transport unavailable')).mockResolvedValueOnce(true);
    renderCard(two('native-q1'));
    fireEvent.click(option(/^Blue/));
    fireEvent.click(next());
    fireEvent.click(option(/^Green/));
    fireEvent.click(submit());
    await vi.waitFor(() => expect(screen.getByRole('alert').textContent).toMatch(/couldn.t confirm/));
    expect(submit().disabled).toBe(false);
    fireEvent.click(submit());
    await vi.waitFor(() => expect(respond).toHaveBeenCalledTimes(2));
    expect(respond.mock.calls[0][1].decision.updatedInput.orderedAnswers).toEqual([{ answer: 'Blue' }, { answer: 'Green' }]);
    expect(respond.mock.calls[1][1].decision.updatedInput.orderedAnswers).toEqual([{ answer: 'Blue' }, { answer: 'Green' }]);
  });

  it('keeps the Claude Code unique-wording payload exactly legacy-shaped', async () => {
    const tool = askTool();
    tool.requestId = 'cc-question-1';
    renderCard(tool);
    fireEvent.click(option(/^Blue/));
    type('lighter shade');
    fireEvent.click(submit());
    await vi.waitFor(() => expect(respond).toHaveBeenCalledTimes(1));
    expect(sentInput()).toEqual({ questions: tool.input.questions,
      answers: { 'Which color?': 'Blue' }, notes: { 'Which color?': 'lighter shade' },
      annotations: { 'Which color?': { notes: 'lighter shade' } } });
    expect(respond.mock.calls[0][0]).toBe('cc-question-1');
  });

  it('the person\'s own words need no pick: an empty or blank box keeps Send off, and the words are the answer', async () => {
    renderCard(askTool());
    expect(box().placeholder).toBe('Something else…');
    expect(submit().disabled).toBe(true);
    type('   ');
    expect(submit().disabled).toBe(true);
    type('teal, please');
    expect(submit().disabled).toBe(false);
    fireEvent.click(submit());
    await vi.waitFor(() => expect(respond).toHaveBeenCalled());
    expect(sentInput().answers['Which color?']).toBe('teal, please');
    expect(sentInput().notes).toBeUndefined();
  });

  it('a listed option plus text sends the label as the answer and the text as a note (both shapes)', async () => {
    renderCard(askTool());
    fireEvent.click(option(/^Blue/));
    type('lighter shade');
    fireEvent.click(submit());
    await vi.waitFor(() => expect(respond).toHaveBeenCalled());
    expect(sentInput().answers['Which color?']).toBe('Blue');
    expect(sentInput().notes['Which color?']).toBe('lighter shade');
    expect(sentInput().annotations['Which color?']).toEqual({ notes: 'lighter shade' });
  });

  it('a listed option with an empty box sends no notes at all (unchanged wire shape)', async () => {
    renderCard(askTool());
    fireEvent.click(option(/^Blue/));
    fireEvent.click(submit());
    await vi.waitFor(() => expect(respond).toHaveBeenCalled());
    expect(sentInput().answers['Which color?']).toBe('Blue');
    expect('notes' in sentInput()).toBe(false);
    expect('annotations' in sentInput()).toBe(false);
  });

  it('multi-select: the typed words join the listed labels in the answer', async () => {
    renderCard(askTool(true));
    fireEvent.click(option(/^Blue/, 'checkbox'));
    type('green');
    fireEvent.click(submit());
    await vi.waitFor(() => expect(respond).toHaveBeenCalled());
    expect(sentInput().answers['Which color?']).toBe('Blue, green');
  });

  it('Ctrl+Enter inside the box goes on, and on the last page sends', async () => {
    renderCard(two('native-q1'));
    fireEvent.click(option(/^Blue/));
    fireEvent.keyDown(box(), { key: 'Enter', ctrlKey: true });
    expect(respond).not.toHaveBeenCalled();
    type('note');
    fireEvent.keyDown(box(), { key: 'Enter', ctrlKey: true });
    await vi.waitFor(() => expect(respond).toHaveBeenCalled());
    expect(sentInput().orderedAnswers).toEqual([{ answer: 'Blue' }, { answer: 'note' }]);
  });

  it('skipping sends a No', async () => {
    renderCard(askTool());
    fireEvent.click(screen.getByRole('button', { name: 'Skip the questions' }));
    await vi.waitFor(() => expect(respond).toHaveBeenCalledWith('native-q1', { decision: { behavior: 'deny' } }));
  });
});
