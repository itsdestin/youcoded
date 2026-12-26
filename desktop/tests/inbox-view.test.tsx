// @vitest-environment jsdom
// The Inbox page on a list from main: what each card shows, what a press sends, and what it says when it was too late.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act, within } from '@testing-library/react';
import { InboxView } from '../src/renderer/components/inbox/InboxView';
import { resetInboxStore } from '../src/renderer/components/inbox/use-inbox';
import { ChatProvider } from '../src/renderer/state/chat-context';
import { ArtifactProvider } from '../src/renderer/state/ArtifactContext';
import { initialArtifactState } from '../src/renderer/state/artifact-tracker';
import { EscCloseProvider, useEscClose } from '../src/renderer/hooks/use-esc-close';
import type { InboxItem, InboxSnapshot } from '../src/shared/inbox-types';

let items: InboxItem[];
let closed: InboxSnapshot['closed'];
let push: (s: InboxSnapshot) => void;
let respond: ReturnType<typeof vi.fn>;
let list: ReturnType<typeof vi.fn>;
let snooze: ReturnType<typeof vi.fn>;
let opened: ReturnType<typeof vi.fn<(id: string) => void>>;
let away: InboxSnapshot['away'];
let here: ReturnType<typeof vi.fn>;

const snap = (): InboxSnapshot => ({ items, closed, dot: items.length > 0, ...(away ? { away } : {}) });
const item = (id: string, o: Partial<InboxItem> = {}): InboxItem => ({
  id, kind: 'question', sessionId: `s-${id}`, conversationId: `c-${id}`, name: `Chat ${id}`, cwd: '/home/me/garden', provider: 'claude',
  title: `Title ${id}`, waitingSince: Date.now() - 12 * 60_000, ...o,
});
const question = (id: string, q: string, o: Partial<InboxItem> = {}): InboxItem => item(id, {
  title: q,
  ask: { requestId: id, payload: { tool_name: 'AskUserQuestion', tool_input: { questions: [{ question: q, options: [{ label: 'Red (Recommended)' }, { label: 'Blue' }] }] } } },
  ...o,
});
const permission = (id: string, command: string, o: Partial<InboxItem> = {}): InboxItem => item(id, {
  kind: 'permission', title: `Wants to run: ${command}`, ask: { requestId: id, payload: { tool_name: 'Bash', tool_input: { command } } }, ...o,
});

beforeEach(() => {
  resetInboxStore();
  items = []; closed = {}; away = undefined;
  here = vi.fn().mockResolvedValue(true);
  respond = vi.fn().mockResolvedValue(true);
  list = vi.fn(async () => snap());
  snooze = vi.fn().mockResolvedValue(true);
  opened = vi.fn<(id: string) => void>();
  (window as any).claude = {
    session: { respondToPermission: respond },
    remote: { broadcastAction: vi.fn() },
    inbox: { list, snooze, here, unsnooze: vi.fn(), onChanged: (cb: typeof push) => { push = cb; return () => {}; } },
  };
});
afterEach(cleanup);

/** The page host is itself on the Escape stack while the Inbox shows. */
function AsPage({ children }: { children: React.ReactNode }) {
  useEscClose(true, () => {}, { screen: true });
  return <>{children}</>;
}
async function show() {
  render(<EscCloseProvider><ArtifactProvider value={{ state: initialArtifactState, dispatch: () => {} }}><ChatProvider><AsPage><InboxView narrow={false} onOpenChat={opened} /></AsPage></ChatProvider></ArtifactProvider></EscCloseProvider>);
  await act(async () => {});
}
const update = async () => { await act(async () => { push(snap()); }); };
const press = async (name: string | RegExp, role = 'button') => { await act(async () => { fireEvent.click(screen.getByRole(role, { name })); }); };

