// @vitest-environment jsdom
// The question about notes that came with someone else's page, above the page chat's message box.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { PageNotesSetting, PageNotesStrip, usePageNotes } from '../src/renderer/components/pages/sharing/PageNotes';
import { createPageShareMock } from '../src/renderer/dev/workbench/page-share-mock';
import { setConnectionMode } from '../src/renderer/platform';

const newChat = vi.fn();
function Strip({ sessionId }: { sessionId: string }) {
  return <PageNotesStrip control={usePageNotes('page-money')} sessionId={sessionId} onNewChat={newChat} />;
}
const host = (search: string) => {
  const bridge = createPageShareMock(search);
  (window as unknown as { claude: unknown }).claude = { pageShare: bridge };
  return bridge;
};
const press = (name: string) => act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
const settle = () => act(async () => {}); // settle: the fake bridge answers at once

afterEach(() => { cleanup(); newChat.mockClear(); delete (window as unknown as { claude?: unknown }).claude; setConnectionMode('local'); });

describe('notes that came with a page, in its chat', () => {
  it('asks once; after Allow says the next new chat reads them, and offers one', async () => {
    const bridge = host('?shareNotes=waiting');
    const answered = vi.spyOn(bridge, 'answerNotes');
    render(<Strip sessionId="chat-1" />);
    await settle();
    expect(screen.getByText('This page came with notes for the assistant.')).toBeTruthy();
    await press('Allow');
    expect(answered).toHaveBeenCalledWith('page-money', true, 'sha256:sample');
    expect(screen.getByText('The assistant reads this page’s notes in your next new chat.')).toBeTruthy();
    await press('New chat');
    expect(newChat).toHaveBeenCalled();
  });

  it('still says so after the chat was hidden and shown again', async () => {
    host('?shareNotes=waiting');
    const first = render(<Strip sessionId="chat-hidden" />);
    await settle();
    await press('Allow');
    first.unmount();
    render(<Strip sessionId="chat-hidden" />);
    await settle();
    expect(screen.getByText('The assistant reads this page’s notes in your next new chat.')).toBeTruthy();
  });

  it('says they are not used after Don’t use, with a way back', async () => {
    host('?shareNotes=waiting');
    render(<Strip sessionId="chat-2" />);
    await settle();
    await press('Don’t use');
    expect(screen.getByText('The assistant is not using this page’s notes.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Use them' })).toBeTruthy();
  });

  it('shows the notes in full from Read', async () => {
    host('?shareNotes=changed');
    render(<Strip sessionId="chat-3" />);
    await settle();
    expect(screen.getByText('The notes for the assistant changed.')).toBeTruthy();
    await press('Read');
    expect(screen.getByText(/When someone says they paid a bill/)).toBeTruthy();
  });

  it('shows nothing for a page with no question to ask, or notes the chat already has', async () => {
    host('?shareNotes=allowed');
    const { container } = render(<Strip sessionId="chat-4" />);
    await settle();
    expect(container.textContent).toBe('');
  });

  it('Page settings turns them off and on', async () => {
    const bridge = host('?shareNotes=allowed');
    const answered = vi.spyOn(bridge, 'answerNotes');
    render(<PageNotesSetting pageId="page-money" />);
    await settle();
    await act(async () => { fireEvent.click(screen.getByRole('switch', { name: 'Use the page’s notes' })); });
    expect(answered).toHaveBeenCalledWith('page-money', false, 'sha256:sample');
    expect(screen.getByText('Not used. The assistant does not read them.')).toBeTruthy();
  });
});

// The computer refuses an Allow from a paired screen (page-sharing-phone-notes.test.ts), so none is offered.
describe('notes on a paired phone or browser', () => {
  const finish = () => screen.getAllByRole('button', { name: 'Finish on your computer' });
  const noAllow = () => {
    expect(screen.queryByRole('button', { name: 'Allow' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Use them' })).toBeNull();
    for (const b of finish()) expect((b as HTMLButtonElement).disabled).toBe(true);
  };

  it('can read them and say Don’t use, in the strip and in Read', async () => {
    setConnectionMode('remote');
    const bridge = host('?shareNotes=waiting');
    const answered = vi.spyOn(bridge, 'answerNotes');
    render(<Strip sessionId="chat-phone" />);
    await settle();
    noAllow();
    await press('Read');
    expect(screen.getByText(/When someone says they paid a bill/)).toBeTruthy();
    noAllow();
    await act(async () => { fireEvent.click(screen.getAllByRole('button', { name: 'Don’t use' }).at(-1)!); });
    expect(answered).toHaveBeenCalledWith('page-money', false, 'sha256:sample');
    noAllow();
  });

  it('can switch them off in Page settings, but not on', async () => {
    setConnectionMode('remote');
    host('?shareNotes=allowed');
    render(<PageNotesSetting pageId="page-money" />);
    await settle();
    await act(async () => { fireEvent.click(screen.getByRole('switch', { name: 'Use the page’s notes' })); });
    expect(screen.queryByRole('switch')).toBeNull();
    noAllow();
  });
});
