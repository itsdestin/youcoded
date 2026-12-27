// @vitest-environment jsdom
// A computer that reads as on but never answers: the press must show at once, not repeat, and be droppable.
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { openWhereItRuns, setElsewhereAsker, takeWanted } from '../src/renderer/components/mesh/resume-elsewhere';
import { ResumeOptionsForm, useResumeOptions } from '../src/renderer/components/ResumeOptions';
import SessionRefActions from '../src/renderer/components/tool-views/SessionRefActions';
import { openMovedChat } from '../src/renderer/state/hand-over-follow';
import FloatingNotices from '../src/renderer/components/FloatingNotices';
import { showRoutineToast } from '../src/renderer/state/floating-notices';
import { DESKTOP_WINDOW_CAPABILITIES } from '../src/shared/capabilities';

const CHAT = 'claude-code:a';
let cancel: ReturnType<typeof vi.fn>; let answer: (r: { ok: boolean; reason?: string }) => void; let openChat: ReturnType<typeof vi.fn>;
beforeEach(() => {
  cancel = vi.fn(async () => ({ ok: false }));
  openChat = vi.fn(() => new Promise((res) => { answer = res; }));
  (window as any).claude = { capabilities: DESKTOP_WINDOW_CAPABILITIES, mesh: { openChat, cancelOpenChat: cancel, chats: vi.fn(async () => [{ chatId: CHAT }]) }, session: {}, providers: { list: vi.fn(async () => []), catalog: vi.fn(async () => []) }, on: {} };
});
afterEach(() => { cleanup(); setElsewhereAsker(null); takeWanted([{ mesh: { chatId: CHAT } }]); act(() => showRoutineToast(null)); });

const row = { sessionId: 'a', name: 'a', projectSlug: 'p', projectPath: '/p', lastModified: 1, size: 1, provider: 'claude' } as never;
const list = vi.fn(); const leave = vi.fn();
function Form() {
  const options = useResumeOptions('sonnet', false);
  return <ResumeOptionsForm session={row} options={options} onResume={() => { void openWhereItRuns(CHAT, (c) => window.claude.mesh!.openChat(c), list, leave); }} />;
}
const press = (name: string) => fireEvent.click(screen.getByRole('button', { name }));

describe('a press that is waiting on another computer', () => {
  beforeEach(() => { list.mockClear(); leave.mockClear(); });
  it('marks the pressed button at once, cannot be pressed twice, and the question follows the wait', async () => {
    const asker = vi.fn();
    setElsewhereAsker(asker);
    render(<><Form /><FloatingNotices /></>);
    await act(async () => { press('Resume session'); });
    expect(screen.getByRole('button', { name: 'Resuming…' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Resuming…' }));
    expect(openChat).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('status')).toBeNull();   // the button is the sign: no floating note beside it
    await act(async () => { answer({ ok: false, reason: 'timeout' }); });
    expect(asker).toHaveBeenCalledTimes(1);
    expect(screen.getByRole('button', { name: 'Resume session' })).toBeEnabled();
  });
  it('closing what it was pressed on stops it: a late answer opens nothing', async () => {
    const asker = vi.fn();
    setElsewhereAsker(asker);
    const view = render(<Form />);
    await act(async () => { press('Resume session'); });
    view.unmount();
    expect(cancel).toHaveBeenCalledWith(CHAT);
    await act(async () => { answer({ ok: false, reason: 'not-wanted' }); });
    expect(asker).not.toHaveBeenCalled(); expect(list).not.toHaveBeenCalled(); expect(leave).not.toHaveBeenCalled();
  });
  it('a search result\'s Resume shows it too', async () => {
    render(<SessionRefActions conversation={{ provider: 'claude', id: 'a', title: 't', projectSlug: 'p', projectPath: '/p', status: 'ok' } as never} />);
    await act(async () => { void openWhereItRuns(CHAT, (c) => window.claude.mesh!.openChat(c), list); });
    expect(screen.getByRole('button', { name: 'Resuming…' })).toBeDisabled();
    await act(async () => { answer({ ok: true }); });
    expect(screen.queryByRole('button', { name: 'Resuming…' })).toBeNull();
  });
  it('with no button to mark (a Page\'s link, the buddy window) a floating note says so for as long as the wait', async () => {
    render(<FloatingNotices />);
    await act(async () => { void openWhereItRuns(CHAT, (c) => window.claude.mesh!.openChat(c), list); });
    expect(screen.getByText('Resuming…')).toBeInTheDocument();
    await act(async () => { answer({ ok: true }); });
    expect(screen.queryByText('Resuming…')).toBeNull();
  });
  it('a moved chat\'s "Open chat" says it is opening, once', async () => {
    render(<FloatingNotices />);
    const show = vi.fn();
    await act(async () => { void openMovedChat(CHAT, { openChat: openChat as never, show, showList: list }); void openMovedChat(CHAT, { openChat: openChat as never, show, showList: list }); });
    expect(screen.getByText('Opening chat…')).toBeInTheDocument();
    expect(openChat).toHaveBeenCalledTimes(1);
    await act(async () => { answer({ ok: true, sessionId: 'w' } as never); });
    expect(screen.queryByText('Opening chat…')).toBeNull();
    expect(show).toHaveBeenCalledWith('w');
  });
});