describe('the Inbox page', () => {
  it('says nothing needs you', async () => {
    await show();
    expect(screen.getByText('Nothing needs you')).toBeTruthy();
  });

  it('opens one card at a time, with nothing picked, and sends the answer the chat would send', async () => {
    items = [question('q1', 'Which colour?'), question('q2', 'Which size?')];
    await show();
    expect(screen.getAllByRole('radio')).toHaveLength(2);
    expect(screen.getAllByRole('radio').some((r) => r.getAttribute('aria-checked') === 'true')).toBe(false);
    expect(screen.getByText('Suggested')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Skip the questions' })).toBeNull();
    const send = screen.getByRole('button', { name: 'Send' }) as HTMLButtonElement;
    expect(send.disabled).toBe(true);
    await press(/^Red/, 'radio');
    await press('Send');
    expect(respond).toHaveBeenCalledWith('q1', { decision: { behavior: 'allow', updatedInput: expect.objectContaining({ answers: { 'Which colour?': 'Red (Recommended)' } }) } });
  });

  it('takes the keyboard on the open card only, and Enter alone picks nothing', async () => {
    items = [question('q1', 'Which colour?')];
    await show();
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(screen.getAllByRole('radio').some((r) => r.getAttribute('aria-checked') === 'true')).toBe(false);
    fireEvent.keyDown(window, { key: 'ArrowDown' });
    (document.activeElement as HTMLElement).blur();
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(screen.getByRole('radio', { name: /^Red/ }).getAttribute('aria-checked')).toBe('true');
  });

  it('never says Yes on an Enter', async () => {
    items = [permission('p', 'npm install')];
    await show();
    await new Promise((r) => setTimeout(r, 0));
    fireEvent.keyDown(window, { key: 'Enter' });
    expect(respond).not.toHaveBeenCalled();
    await press('Yes');
    expect(respond).toHaveBeenCalledWith('p', { decision: { behavior: 'allow' } });
  });

  it('shows no Why, Now or written-background line without a background, only the chat', async () => {
    items = [question('q1', 'Which colour?')];
    await show();
    expect(screen.queryByText('Why')).toBeNull();
    expect(screen.queryByText('Now')).toBeNull();
    expect(screen.queryByText(/Writing the background/)).toBeNull();
    expect(screen.getByText('Chat q1, in garden')).toBeTruthy();
    expect(screen.getByText('garden')).toBeTruthy(); // the group, by project
  });

  it('groups by job where a background names one', async () => {
    items = [question('q1', 'Which colour?', { background: { job: 'Open sign-ups', why: 'You asked.' } })];
    await show();
    expect(screen.getByText('Open sign-ups')).toBeTruthy();
    expect(screen.getByText('You asked.')).toBeTruthy();
  });

  it('says a press was too late, and keeps saying it after the card left the list', async () => {
    items = [question('q1', 'Which colour?')];
    await show();
    respond.mockResolvedValue(false);
    closed = { q1: 'answered' };
    items = [];
    await press(/^Blue/, 'radio');
    await press('Send');
    await update();
    expect(screen.getByText(/Already answered/)).toBeTruthy();
    await press('OK');
    expect(screen.getByText('Nothing needs you')).toBeTruthy();
  });

  it('says a question closed', async () => {
    items = [question('q1', 'Which colour?')];
    await show();
    respond.mockResolvedValue(false);
    closed = { q1: 'closed' };
    await press(/^Blue/, 'radio');
    await press('Send');
    expect(screen.getByText('This question closed before your answer arrived.')).toBeTruthy();
  });

  it('keeps the card and offers to try again when the answer did not arrive', async () => {
    items = [question('q1', 'Which colour?')];
    await show();
    respond.mockResolvedValue(false);
    await press(/^Blue/, 'radio');
    await press('Send');
    expect(screen.getByText('Your answer did not reach the chat. It is still waiting.')).toBeTruthy();
    respond.mockResolvedValue(true);
    await press('Try again');
    expect(respond).toHaveBeenCalledTimes(2);
  });

  it('fetches the whole request before offering a Yes on a cut one', async () => {
    const cut = permission('p', 'echo…', { ask: { requestId: 'p', truncated: true, payload: { tool_name: 'Bash', tool_input: { command: 'echo…' } } } });
    items = [cut];
    let finish!: () => void;
    list.mockImplementation((id?: string) => (id
      ? new Promise((resolve) => { finish = () => resolve({ items: [permission('p', 'echo the whole thing')], closed: {}, dot: true }); })
      : Promise.resolve(snap())));
    await show();
    expect(screen.queryByRole('button', { name: 'Yes' })).toBeNull();
    await act(async () => { finish(); });
    expect(list).toHaveBeenCalledWith('p');
    expect(screen.getByRole('button', { name: 'Yes' })).toBeTruthy();
    expect(screen.getByTestId('ask-command').textContent).toContain('echo the whole thing');
  });

  it('opens a saved permission by reopening its chat, never answering it', async () => {
    items = [permission('p', 'ls', { saved: true, sessionId: null, projectSlug: '-home-me-garden' })];
    const resumed = vi.fn();
    window.addEventListener('youcoded:resume-session', (e) => resumed((e as CustomEvent).detail), { once: true });
    await show();
    expect(screen.queryByRole('button', { name: 'Yes' })).toBeNull();
    await press('Open the chat');
    expect(resumed).toHaveBeenCalledWith(expect.objectContaining({ claudeSessionId: 'c-p', projectSlug: '-home-me-garden', projectPath: '/home/me/garden' }));
  });

  it('opens the chat for what is answered there', async () => {
    items = [item('f', { kind: 'finished' })];
    await show();
    await press('Open the chat');
    expect(opened).toHaveBeenCalledWith('s-f');
  });

  it('says what a working chat is doing in plain words', async () => {
    items = [item('w', { kind: 'working', title: '', tool: 'Bash' }), item('x', { kind: 'working', title: '', tool: 'SomeRawTool' })];
    await show();
    expect(screen.getByText(/Running a command/)).toBeTruthy();
    expect(screen.queryByText(/SomeRawTool|Bash/)).toBeNull();
  });

  it('snoozes for one of the six times and lists what is snoozed', async () => {
    items = [question('q1', 'Which colour?'), question('q2', 'Which size?', { snoozedUntil: Date.now() + 60_000 })];
    await show();
    expect(screen.getByText('Snoozed')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Bring back now' })).toBeTruthy();
    await press('Snooze');
    const menu = screen.getByRole('menu');
    expect(within(menu).getAllByRole('menuitem')).toHaveLength(6);
    const before = Date.now();
    await act(async () => { fireEvent.click(within(menu).getByText('1 hour')); });
    expect(snooze.mock.calls[0][0]).toBe('q1');
    expect(snooze.mock.calls[0][1] - before).toBeGreaterThanOrEqual(3_600_000);
  });

  it('offers the chat card\'s Skip on a saved question, which declines it without opening anything', async () => {
    items = [question('q1', 'Which colour?', { saved: true, sessionId: null })];
    const resumed = vi.fn();
    window.addEventListener('youcoded:resume-session', resumed, { once: true });
    await show();
    await press('Skip the questions');
    expect(respond).toHaveBeenCalledWith('q1', { decision: { behavior: 'deny' } });
    expect(resumed).not.toHaveBeenCalled();
    expect(opened).not.toHaveBeenCalled();
  });

  it('has no manager of its own', async () => {
    items = [question('q1', 'Which colour?')];
    await show();
    expect(screen.queryByRole('button', { name: /manager/i })).toBeNull();
  });
});

describe('stopped chats', () => {
  it('presses the card\'s one button through the computer, and offers Cancel on one that carries on', async () => {
    const press_ = vi.fn().mockResolvedValue(true);
    (window as any).claude.inbox.stoppedAction = press_;
    items = [item('a', { kind: 'stopped', title: '', stop: { reason: 'limit', action: 'cancel', carry: { at: Date.now() + 3_600_000 } } as never })];
    await show();
    expect(screen.getByText(/^Carries on at/)).toBeTruthy();
    await press('Cancel');
    expect(press_).toHaveBeenCalledWith('a', 'cancel');
  });

  it('shows every one open, with its reason and its button, and leaves the other card open', async () => {
    items = [item('a', { kind: 'stopped', title: '', stop: { reason: 'offline', action: 'retry' } as never }), item('b', { kind: 'stopped', title: '', stop: { reason: 'stuck', action: 'stop' } as never }), question('q1', 'Which colour?')];
    await show();
    expect(screen.getByText('The connection dropped')).toBeTruthy();
    expect(screen.getByText('This chat may be stuck')).toBeTruthy();
    expect(screen.getByText('Quiet for 12m')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Try again' })).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Stop it' })).toBeTruthy();
    expect(screen.getAllByRole('radio')).toHaveLength(2);
  });
});

