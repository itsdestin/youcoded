// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, act } from '@testing-library/react';
import { ChatProvider } from '../src/renderer/state/chat-context';
import { SkillProvider } from '../src/renderer/state/skill-context';
import InputBar, { type InputBarHandle } from '../src/renderer/components/InputBar';
import { resetNativeStartups, setNativeStartup } from '../src/renderer/state/native-startup-store';
import { flushRecoveryDrafts, readRecoveryDraft, writeRecoveryDraft } from '../src/renderer/state/draft-recovery';
import { makeDraftToken, expandDraftTokens } from '../src/renderer/components/context-menu/compose-ref';
import { addToStoredDraft, moveStoredDraft } from '../src/renderer/components/composer-draft-recovery';
import { queueBrowserStorage } from './helpers/queue-browser-storage';

// WHY separate: recovery owns its storage/readiness fixtures and must not grow the
// general composer suite beyond its existing budget when upstream adds queue tests.
beforeEach(() => {
  flushRecoveryDrafts(); sessionStorage.clear();
  Object.defineProperty(window, 'localStorage', { value: queueBrowserStorage(), configurable: true });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  (window as any).claude = {
    native: { supported: true, send: vi.fn().mockResolvedValue({ status: 'sent' }) },
    session: { sendInput: vi.fn() },
    skills: {
      list: vi.fn().mockResolvedValue([]), getFavorites: vi.fn().mockResolvedValue([]),
      getChips: vi.fn().mockResolvedValue([]), getCuratedDefaults: vi.fn().mockResolvedValue([]),
    },
  };
});
afterEach(() => { cleanup(); resetNativeStartups(); vi.unstubAllGlobals(); });

