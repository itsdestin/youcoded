// @vitest-environment jsdom
// "<computer> is offline" is asked over whatever the person is looking at (a Projects preview, a popup); nothing is closed until they say "Continue here".
import '@testing-library/jest-dom/vitest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import ContinueAsk from '../src/renderer/components/mesh/ContinueAsk';
import { openWhereItRuns, takeWanted } from '../src/renderer/components/mesh/resume-elsewhere';
import type { MeshChatFact } from '../src/shared/mesh-devices-types';

afterEach(cleanup);

const fact: MeshChatFact = { chatId: 'native:a', sessionId: 'a', title: 'a', cwd: '/p', lastUsedMs: 1, model: null, runtime: 'native', device: 'bb', deviceName: 'Phone', isThisDevice: false, deviceOnline: false, contents: 'here', bytesHere: 0, bytesTotal: null, heldOn: null, transcriptHere: true };
const rows = [{ mesh: fact }];

async function ask(o: Partial<MeshChatFact> = {}) {
  (window as any).claude = { mesh: { chats: vi.fn(async () => [{ ...fact, ...o }]) }, on: {} };
  render(<ContinueAsk />);
  const showList = vi.fn(); const leave = vi.fn();
  await act(async () => { await openWhereItRuns(fact.chatId, undefined, showList, leave); });
  return { showList, leave };
}

describe('a chat whose computer is off, asked about from another screen', () => {
  it('asks first, and leaves the screen as it was on Cancel', async () => {
    const { showList, leave } = await ask();
    expect(screen.getByRole('dialog', { name: 'Phone is offline' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(showList).not.toHaveBeenCalled(); expect(leave).not.toHaveBeenCalled();
    expect(takeWanted(rows)).toBeNull();
  });
  it('"Continue here" continues the chat itself, leaving nothing for the Resume list to do later', async () => {
    const { showList, leave } = await ask();
    const continueHere = vi.fn(async (req: { startedSession?: string }) => (req.startedSession ? { ok: true } : { ok: true, sessionId: 'a2', resume: { projectSlug: 'p', projectPath: '/p', provider: 'native', model: null } }));
    (window as any).claude.mesh.continueHere = continueHere;
    const started = vi.fn((e: Event) => (e as CustomEvent).detail.onResult(true));
    window.addEventListener('youcoded:resume-here', started);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Continue here' })); });
    await vi.waitFor(() => expect(started).toHaveBeenCalled());
    window.removeEventListener('youcoded:resume-here', started);
    expect(continueHere).toHaveBeenCalledWith(expect.objectContaining({ chatId: fact.chatId }));
    expect((started.mock.calls[0][0] as CustomEvent).detail).toMatchObject({ claudeSessionId: 'a2', replaceSessionId: undefined });
    expect(leave).toHaveBeenCalled(); expect(showList).not.toHaveBeenCalled();
    expect(takeWanted(rows)).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
  });
  it('a chat whose computer was removed is simply continued here: no question', async () => {
    const continueHere = vi.fn(async (req: { startedSession?: string }) => (req.startedSession ? { ok: true } : { ok: true, sessionId: 'a2', resume: { projectSlug: 'p', projectPath: '/p', provider: 'native', model: null } }));
    (window as any).claude = { mesh: { chats: vi.fn(async () => [{ ...fact, needsContinue: 'removed' }]), continueHere }, on: {} };
    const started = vi.fn((e: Event) => (e as CustomEvent).detail.onResult(true));
    window.addEventListener('youcoded:resume-here', started);
    render(<ContinueAsk />);
    // pressed twice while it is being brought
    await act(async () => { await openWhereItRuns(fact.chatId, undefined, vi.fn(), vi.fn()); await openWhereItRuns(fact.chatId, undefined, vi.fn(), vi.fn()); });
    await vi.waitFor(() => expect(started).toHaveBeenCalled());
    expect(continueHere.mock.calls.filter(([r]) => !r.startedSession)).toHaveLength(1);
    expect(started).toHaveBeenCalledTimes(1);
    window.removeEventListener('youcoded:resume-here', started);
    expect(screen.queryByRole('dialog')).toBeNull();
  });
  it('a press that nothing can answer says so instead of doing nothing', async () => {
    (window as any).claude = { mesh: { chats: vi.fn(async () => []) }, on: {} };
    const spy = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    render(<ContinueAsk />);
    await act(async () => { await openWhereItRuns(fact.chatId, async () => ({ ok: false, reason: 'no-such-chat' }), vi.fn()); });
    expect(spy.mock.calls.flat().join(' ')).toContain("couldn't open this chat");
    spy.mockRestore();
  });
  it('a chat that is only on the other computer is said there too, and OK changes nothing', async () => {
    const { showList, leave } = await ask({ contents: 'away' });
    fireEvent.click(screen.getByRole('button', { name: 'OK' }));
    expect(showList).not.toHaveBeenCalled(); expect(leave).not.toHaveBeenCalled();
  });
  it('with that computer on, opening it leaves the screen only once it is open', async () => {
    const leave = vi.fn();
    expect(await openWhereItRuns(fact.chatId, async () => ({ ok: true }), vi.fn(), leave)).toBe(true);
    expect(leave).toHaveBeenCalled();
  });
});