describe('the catch-up after days away', () => {
  const gone = () => ({ since: Date.now() - 36 * 86_400_000, back: Date.now() - 86_400_000 });

  it('says only what the list knows, with every card closed', async () => {
    away = gone();
    items = [question('q1', 'Which colour?'), question('q2', 'Which size?'), item('f1', { kind: 'finished', title: 'Seed list' })];
    await show();
    expect(screen.getByText('You were last here 5 weeks ago')).toBeTruthy();
    expect(screen.getByText('2 things.')).toBeTruthy();
    expect(screen.getByText('First: Which colour?')).toBeTruthy();
    expect(screen.queryAllByRole('radio')).toHaveLength(0);
  });

  it('opens the first thing when started, and tells main', async () => {
    away = gone();
    items = [question('q1', 'Which colour?'), question('q2', 'Which size?')];
    await show();
    await press('Start');
    expect(here).toHaveBeenCalledWith(true);
    away = undefined;
    await update();
    expect(screen.queryByText(/You were last here/)).toBeNull();
    expect(screen.getAllByRole('radio')).toHaveLength(2);
  });

  it('can be closed, and then the list behaves as usual', async () => {
    away = gone();
    items = [question('q1', 'Which colour?')];
    await show();
    await press('Close the catch-up');
    expect(here).toHaveBeenCalledWith(true);
    away = undefined;
    await update();
    expect(screen.getAllByRole('radio')).toHaveLength(2);
  });

  it('counts stopped chats, keeps them closed, and offers no button when nothing is waiting', async () => {
    away = gone();
    items = [item('x', { kind: 'stopped', stop: { id: 'x', sessionId: 's-x', conversationId: 'c-x', name: 'Chat x', cwd: '/p', provider: 'claude', reason: 'crashed', at: 1, action: 'open' } })];
    await show();
    expect(screen.getByText('1 chat stopped.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Open the chat' })).toBeNull();
    items = [];
    await update();
    expect(screen.getByText('Nothing is waiting for you.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Start' })).toBeNull();
  });
});