describe('InputBar recovery — draft without submission', () => {
  // "No, exit": the words come back while the box still shows the chat that is about to go.
  it.each([['another chat is shown next', 'other'], ['no chat is left', null]])('keeps words for a chat whose tab is going (%s)', (_, next) => {
    const ref = React.createRef<InputBarHandle>();
    const wrap = (id: string | null) => <ChatProvider><SkillProvider>{id && <InputBar ref={ref} sessionId={id} provider="native" />}</SkillProvider></ChatProvider>;
    const view = render(wrap('going'));
    act(() => { ref.current!.keepAfterEnd('going', 'keep these words', []); view.rerender(wrap(next)); });
    flushRecoveryDrafts();
    expect(readRecoveryDraft('composer:going')?.text).toBe('keep these words');
  });

  it('adds to another chat\'s newest saved draft, not an older copy the box still holds', () => {
    const wrap = (id: string) => <ChatProvider><SkillProvider><InputBar sessionId={id} provider="native" /></SkillProvider></ChatProvider>;
    const view = render(wrap('two-boxes-a'));
    fireEvent.change(screen.getByPlaceholderText('Message your assistant...'), { target: { value: 'first words' } });
    view.rerender(wrap('two-boxes-b'));
    // A second box (the chat beside a page) goes on typing in the first chat.
    writeRecoveryDraft('composer:two-boxes-a', { text: 'first words and more', attachments: [] });
    flushRecoveryDrafts();
    act(() => { addToStoredDraft('two-boxes-a', { text: 'kept', attachments: [] }); });
    flushRecoveryDrafts();
    expect(readRecoveryDraft('composer:two-boxes-a')?.text).toBe('kept\n\nfirst words and more');
  });

  it('switching back to a chat shows its newest saved draft, not the copy the box held when it left', () => {
    const wrap = (id: string) => <ChatProvider><SkillProvider><InputBar sessionId={id} provider="native" /></SkillProvider></ChatProvider>;
    const view = render(wrap('back-a'));
    fireEvent.change(screen.getByPlaceholderText('Message your assistant...'), { target: { value: 'first words' } });
    view.rerender(wrap('back-b'));
    writeRecoveryDraft('composer:back-a', { text: 'first words and more', attachments: [] });
    flushRecoveryDrafts();
    view.rerender(wrap('back-a'));
    expect(screen.getByPlaceholderText('Message your assistant...')).toHaveValue('first words and more');
  });

  it('keeps typed text and files unsent until the host publishes startup readiness', () => {
    setNativeStartup('startup-test', { phase: 'connecting', attemptId: 'a', hostId: 'h', generation: 1, revision: 1 });
    render(<ChatProvider><SkillProvider><InputBar sessionId="startup-test" provider="native" initialInput="keep my draft" initialAttachments={['/project/attachment.txt']} /></SkillProvider></ChatProvider>);
    const input = screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;
    const send = screen.getByRole('button', { name: 'Send message' });
    expect(input).not.toBeDisabled();
    expect(send).toBeDisabled();
    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' });
    fireEvent.submit(send.closest('form')!);
    expect((window as any).claude.native.send).not.toHaveBeenCalled();
    expect(input.value).toBe('keep my draft');
    expect(screen.getByText('attachment.txt')).toBeInTheDocument();
    act(() => { setNativeStartup('startup-test', { phase: 'ready', hostId: 'h', generation: 1, revision: 2 }); });
    expect(input.value).toBe('keep my draft');
    expect(screen.getByText('attachment.txt')).toBeInTheDocument();
    expect(send).not.toBeDisabled();
    expect((window as any).claude.native.send).not.toHaveBeenCalled();
  });

  it('restores typed text and attachments after remount without submitting', () => {
    const wrap = () => <ChatProvider><SkillProvider><InputBar sessionId="recovery" provider="native"
      initialInput="initial" initialAttachments={['/project/image.png']} /></SkillProvider></ChatProvider>;
    const first = render(wrap());
    fireEvent.change(screen.getByPlaceholderText('Message your assistant...'), { target: { value: 'my newer unsent words' } });
    flushRecoveryDrafts();
    first.unmount();
    render(wrap());
    expect((screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement).value).toBe('my newer unsent words');
    expect(screen.getByText('image.png')).toBeTruthy();
    expect((window as any).claude.native.send).not.toHaveBeenCalled();
  });

  it('recovers quoted reference chips without depending on the previous renderer registry', () => {
    const marker = expandDraftTokens(makeDraftToken({ id: 'saved-ref', kind: 'doc', path: '/project/notes.md', fileName: 'notes.md', quote: 'quoted words', label: 'notes.md' }));
    writeRecoveryDraft('composer:ref-recovery', { text: `Review ${marker}` });
    flushRecoveryDrafts();
    render(<ChatProvider><SkillProvider><InputBar sessionId="ref-recovery" provider="native" /></SkillProvider></ChatProvider>);
    const value = (screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement).value;
    expect(value).not.toContain('quoted words');
    expect(expandDraftTokens(value)).toBe(`Review ${marker}`);
  });

  it('does not restore a submitted message from a pending draft write', async () => {
    const wrap = () => <ChatProvider><SkillProvider><InputBar sessionId="sent-recovery" provider="native" /></SkillProvider></ChatProvider>;
    const first = render(wrap());
    const input = screen.getByPlaceholderText('Message your assistant...');
    fireEvent.change(input, { target: { value: 'send once' } });
    fireEvent.keyDown(input, { key: 'Enter' });
    await waitFor(() => expect((window as any).claude.native.send).toHaveBeenCalledOnce());
    flushRecoveryDrafts();
    expect(readRecoveryDraft('composer:sent-recovery')).toBeNull();
    first.unmount();
    render(wrap());
    expect((screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement).value).toBe('');
  });

  it('exports a pending draft for the newly admitted detached window', () => {
    const ref = React.createRef<InputBarHandle>();
    render(<ChatProvider><SkillProvider><InputBar ref={ref} sessionId="pending-handoff:one" provider="native" sendBlocked /></SkillProvider></ChatProvider>);
    const input = screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: 'unsent note' } });
    expect(ref.current!.readDraftPayload('pending-handoff:one')).toEqual({ text: 'unsent note', attachments: [] });
  });

  it('restores a detached draft without automatically sending it', () => {
    const ref = React.createRef<InputBarHandle>();
    render(<ChatProvider><SkillProvider><InputBar ref={ref} sessionId="admitted" provider="native"
      initialInput="unsent note" initialAttachments={['/project/screenshot.png']} /></SkillProvider></ChatProvider>);
    expect((screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement).value).toBe('unsent note');
    expect(screen.getByText('screenshot.png')).toBeTruthy();
    expect((window as any).claude.native.send).not.toHaveBeenCalled();
  });

  it('rebinds a pending draft to the admitted id without sending it', () => {
    const ref = React.createRef<InputBarHandle>();
    const wrap = (id: string, blocked: boolean) => <ChatProvider><SkillProvider>
      <InputBar ref={ref} sessionId={id} provider="native" sendBlocked={blocked} />
    </SkillProvider></ChatProvider>;
    const { rerender } = render(wrap('pending-handoff:one', true));
    const input = screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: 'unfinished thought' } });
    act(() => ref.current!.transferDraft('pending-handoff:one', 'admitted'));
    rerender(wrap('admitted', false));
    expect(input.value).toBe('unfinished thought');
    expect(ref.current!.readDraftPayload().text).toBe('unfinished thought');
    expect((window as any).claude.native.send).not.toHaveBeenCalled();
  });

  // A past chat that could not reopen (App): the message goes back in its box, and nothing typed since is replaced.
  it('a returned message goes ahead of the draft, files kept, for the chat on screen and for one that is not', () => {
    const ref = React.createRef<InputBarHandle>();
    const wrap = (id: string) => <ChatProvider><SkillProvider><InputBar ref={ref} sessionId={id} provider="native" /></SkillProvider></ChatProvider>;
    const { rerender } = render(wrap('a'));
    const input = screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: 'typed since' } });
    act(() => ref.current!.returnToDraft('a', 'sent first', ['/p/one.png']));
    expect(input.value).toBe('sent first\n\ntyped since');
    expect(screen.getByText('one.png')).toBeTruthy();
    act(() => ref.current!.returnToDraft('b', 'for the other chat', ['/p/two.png']));
    expect(input.value).toBe('sent first\n\ntyped since');
    rerender(wrap('b'));
    expect(input.value).toBe('for the other chat');
    expect(screen.getByText('two.png')).toBeTruthy();
    expect(screen.queryByText('one.png')).toBeNull();
  });

  it('moving a chat that is not on screen joins the target, and that chat can still keep a later draft', () => {
    const ref = React.createRef<InputBarHandle>();
    const wrap = (id: string) => <ChatProvider><SkillProvider><InputBar ref={ref} sessionId={id} provider="native" /></SkillProvider></ChatProvider>;
    const { rerender } = render(wrap('past'));
    const input = screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: 'old words' } });
    rerender(wrap('new'));
    fireEvent.change(input, { target: { value: 'new words' } });
    act(() => ref.current!.transferDraft('past', 'new'));
    expect(input.value).toBe('old words\n\nnew words');
    rerender(wrap('past'));
    expect(input.value).toBe('');
    fireEvent.change(input, { target: { value: 'written later' } });
    rerender(wrap('new'));
    rerender(wrap('past'));
    expect(input.value).toBe('written later');
  });

  it('with no message box on screen the stored copy is joined and moved the same way', () => {
    addToStoredDraft('past', { text: 'typed since', attachments: [] });
    addToStoredDraft('past', { text: 'sent first', attachments: ['/p/one.png'] });
    moveStoredDraft('past', 'opened');
    expect(readRecoveryDraft('composer:past')).toBeNull();
    render(<ChatProvider><SkillProvider><InputBar sessionId="opened" provider="native" /></SkillProvider></ChatProvider>);
    expect((screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement).value).toBe('sent first\n\ntyped since');
    expect(screen.getByText('one.png')).toBeTruthy();
  });

  it('allows typing but blocks button, Enter and form submit until the wait ends', () => {
    const { rerender } = render(<ChatProvider><SkillProvider><InputBar sessionId="freshness-test" provider="native" sendBlocked /></SkillProvider></ChatProvider>);
    const input = screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: 'a saved draft' } });
    expect(input.disabled).toBe(false);
    const button = screen.getByRole('button', { name: 'Send message' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.keyDown(input, { key: 'Enter', code: 'Enter' });
    fireEvent.submit(button.closest('form')!);
    expect((window as any).claude.native.send).not.toHaveBeenCalled();
    expect(input.value).toBe('a saved draft');
    rerender(<ChatProvider><SkillProvider><InputBar sessionId="freshness-test" provider="native" sendBlocked={false} /></SkillProvider></ChatProvider>);
    expect(input.value).toBe('a saved draft');
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    expect((window as any).claude.native.send).toHaveBeenCalledOnce();
  });
});

// A recording that ended in a page's chat box is put in that chat's draft while the main box holds its own copy.
describe('words added to a chat while the message box holds an older draft of it', () => {
  it('survive coming back to that chat', () => {
    const wrap = (id: string) => <ChatProvider><SkillProvider><InputBar sessionId={id} provider="native" /></SkillProvider></ChatProvider>;
    const { rerender } = render(wrap('held'));
    const input = () => screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;
    fireEvent.change(input(), { target: { value: 'older words' } });
    rerender(wrap('other'));
    act(() => addToStoredDraft('held', { text: '', attachments: ['/p/recording.wav'] }));
    rerender(wrap('held'));
    expect(input().value).toBe('older words');
    expect(screen.getByText('recording.wav')).toBeTruthy();
  });
});
