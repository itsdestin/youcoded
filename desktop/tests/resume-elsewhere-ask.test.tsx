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
  it('"Continue here" leaves that screen and hands the Resume list the chat, already answered', async () => {
    const { showList, leave } = await ask();
    fireEvent.click(screen.getByRole('button', { name: 'Continue here' }));
    expect(leave).toHaveBeenCalled(); expect(showList).toHaveBeenCalled();
    expect(takeWanted(rows)).toEqual({ mesh: fact, confirmed: true });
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