describe('a press already on its way', () => {
  let now: number;
  beforeEach(() => { now = 10_000; vi.spyOn(performance, 'now').mockImplementation(() => now); });
  afterEach(() => vi.restoreAllMocks());
  const settle = () => { now += 600; };
  const plan = (id: string) => item(id, {
    kind: 'plan', provider: 'native', title: 'A plan',
    ask: { requestId: id, payload: { tool_name: 'ExitPlanMode', tool_input: { plan: 'Delete the drafts' }, _permissionMode: 'ask' } },
  });

  it('does not approve the plan that opened in an answered card\'s place', async () => {
    items = [question('q1', 'Which colour?')];
    await show();
    settle();
    items = [plan('native-p')];
    await update();
    await press('Yes');
    expect(respond).not.toHaveBeenCalled();
    settle();
    await press('Yes');
    expect(respond).toHaveBeenCalledWith('native-p', { decision: { behavior: 'allow' } });
  });

  it('does not land on a permission that moved up because a stopped card vanished', async () => {
    const stopped = item('a', { kind: 'stopped', title: '', stop: { reason: 'stuck', action: 'stop' } as never });
    items = [stopped, permission('p', 'npm install')];
    await show();
    settle();
    items = [permission('p', 'npm install')];
    await update();
    await press('Yes');
    expect(respond).not.toHaveBeenCalled();
    settle();
    await press('Yes');
    expect(respond).toHaveBeenCalledTimes(1);
  });

  it('does not land on a stopped card that moved up', async () => {
    const act_ = vi.fn().mockResolvedValue(true);
    (window as any).claude.inbox.stoppedAction = act_;
    const stopped = (id: string) => item(id, { kind: 'stopped', title: '', stop: { reason: 'stuck', action: 'stop' } as never });
    items = [stopped('a'), stopped('b')];
    await show();
    settle();
    items = [stopped('b')];
    await update();
    await press('Stop it');
    expect(act_).not.toHaveBeenCalled();
    settle();
    await press('Stop it');
    expect(act_).toHaveBeenCalledWith('b', 'stop');
  });

  it('does not land on the card that opens when the catch-up goes by itself', async () => {
    away = { since: now - 36 * 86_400_000 };
    items = [permission('p', 'npm install')];
    await show();
    settle();
    away = undefined; // closed on the phone
    await update();
    await press('Yes');
    expect(respond).not.toHaveBeenCalled();
  });
});
