// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import React from 'react';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, act } from '@testing-library/react';
import { ChatProvider, useChatDispatch, useChatStore, useChatState } from '../state/chat-context';
import { SkillProvider } from '../state/skill-context';
import InputBar, { InputBarHandle } from './InputBar';
import QueuedMessagesStrip from './QueuedMessagesStrip';
import { EscCloseProvider } from '../hooks/use-esc-close';
import { Dialog } from './ui/Dialog';
import { buildContextMenu } from './context-menu/build-menu';
import type { VoiceEvent, VoiceReadiness } from '../../shared/voice-types';
import { queueBrowserStorage } from '../../../tests/helpers/queue-browser-storage';
import { flushRecoveryDrafts, writeRecoveryDraft } from '../state/draft-recovery';
import { getChatNotice, clearChatNotice, showChatNotice } from '../state/chat-notice-store';
import { MESSAGE_UNSURE } from '../utils/notice-words';
import { holdFirstMessage, claimFirstMessage } from '../state/past-chat-reader';

beforeEach(() => { flushRecoveryDrafts(); sessionStorage.clear(); });

// jsdom has no ResizeObserver, which the skill picker's useScrollFade needs.
class NoopResizeObserver {
  observe() {}
  unobserve() {}
  disconnect() {}
}

// QuickChips (rendered unconditionally by InputBar) reads skills through SkillProvider; empty lists are enough on mount.
const stubSkills = () => ({
  list: vi.fn().mockResolvedValue([]),
  getFavorites: vi.fn().mockResolvedValue([]),
  getChips: vi.fn().mockResolvedValue([]),
  getCuratedDefaults: vi.fn().mockResolvedValue([]),
});

// Default bridge every composer needs; a describe overrides `window.claude` in its own beforeEach when it needs more.
beforeEach(() => {
  (global as any).ResizeObserver = NoopResizeObserver;
  (window as any).claude = { native: { supported: true, send: vi.fn() }, session: { sendInput: vi.fn() }, skills: stubSkills() };
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

// Drive the real reducer/selectors for Stop visibility rather than mocking chat state.
beforeEach(()=>{Object.defineProperty(window,'localStorage',{value:queueBrowserStorage(),configurable:true});});
let capturedDispatch: ((a: any) => void) | null = null;
function DispatchCapture() {
  capturedDispatch = useChatDispatch();
  return null;
}

describe('InputBar — something shared in from another phone app', () => {
  beforeEach(() => {
    (global as any).ResizeObserver = NoopResizeObserver;
    (window as any).claude = {
      native: { supported: true, send: vi.fn() },
      session: { sendInput: vi.fn() },
      skills: {
        list: vi.fn().mockResolvedValue([]), getFavorites: vi.fn().mockResolvedValue([]),
        getChips: vi.fn().mockResolvedValue([]), getCuratedDefaults: vi.fn().mockResolvedValue([]),
      },
    };
  });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });

  it('lands after what was typed, with its file attached, and is not sent', () => {
    const ref = React.createRef<InputBarHandle>();
    render(<ChatProvider><SkillProvider><InputBar ref={ref} sessionId="sess-share" provider="native" /></SkillProvider></ChatProvider>);
    const box = screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;
    fireEvent.change(box, { target: { value: 'what is this' } });
    act(() => ref.current!.addShared('sess-share', 'https://example.com/a', ['/data/x/photo.jpg']));
    expect(box.value).toBe('what is this\n\nhttps://example.com/a');
    expect(ref.current!.readDraftPayload().attachments).toEqual(['/data/x/photo.jpg']);
    expect((window as any).claude.native.send).not.toHaveBeenCalled();
  });

  it("goes to a chat that is not on screen without touching this one's box", () => {
    const ref = React.createRef<InputBarHandle>();
    render(<ChatProvider><SkillProvider><InputBar ref={ref} sessionId="sess-share" provider="native" /></SkillProvider></ChatProvider>);
    act(() => ref.current!.addShared('sess-other', 'words', []));
    expect((screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement).value).toBe('');
    expect(ref.current!.readDraftPayload('sess-other').text).toBe('words');
  });
});

describe('InputBar — context-menu image paste', () => {
  const saveClipboardImage = vi.fn<() => Promise<string | null>>();

  beforeEach(() => {
    (global as any).ResizeObserver = NoopResizeObserver;
    saveClipboardImage.mockReset();
    (window as any).claude = {
      native: { supported: true, send: vi.fn().mockResolvedValue({ status: 'sent' }) },
      session: { sendInput: vi.fn() },
      dialog: { saveClipboardImage },
      skills: stubSkills(),
    };
  });

  afterEach(() => {
    clearChatNotice('sess-1');
    cleanup();
    vi.restoreAllMocks();
    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    Object.defineProperty(document, 'execCommand', { value: undefined, configurable: true });
  });

  function renderComposer() {
    render(
      <ChatProvider>
        <SkillProvider>
          <InputBar sessionId="sess-1" provider="native" />
        </SkillProvider>
      </ChatProvider>,
    );
    return screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;
  }

  // WHY (decisions "Applied from earlier rules"): dragging a file in shows the session-tab drop
  // highlight; a drag carrying no files (a session pill) does not, and the drop clears it.
  it('lights the file-drag highlight only for drags carrying files', () => {
    const box = renderComposer();
    const container = box.closest('.input-bar-container') as HTMLElement;
    const files = { types: ['Files'], files: [] };
    fireEvent.dragEnter(container, { dataTransfer: { types: ['text/plain'] } });
    expect(container.querySelector('[data-file-drop-highlight]')).toBeNull();
    fireEvent.dragEnter(container, { dataTransfer: files });
    expect(container.querySelector('[data-file-drop-highlight]')).not.toBeNull();
    fireEvent.drop(container, { dataTransfer: files });
    expect(container.querySelector('[data-file-drop-highlight]')).toBeNull();
  });

  // WHY: Electron removed File.path, so a drop must resolve paths through dialog.pathForFile
  // (webUtils in the preload). Without it every dropped file was silently ignored on desktop.
  it('attaches a dropped file using the preload path bridge', async () => {
    const pathForFile = vi.fn(() => '/home/me/report.pdf');
    (window as any).claude.dialog.pathForFile = pathForFile;
    const box = renderComposer();
    const container = box.closest('.input-bar-container') as HTMLElement;
    const file = new File(['x'], 'report.pdf');   // no .path, like modern Electron
    fireEvent.drop(container, { dataTransfer: { types: ['Files'], files: [file] } });
    expect(pathForFile).toHaveBeenCalledWith(file);
    expect(await screen.findByRole('button', { name: 'Remove report.pdf' })).toBeInTheDocument();
  });

  // WHY: in a browser a picture dragged from the conversation also reports "Files"; letting it go must not attach it again.
  it('ignores something dragged from within the app itself, and takes outside files again afterwards', () => {
    const box = renderComposer();
    const container = box.closest('.input-bar-container') as HTMLElement;
    const picture = document.body.appendChild(document.createElement('img'));
    const file = Object.assign(new File(['x'], 'shown.png'), { path: '/tmp/shown.png' });
    fireEvent.dragStart(picture);
    fireEvent.drop(container, { dataTransfer: { types: ['Files'], files: [file] } });
    expect(screen.queryByRole('button', { name: 'Remove shown.png' })).toBeNull();
    fireEvent.dragEnd(picture);
    fireEvent.drop(container, { dataTransfer: { types: ['Files'], files: [file] } });
    expect(screen.getByRole('button', { name: 'Remove shown.png' })).toBeInTheDocument();
    picture.remove();
  });

  it('still reads File.path when there is no preload bridge (remote/Android)', async () => {
    const box = renderComposer();
    const container = box.closest('.input-bar-container') as HTMLElement;
    const file = Object.assign(new File(['x'], 'old.txt'), { path: '/tmp/old.txt' });
    fireEvent.drop(container, { dataTransfer: { types: ['Files'], files: [file] } });
    expect(await screen.findByRole('button', { name: 'Remove old.txt' })).toBeInTheDocument();
  });

  it('atomically fills exact queued text and attachment chips once before React paints and refuses a newer draft/session', () => {
    const ref=React.createRef<InputBarHandle>();
    const composer=(id:string)=><ChatProvider><SkillProvider><InputBar ref={ref} sessionId={id} provider="claude" /></SkillProvider></ChatProvider>;
    const rendered=render(composer('sess-1'));const before=ref.current!.queueDraftSnapshot();
    act(()=>{expect(ref.current!.fillQueuedDraftIfCurrent(before,'é\nexact',['/tmp/queued.png'])).toBe(true);expect(ref.current!.fillQueuedDraftIfCurrent(before,'overwritten',[])).toBe(false);});
    expect(screen.getByPlaceholderText('Message your assistant...')).toHaveValue('é\nexact');expect(screen.getByRole('button',{name:'Remove queued.png'})).toBeInTheDocument();
    const old=ref.current!.queueDraftSnapshot();rendered.rerender(composer('sess-2'));
    act(()=>{expect(ref.current!.fillQueuedDraftIfCurrent(old,'old session',[])).toBe(false);});
    const empty=ref.current!.queueDraftSnapshot();fireEvent.change(screen.getByPlaceholderText('Message your assistant...'),{target:{value:'new user draft'}});
    act(()=>{expect(ref.current!.fillQueuedDraftIfCurrent(empty,'late edit',[])).toBe(false);});
    expect(screen.getByPlaceholderText('Message your assistant...')).toHaveValue('new user draft');
  });

  it('persists a transferred text/file draft before returning success and restores it after actual composer reload',()=>{
    const ref=React.createRef<InputBarHandle>();const composer=<ChatProvider><SkillProvider><InputBar ref={ref} sessionId="persisted" provider="claude" /></SkillProvider></ChatProvider>;
    const mounted=render(composer);act(()=>expect(ref.current!.fillQueuedDraftIfCurrent(ref.current!.queueDraftSnapshot(),'durable é\ntext',['/tmp/durable.png'])).toBe(true));
    expect(JSON.parse(window.localStorage.getItem('youcoded:queue-transfer-draft:persisted')!)).toEqual({text:'durable é\ntext',files:['/tmp/durable.png']});
    mounted.unmount();render(composer);expect(screen.getByPlaceholderText('Message your assistant...')).toHaveValue('durable é\ntext');expect(screen.getByRole('button',{name:'Remove durable.png'})).toBeInTheDocument();
  });
  it('keeps crash-recovered text and files authoritative against a late queue edit', () => {
    writeRecoveryDraft('composer:recovered', { text: 'unsent crash draft', attachments: ['/tmp/recovered.png'] });
    flushRecoveryDrafts();
    const ref = React.createRef<InputBarHandle>();
    render(<ChatProvider><SkillProvider><InputBar ref={ref} sessionId="recovered" provider="claude" /></SkillProvider></ChatProvider>);
    const before = ref.current!.queueDraftSnapshot();
    expect(before.empty).toBe(false);
    act(() => { expect(ref.current!.fillQueuedDraftIfCurrent(before, 'late queued text', [])).toBe(false); });
    expect(screen.getByPlaceholderText('Message your assistant...')).toHaveValue('unsent crash draft');
    expect(screen.getByRole('button', { name: 'Remove recovered.png' })).toBeInTheDocument();
  });

  it('does not transfer ownership if durable draft storage fails',()=>{
    const ref=React.createRef<InputBarHandle>();render(<ChatProvider><SkillProvider><InputBar ref={ref} sessionId="blocked" provider="claude" /></SkillProvider></ChatProvider>);
    const set=vi.spyOn(window.localStorage,'setItem').mockImplementation(()=>{throw Error('quota');});
    expect(()=>ref.current!.fillQueuedDraftIfCurrent(ref.current!.queueDraftSnapshot(),'not durable',['/tmp/a'])).toThrow('quota');expect(ref.current!.queueDraftSnapshot().empty).toBe(true);set.mockRestore();
  });
  it('stages the saved image path as a visible attachment', async () => {
    saveClipboardImage.mockResolvedValue('/tmp/context-paste.png');
    renderComposer();

    act(() => { window.dispatchEvent(new CustomEvent('youcoded:composer-paste-image')); });

    await waitFor(() => expect(saveClipboardImage).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole('button', { name: 'Remove context-paste.png' })).toBeInTheDocument();
  });

  it('quietly leaves attachments unchanged when saving returns null', async () => {
    saveClipboardImage.mockResolvedValue(null);
    renderComposer();

    act(() => { window.dispatchEvent(new CustomEvent('youcoded:composer-paste-image')); });

    await waitFor(() => expect(saveClipboardImage).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('button', { name: /^Remove / })).not.toBeInTheDocument();
  });

  // A clipboard as the browser hands it to a paste event: the listed items plus getData by type.
  const clipboard = (types: string[], data: Record<string, string> = {}) => ({
    items: types.map((type) => ({ type, kind: type.startsWith('image/') ? 'file' : 'string' })),
    getData: (type: string) => data[type] ?? '',
  });

  it('Ctrl+V of a browser "Copy image" (picture plus an <img> snippet) attaches the picture', async () => {
    saveClipboardImage.mockResolvedValue('/tmp/chrome-copy.png');
    const box = renderComposer();
    fireEvent.paste(box, { clipboardData: clipboard(['text/html', 'image/png'], { 'text/html': '<meta charset="utf-8"><img src="https://example.com/cat.png" alt="cat">' }) });
    await waitFor(() => expect(saveClipboardImage).toHaveBeenCalledTimes(1));
    expect(await screen.findByRole('button', { name: 'Remove chrome-copy.png' })).toBeInTheDocument();
  });

  it('Ctrl+V of a picture hands the pasted file itself to the bridge (the phone route)', async () => {
    saveClipboardImage.mockResolvedValue('/tmp/uploads/phone.png');
    const box = renderComposer();
    const file = new File([new Uint8Array([1])], 'image.png', { type: 'image/png' });
    fireEvent.paste(box, { clipboardData: { items: [{ type: 'image/png', kind: 'file', getAsFile: () => file }], getData: () => '' } });
    await waitFor(() => expect(saveClipboardImage).toHaveBeenCalledWith(file, expect.any(Function)));
    expect(await screen.findByRole('button', { name: 'Remove phone.png' })).toBeInTheDocument();
  });

  it('a picture paste that the bridge answers with undefined shows no failure notice', async () => {
    saveClipboardImage.mockResolvedValue(undefined as any);
    const box = renderComposer();
    fireEvent.paste(box, { clipboardData: clipboard(['image/png']) });
    await waitFor(() => expect(saveClipboardImage).toHaveBeenCalledTimes(1));
    expect(screen.queryByRole('button', { name: /^Remove / })).not.toBeInTheDocument();
    expect(screen.queryByText(/couldn.t attach/i)).not.toBeInTheDocument();
  });

  it('a text paste never calls the picture bridge', () => {
    const box = renderComposer();
    fireEvent.paste(box, { clipboardData: clipboard(['text/plain'], { 'text/plain': 'hello' }) });
    expect(saveClipboardImage).not.toHaveBeenCalled();
  });

  it('keeps text precedence through the real composer menu and never invokes the image bridge', async () => {
    const readText = vi.fn().mockResolvedValue('pasted words');
    Object.defineProperty(navigator, 'clipboard', { value: { readText }, configurable: true });
    const execCommand = vi.fn();
    Object.defineProperty(document, 'execCommand', { value: execCommand, configurable: true });
    const textarea = renderComposer();
    fireEvent.change(textarea, { target: { value: 'draft' } });
    textarea.setSelectionRange(1, 4);
    const paste = buildContextMenu(textarea)?.find((entry) => entry.type === 'item' && entry.id === 'paste');
    textarea.setSelectionRange(0, 0);

    await act(async () => { if (paste?.type === 'item') await paste.run(); });

    expect(execCommand).toHaveBeenCalledWith('insertText', false, 'pasted words');
    expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([1, 4]);
    expect(saveClipboardImage).not.toHaveBeenCalled();
  });
});

describe('InputBar native send — failure keeps the draft (reviewer Critical fix)', () => {
  beforeEach(() => {
    (global as any).ResizeObserver = NoopResizeObserver;
    (window as any).claude = {
      native: {
        supported: true,
        send: vi.fn(),
      },
      session: {
        sendInput: vi.fn(),
      },
      skills: stubSkills(),
    };
  });

  it('restores the typed draft and shows a toast when the ack is failed', async () => {
    // Deferred so we control exactly when the ack resolves, mirroring the
    // real ~ms local-IPC round-trip send() races against.
    let resolveAck: (v: any) => void;
    const ack = new Promise((resolve) => { resolveAck = resolve; });
    (window as any).claude.native.send.mockReturnValue(ack);

    const onToast = vi.fn();
    render(
      <ChatProvider>
        <SkillProvider>
          <InputBar sessionId="sess-1" provider="native" onToast={onToast} />
        </SkillProvider>
      </ChatProvider>,
    );

    const textarea = screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'hello world' } });
    expect(textarea.value).toBe('hello world');

    const sendButton = screen.getByRole('button', { name: 'Send message' });
    fireEvent.click(sendButton);

    // send() runs synchronously: sendMessage returns true immediately (before
    // the ack settles) so the textarea clears right away, same as every other
    // provider path — this is the observable BEFORE the fix.
    expect(textarea.value).toBe('');

    // Now the ack resolves 'failed' — the bug: without the fix the draft
    // stays lost. With the fix, the failure branch refills it.
    resolveAck!({ status: 'failed', reason: 'not-live' });

    await waitFor(() => {
      expect(onToast).toHaveBeenCalledWith(
        'This session is no longer running. Start or resume it to send messages.',
      );
    });
    await waitFor(() => {
      expect(textarea.value).toBe('hello world');
    });
  });

  it('returns a message refused during manual compaction to the draft with an accurate reason', async () => {
    (window as any).claude.native.send.mockResolvedValue({ status: 'failed', reason: 'compacting' });
    const onToast = vi.fn();
    render(<ChatProvider><SkillProvider><InputBar sessionId="sess-1" provider="native" onToast={onToast} /></SkillProvider></ChatProvider>);
    const textarea = screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'keep this message' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    await waitFor(() => expect(textarea.value).toBe('keep this message'));
    expect(onToast).toHaveBeenCalledWith('The conversation is being summarized. Wait for it to finish, then send your message.');
  });

  it('a message Antigravity refused for want of a sign-in is back in the box with its picture and file, and the notice says why', async () => {
    (window as any).claude.native.send.mockResolvedValue({ status: 'failed', reason: 'signed-out' });
    writeRecoveryDraft('composer:agy-1', { text: 'look at these', attachments: ['/tmp/cat.png', '/tmp/notes.txt'] });
    const onToast = vi.fn();
    render(<ChatProvider><SkillProvider><InputBar sessionId="agy-1" provider="antigravity" onToast={onToast} /></SkillProvider></ChatProvider>);
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    await waitFor(() => expect(onToast).toHaveBeenCalledWith("Antigravity says you are not signed in. Your message wasn't sent. It's still in the box."));
    expect(screen.getByPlaceholderText('Message your assistant...')).toHaveValue('look at these');
    for (const name of ['cat.png', 'notes.txt']) expect(screen.getByRole('button', { name: `Remove ${name}` })).toBeInTheDocument();
  });

  // A past chat continued on the phone (state/past-chat-reader.ts): the first message waits until the restarted
  // chat's box is ready, then goes out through the box's own send, exactly once, reusing the bubble's send id.
  it('sends a message held from a past chat once the restarted chat is ready, under the bubble already drawn', async () => {
    (window as any).claude.native.send.mockResolvedValue({ status: 'sent' });
    const tree = (disabled: boolean) => <ChatProvider><SkillProvider><InputBar sessionId="reader-tab" provider="native" disabled={disabled} /></SkillProvider></ChatProvider>;
    const { rerender } = render(tree(true));
    holdFirstMessage('conv-1', { words: 'pick up where we left off', paths: [], sendId: 'send-held-1' });
    act(() => claimFirstMessage('conv-1', 'reader-tab'));
    // settle: still starting, so nothing goes out yet
    await act(async () => {});
    expect((window as any).claude.native.send).not.toHaveBeenCalled();
    rerender(tree(false));
    await waitFor(() => expect((window as any).claude.native.send).toHaveBeenCalledOnce());
    const call = JSON.stringify((window as any).claude.native.send.mock.calls[0]);
    expect(call).toContain('pick up where we left off');
    expect(call).toContain('send-held-1');
    rerender(tree(false));
    // settle: taken once, so a later render sends nothing more
    await act(async () => {});
    expect((window as any).claude.native.send).toHaveBeenCalledOnce();
  });

  // On a past chat's tab, Send draws the bubble at once and hands the message over; nothing goes to a session.
  it('on a past chat, Send draws the bubble and hands the message over instead of sending', async () => {
    const onSendInstead = vi.fn(() => true) as any;
    let store!: ReturnType<typeof useChatStore>;
    function CaptureStore() {
      store = useChatStore();
      React.useEffect(() => { store.dispatch({ type: 'SESSION_INIT', sessionId: 'past:conv-9' }); }, []);
      return null;
    }
    render(<ChatProvider><CaptureStore /><SkillProvider><InputBar sessionId="past:conv-9" provider="claude" onSendInstead={onSendInstead} /></SkillProvider></ChatProvider>);
    const input = screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: 'carry on' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    expect(onSendInstead).toHaveBeenCalledOnce();
    const held = onSendInstead.mock.calls[0][0];
    expect(held.words).toBe('carry on');
    const timeline = store.getState().get('past:conv-9')!.timeline;
    expect(timeline.some((e: any) => e.kind === 'user' && e.pending && e.sendId === held.sendId)).toBe(true);
    expect((window as any).claude.session.sendInput).not.toHaveBeenCalled();
    expect(input.value).toBe('');
  });

  // A chat moved to another window: the computer asks this box for the unsent words, then tells it the chat left.
  it('hands an unsent message to a moving chat, and shows the returned one when the chat comes back', async () => {
    const ref = React.createRef<InputBarHandle>();
    const tree = (id: string, initialInput?: string) => <ChatProvider><SkillProvider><InputBar ref={ref} sessionId={id} provider="native" initialInput={initialInput} /></SkillProvider></ChatProvider>;
    const { rerender } = render(tree('moving', 'opening words'));
    const box = () => screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;
    fireEvent.change(box(), { target: { value: 'half typed' } });
    const ask = (window as any).__youcodedMovingDraft as (id: string) => unknown;
    expect(ask('moving')).toEqual({ text: 'half typed', attachments: [] });
    act(() => ref.current!.releaseDraft('moving', true));
    rerender(tree('stays'));
    expect(box().value).toBe('');
    expect(ask('stays')).toEqual({ text: '', attachments: [] });
    expect(ask('moving')).toEqual({ text: '', attachments: [] });
    rerender(tree('moving', 'typed over there'));
    expect(box().value).toBe('typed over there');
  });

  it('keeps the box when the words could not be carried', () => {
    const ref = React.createRef<InputBarHandle>();
    const tree = (id: string) => <ChatProvider><SkillProvider><InputBar ref={ref} sessionId={id} provider="native" /></SkillProvider></ChatProvider>;
    const { rerender } = render(tree('kept'));
    const box = () => screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;
    fireEvent.change(box(), { target: { value: 'still here' } });
    act(() => ref.current!.releaseDraft('kept', false));
    rerender(tree('other'));
    rerender(tree('kept'));
    expect(box().value).toBe('still here');
  });

  it('on a past chat that cannot continue here, says why and keeps the words', () => {
    const onToast = vi.fn();
    render(<ChatProvider><SkillProvider><InputBar sessionId="past:conv-8" provider="claude" onToast={onToast}
      onSendInstead={() => 'Project folder not on this device'} /></SkillProvider></ChatProvider>);
    const input = screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: 'carry on' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    expect(onToast).toHaveBeenCalledWith('Project folder not on this device');
    expect(input.value).toBe('carry on');
  });

  it('keeps a refused earlier message and its files recoverable when a newer draft already exists', async () => {
    let finish!: (value: unknown) => void;
    (window as any).claude.native.send.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    let store!: ReturnType<typeof useChatStore>;
    function CaptureStore() {
      store = useChatStore();
      React.useEffect(() => { store.dispatch({ type: 'SESSION_INIT', sessionId: 'refused-draft' }); }, []);
      return null;
    }
    render(<ChatProvider><CaptureStore /><SkillProvider><InputBar sessionId="refused-draft" provider="native" initialAttachments={['/project/first.png']} /></SkillProvider></ChatProvider>);
    const input = screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: 'first message' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    fireEvent.change(input, { target: { value: 'second draft' } });
    finish({ status: 'failed', reason: 'initializing' });
    await waitFor(() => {
      const rows = store.getState().get('refused-draft')!.timeline;
      expect(rows).toContainEqual(expect.objectContaining({ kind: 'user', sendNote: 'not-sent', message: expect.objectContaining({
        content: '/project/first.png first message', attachments: ['/project/first.png'],
      }) }));
    });
    expect(input.value).toBe('second draft');
    expect(store.getState().get('refused-draft')!.isThinking).toBe(false);
    expect((window as any).claude.native.send).toHaveBeenCalledOnce();
  });

  it('does not restore a refused earlier message into a different session composer', async () => {
    let finish!: (value: unknown) => void;
    (window as any).claude.native.send.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    let store!: ReturnType<typeof useChatStore>;
    function CaptureStore() {
      store = useChatStore();
      React.useEffect(() => { for (const id of ['old-chat', 'new-chat']) store.dispatch({ type: 'SESSION_INIT', sessionId: id }); }, []);
      return null;
    }
    const tree = (id: string) => <ChatProvider><CaptureStore /><SkillProvider><InputBar sessionId={id} provider="native" /></SkillProvider></ChatProvider>;
    const { rerender } = render(tree('old-chat'));
    const input = screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: 'belongs to the old chat' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    rerender(tree('new-chat'));
    finish({ status: 'failed', reason: 'changed' });
    await waitFor(() => expect(store.getState().get('old-chat')!.timeline).toContainEqual(expect.objectContaining({
      kind: 'user', sendNote: 'not-sent', message: expect.objectContaining({ content: 'belongs to the old chat' }),
    })));
    expect(input.value).toBe('');
    expect(store.getState().get('new-chat')!.timeline).toEqual([]);
  });

  it('does NOT clobber newer text the user typed during the ack round-trip', async () => {
    let resolveAck: (v: any) => void;
    const ack = new Promise((resolve) => { resolveAck = resolve; });
    (window as any).claude.native.send.mockReturnValue(ack);

    const onToast = vi.fn();
    render(
      <ChatProvider>
        <SkillProvider>
          <InputBar sessionId="sess-1" provider="native" onToast={onToast} />
        </SkillProvider>
      </ChatProvider>,
    );

    const textarea = screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'first message' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    expect(textarea.value).toBe('');

    // User starts typing a NEW message while the first send's ack is still in flight.
    fireEvent.change(textarea, { target: { value: 'second draft' } });

    resolveAck!({ status: 'failed', reason: 'queue-full' });

    await waitFor(() => {
      expect(onToast).toHaveBeenCalled();
    });
    // The guard (`cur.trim() ? cur : ...`) must have refused to overwrite —
    // the newer draft survives, the lost first message does not reappear.
    expect(textarea.value).toBe('second draft');
  });

  it('restores the draft and shows a toast when the invoke REJECTS (final-review fix)', async () => {
    // The IPC call itself throwing (version skew, dropped remote socket) must not lose the draft silently.
    let rejectAck: (err: unknown) => void;
    const ack = new Promise((_resolve, reject) => { rejectAck = reject; });
    (window as any).claude.native.send.mockReturnValue(ack);

    const onToast = vi.fn();
    render(
      <ChatProvider>
        <SkillProvider>
          <InputBar sessionId="sess-1" provider="native" onToast={onToast} />
        </SkillProvider>
      </ChatProvider>,
    );

    const textarea = screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'hello world' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    expect(textarea.value).toBe('');

    rejectAck!(new Error('invoke rejected'));

    // A rejected invoke is an unanswered send, not a refused one (over remote access it may be a timeout and
    // still have run): same copy as an empty ack, and the draft is restored.
    await waitFor(() => {
      expect(getChatNotice('sess-1')?.text).toBe(MESSAGE_UNSURE); // the chat's own strip (waiting-notice T2)
    });
    await waitFor(() => {
      expect(textarea.value).toBe('hello world');
    });
  });
});

// InputBar puts the stop button in the composer row, gated on isThinking && attentionState 'ok'.
// The button's own behaviour is covered by StopButton.test.tsx.
describe('InputBar — stop button (Task 10 placement)', () => {
  beforeEach(() => {
    (global as any).ResizeObserver = NoopResizeObserver;
    capturedDispatch = null;
    (window as any).claude = {
      native: {
        supported: true,
        send: vi.fn(),
        interrupt: vi.fn(),
      },
      session: {
        sendInput: vi.fn(),
      },
      skills: stubSkills(),
    };
  });

  function renderInputBar(provider: 'claude' | 'native' = 'claude') {
    render(
      <ChatProvider>
        <SkillProvider>
          <DispatchCapture />
          <InputBar sessionId="sess-1" provider={provider} />
        </SkillProvider>
      </ChatProvider>,
    );
  }

  it('hides the stop button while the session is idle', () => {
    renderInputBar();
    expect(screen.queryByRole('button', { name: 'Stop generating' })).not.toBeInTheDocument();
  });

  it('shows the stop button once the session starts thinking with ok attention', () => {
    renderInputBar();
    // SESSION_INIT first — USER_PROMPT is a no-op against a session absent
    // from the map (mirrors useSessionAttention.test.tsx's seeding idiom).
    act(() => { capturedDispatch!({ type: 'SESSION_INIT', sessionId: 'sess-1' }); });
    act(() => {
      capturedDispatch!({ type: 'USER_PROMPT', sessionId: 'sess-1', content: 'hi', timestamp: 1 });
    });
    expect(screen.getByRole('button', { name: 'Stop generating' })).toBeInTheDocument();
  });

  // 'stuck' is the stall warning on a still-generating turn, so it keeps the button; an ENDED turn loses it.
  it('keeps the stop button through the stall warning and the parked card', () => {
    renderInputBar();
    act(() => { capturedDispatch!({ type: 'SESSION_INIT', sessionId: 'sess-1' }); });
    act(() => {
      capturedDispatch!({ type: 'USER_PROMPT', sessionId: 'sess-1', content: 'hi', timestamp: 1 });
    });
    act(() => {
      capturedDispatch!({
        type: 'TRANSCRIPT_THINKING_HEARTBEAT', sessionId: 'sess-1',
        stallWarning: { retryInMs: 15_000, willRetry: false },
      });
    });
    expect(screen.getByRole('button', { name: 'Stop generating' })).toBeInTheDocument();
    act(() => {
      capturedDispatch!({ type: 'TRANSCRIPT_THINKING_HEARTBEAT', sessionId: 'sess-1', stalled: true });
    });
    expect(screen.getByRole('button', { name: 'Stop generating' })).toBeInTheDocument();
  });

  // A Claude Code session reaches 'stuck' only through ATTENTION_STATE_CHANGED from the PTY classifier.
  // The button stays, and clicking it writes one ESC byte, same as the physical key.
  it('keeps the stop button when the PTY classifier flags a Claude Code session stuck', () => {
    renderInputBar('claude');
    act(() => { capturedDispatch!({ type: 'SESSION_INIT', sessionId: 'sess-1' }); });
    act(() => {
      capturedDispatch!({ type: 'USER_PROMPT', sessionId: 'sess-1', content: 'hi', timestamp: 1 });
    });
    act(() => {
      capturedDispatch!({ type: 'ATTENTION_STATE_CHANGED', sessionId: 'sess-1', state: 'stuck' });
    });
    const stop = screen.getByRole('button', { name: 'Stop generating' });
    // Send is still there beside it — the stop control never replaces it, so
    // nothing the user could otherwise do is blocked by this change.
    expect(screen.getByRole('button', { name: 'Send message' })).toBeInTheDocument();
    fireEvent.click(stop);
    expect((window as any).claude.session.sendInput).toHaveBeenCalledWith('sess-1', '\x1b');
  });

  // Visibility and motion differ: the button glows only while the turn works, and holds still while stuck
  // or while a permission card waits.
  it('glows the stop button only while the turn is working', () => {
    renderInputBar('claude');
    const glowing = () => screen.getByRole('button', { name: 'Stop generating' }).classList.contains('stop-live');
    act(() => { capturedDispatch!({ type: 'SESSION_INIT', sessionId: 'sess-1' }); });
    act(() => {
      capturedDispatch!({ type: 'USER_PROMPT', sessionId: 'sess-1', content: 'hi', timestamp: 1 });
    });
    expect(glowing()).toBe(true);
    act(() => { capturedDispatch!({ type: 'ATTENTION_STATE_CHANGED', sessionId: 'sess-1', state: 'stuck' }); });
    expect(glowing()).toBe(false);
    act(() => { capturedDispatch!({ type: 'ATTENTION_STATE_CHANGED', sessionId: 'sess-1', state: 'ok' }); });
    expect(glowing()).toBe(true);
    act(() => {
      capturedDispatch!({ type: 'PERMISSION_REQUEST', sessionId: 'sess-1', toolName: 'Bash', input: { command: 'ls' }, requestId: 'req-1' });
    });
    expect(glowing()).toBe(false);
  });

  it('hides the stop button once the turn has ENDED (provider error)', () => {
    renderInputBar();
    act(() => { capturedDispatch!({ type: 'SESSION_INIT', sessionId: 'sess-1' }); });
    act(() => {
      capturedDispatch!({ type: 'USER_PROMPT', sessionId: 'sess-1', content: 'hi', timestamp: 1 });
    });
    act(() => {
      capturedDispatch!({ type: 'NATIVE_SESSION_ERROR', sessionId: 'sess-1', message: 'boom' });
    });
    expect(screen.queryByRole('button', { name: 'Stop generating' })).not.toBeInTheDocument();
  });

  it('keeps Stop beside native busy queued input, with only Edit and Cancel on its queued row', () => {
    const onEdit = vi.fn();
    const onCancel = vi.fn();
    function QueuedFromStore() {
      const state = useChatState('sess-1');
      return <QueuedMessagesStrip queuedMessages={state.queuedMessages} onEdit={onEdit} onCancel={onCancel} />;
    }
    render(
      <ChatProvider>
        <SkillProvider>
          <DispatchCapture />
          <InputBar sessionId="sess-1" provider="native" />
          <QueuedFromStore />
        </SkillProvider>
      </ChatProvider>,
    );
    act(() => {
      capturedDispatch!({ type: 'SESSION_INIT', sessionId: 'sess-1' });
      capturedDispatch!({ type: 'USER_PROMPT', sessionId: 'sess-1', content: 'first action', timestamp: 1 });
      capturedDispatch!({ type: 'QUEUE_SYNCED', sessionId: 'sess-1', queue: [{ queueId: 'q-1', content: 'follow up', timestamp: 2 }] });
    });
    const stop = screen.getByRole('button', { name: 'Stop generating' });
    expect(stop).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Send message' })).toBeInTheDocument();
    const strip = screen.getByLabelText('Queued messages');
    const queuedActions = () => [...strip.querySelectorAll('button')].map(button => button.getAttribute('aria-label'));
    // An exact DOM inventory detects any extra urgent-send control, regardless
    // of its label. The separate forbidden-name check catches one elsewhere.
    const expected = ['Edit queued message', 'Cancel queued message'];
    expect(queuedActions()).toEqual(expected);
    const injected = document.createElement('button');
    injected.setAttribute('aria-label', 'Send now');
    strip.append(injected);
    expect(() => expect(queuedActions()).toEqual(expected)).toThrow();
    injected.remove();
    expect(screen.queryByRole('button', { name: /send now|after this finishes|stop and send|steer|urgent|priority/i })).not.toBeInTheDocument();
    fireEvent.click(stop);
    expect((window as any).claude.native.interrupt).toHaveBeenCalledWith('sess-1');
    expect((window as any).claude.session.sendInput).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Edit queued message' }));
    fireEvent.click(screen.getByRole('button', { name: 'Cancel queued message' }));
    expect(onEdit).toHaveBeenCalledWith('q-1', 'follow up');
    expect(onCancel).toHaveBeenCalledWith('q-1');
    act(() => {
      capturedDispatch!({ type: 'PERMISSION_REQUEST', sessionId: 'sess-1', toolName: 'Bash', input: { command: 'build' }, requestId: 'req-1' });
    });
    expect(screen.getByRole('button', { name: 'Stop generating' })).toBeEnabled();
    expect(queuedActions()).toEqual(expected);
  });

  it('provider="native": click calls native.interrupt, never session.sendInput', () => {
    renderInputBar('native');
    act(() => { capturedDispatch!({ type: 'SESSION_INIT', sessionId: 'sess-1' }); });
    act(() => {
      capturedDispatch!({ type: 'USER_PROMPT', sessionId: 'sess-1', content: 'hi', timestamp: 1 });
    });
    fireEvent.click(screen.getByRole('button', { name: 'Stop generating' }));
    expect((window as any).claude.native.interrupt).toHaveBeenCalledWith('sess-1');
    expect((window as any).claude.session.sendInput).not.toHaveBeenCalled();
  });

  it('provider="claude": click sends a single ESC byte via session.sendInput', () => {
    renderInputBar('claude');
    act(() => { capturedDispatch!({ type: 'SESSION_INIT', sessionId: 'sess-1' }); });
    act(() => {
      capturedDispatch!({ type: 'USER_PROMPT', sessionId: 'sess-1', content: 'hi', timestamp: 1 });
    });
    fireEvent.click(screen.getByRole('button', { name: 'Stop generating' }));
    expect((window as any).claude.session.sendInput).toHaveBeenCalledWith('sess-1', '\x1b');
    expect((window as any).claude.native.interrupt).not.toHaveBeenCalled();
  });
});

// InputBarHandle, which App's Edit-refill uses: hasDraft is checked before removeQueued runs,
// fillDraft applied after it succeeds.
describe('InputBar — InputBarHandle hasDraft/fillDraft (Task 11)', () => {
  function renderWithRef() {
    const ref = React.createRef<InputBarHandle>();
    render(
      <ChatProvider>
        <SkillProvider>
          <InputBar ref={ref} sessionId="sess-1" provider="native" />
        </SkillProvider>
      </ChatProvider>,
    );
    return ref;
  }

  it('hasDraft() is false when empty or whitespace-only (trimmed), true once something is typed', () => {
    const ref = renderWithRef();
    const textarea = screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;
    expect(ref.current!.hasDraft()).toBe(false);
    fireEvent.change(textarea, { target: { value: '   ' } });
    expect(ref.current!.hasDraft()).toBe(false);
    fireEvent.change(textarea, { target: { value: 'a draft in progress' } });
    expect(ref.current!.hasDraft()).toBe(true);
  });

  it('hasDraft() counts an attached file with no words', () => {
    const ref = renderWithRef();
    act(() => { ref.current!.returnToDraft('sess-1', '', ['/home/u/report.pdf']); });
    expect(ref.current!.hasDraft()).toBe(true);
  });

  it('fillDraft() replaces the composer content and focuses it', () => {
    const ref = renderWithRef();
    const textarea = screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;
    act(() => { ref.current!.fillDraft('the edited queued message'); });
    expect(textarea.value).toBe('the edited queued message');
    expect(ref.current!.hasDraft()).toBe(true);
  });

  it('fillDraft() with files puts the words in the box and the files back as chips', () => {
    const ref = renderWithRef();
    const textarea = screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;
    act(() => { ref.current!.fillDraft('compare these', ['/home/u/report.pdf']); });
    expect(textarea.value).toBe('compare these');
    expect(ref.current!.readDraftPayload()).toEqual({ text: 'compare these', attachments: ['/home/u/report.pdf'] });
    expect(screen.getByText('report.pdf')).toBeTruthy();
  });
});

// A 'queued' native ack writes neither a timeline bubble nor a strip row from this screen: the computer announces its queue (QUEUE_SYNCED).
describe('InputBar native send — a queued ack draws nothing itself: the computer\'s queue does (one-core R5-4a)', () => {
  beforeEach(() => { capturedDispatch = null; });

  it('writes no strip row and no timeline entry for a queued ack (the host announces the queue to every screen)', async () => {
    (window as any).claude.native.send.mockResolvedValue({ status: 'queued', queueId: 'q-99' });

    let capturedStore: ReturnType<typeof useChatStore> | null = null;
    function StoreCapture() {
      capturedStore = useChatStore();
      return null;
    }

    render(
      <ChatProvider>
        <SkillProvider>
          <DispatchCapture />
          <StoreCapture />
          <InputBar sessionId="sess-1" provider="native" />
        </SkillProvider>
      </ChatProvider>,
    );
    act(() => { capturedDispatch!({ type: 'SESSION_INIT', sessionId: 'sess-1' }); });

    const textarea = screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: 'queue me' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));

    await waitFor(() => expect((window as any).claude.native.send).toHaveBeenCalled());
    await act(async () => { await Promise.resolve(); });
    const session = capturedStore!.getState().get('sess-1')!;
    expect(session.timeline).toHaveLength(0);
    expect(session.queuedMessages).toEqual([]);
  });
});

// Voice prompting in the composer:
//  - Dictated words join typed text; still-changing words show separately from settled ones.
//  - Typing while the mic is open ends dictation and the typed text wins.
//  - Enter with the mic open only stops the mic; the Send and "Send anyway" buttons still send
//    (so the guard is on the key handlers, not inside send()).
//  - Holding space is walkie-talkie (350 ms); a tap types one space. Losing the box at any point,
//    even before it arms, closes the mic.
describe('InputBar — voice prompting (T9)', () => {
  let emit: (e: VoiceEvent) => void;
  let voiceBridge: Record<string, any>;

  function installVoice(status: VoiceReadiness = { state: 'ready', engine: 'Parakeet' }) {
    const handlers = new Set<(e: VoiceEvent) => void>();
    // No `sendAudio` / `micAccess`: this composer test is about what the box
    // does with the words, so the hook takes its phone-shaped path and never
    // reaches for a real microphone. The capture half is useVoiceInput's own test.
    voiceBridge = {
      status: vi.fn(async () => status),
      download: vi.fn(async () => {}),
      start: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      cancel: vi.fn(async () => {}),
      onEvent: (cb: (e: VoiceEvent) => void) => { handlers.add(cb); return () => { handlers.delete(cb); }; },
    };
    emit = (e: VoiceEvent) => { act(() => { handlers.forEach((h) => h(e)); }); };
    (window as any).claude.voice = voiceBridge;
  }

  beforeEach(() => {
    (global as any).ResizeObserver = NoopResizeObserver;
    (window as any).claude = {
      native: { supported: true, send: vi.fn().mockResolvedValue({ status: 'sent' }) },
      session: { sendInput: vi.fn() },
      skills: stubSkills(),
    };
    installVoice();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  async function renderComposer(props: Record<string, any> = {}) {
    render(
      <ChatProvider>
        <SkillProvider>
          <InputBar sessionId="sess-1" provider="native" {...props} />
        </SkillProvider>
      </ChatProvider>,
    );
    const textarea = screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;
    // The mic's label only becomes "Speak your message" once status() has
    // answered, so this is also the wait for readiness to arrive.
    await waitFor(() => screen.getByRole('button', { name: 'Speak your message' }));
    return textarea;
  }

  /** Tap the mic and wait for the composer to say it is listening. */
  async function startListening() {
    fireEvent.click(screen.getByRole('button', { name: 'Speak your message' }));
    await waitFor(() => screen.getByRole('button', { name: 'Stop listening' }));
  }

  it('merges dictation into the draft: settled words in the box, the newest ones beside them', async () => {
    const textarea = await renderComposer();
    await startListening();

    emit({ type: 'partial', committed: 'Send him the notes.', tail: 'and ask about' });
    // One value, two halves: the settled sentence plus the words still being
    // reconsidered, which the mirror layer draws grey.
    expect(textarea.value).toBe('Send him the notes. and ask about');

    emit({ type: 'final', text: 'Send him the notes. And ask about Friday.' });
    expect(textarea.value).toBe('Send him the notes. And ask about Friday. ');
  });

  it('dictation continues a half-typed draft instead of replacing it', async () => {
    const textarea = await renderComposer();
    fireEvent.change(textarea, { target: { value: 'Reply to Sam:' } });
    await startListening();

    emit({ type: 'partial', committed: 'tell him yes.', tail: '' });
    expect(textarea.value).toBe('Reply to Sam: tell him yes.');
  });

  it('switching chats ends dictation: the other chat keeps its own words and this one keeps what was heard', async () => {
    const box = (id: string) => <ChatProvider><SkillProvider><InputBar sessionId={id} provider="native" /></SkillProvider></ChatProvider>;
    const view = render(box('voice-b'));
    const textarea = screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;
    fireEvent.change(textarea, { target: { value: "B's unsent words" } });
    view.rerender(box('voice-a'));
    fireEvent.change(textarea, { target: { value: 'Draft A' } });
    await waitFor(() => screen.getByRole('button', { name: 'Speak your message' }));
    await startListening();
    emit({ type: 'partial', committed: 'spoken', tail: 'words' });
    expect(textarea.value).toBe('Draft A spoken words');

    view.rerender(box('voice-b'));
    expect(voiceBridge.cancel).toHaveBeenCalledTimes(1);
    emit({ type: 'partial', committed: 'spoken words and more', tail: '' });
    emit({ type: 'final', text: 'spoken words and more' });
    expect(textarea.value).toBe("B's unsent words");

    view.rerender(box('voice-a'));
    expect(textarea.value).toBe('Draft A spoken words');
  });

  it('typing while the mic is open ends dictation and keeps every word already in the box', async () => {
    // Type by appending to what is rendered (solid text AND grey tail). A whole-value replacement is a change
    // no keystroke produces, and passes whether the grey words are kept or dropped.
    const textarea = await renderComposer();
    await startListening();
    emit({ type: 'partial', committed: 'book the room.', tail: 'for Tuesday' });
    expect(textarea.value).toBe('book the room. for Tuesday');

    // One character typed at the end of everything on screen.
    fireEvent.change(textarea, { target: { value: 'book the room. for Tuesday!' } });

    expect(voiceBridge.cancel).toHaveBeenCalledTimes(1);
    // Nothing the user watched appear is taken away when they reach for the keyboard.
    expect(textarea.value).toBe('book the room. for Tuesday!');

    // And the words are solid now — a late partial cannot rewrite them.
    emit({ type: 'partial', committed: 'book the rum.', tail: '' });
    expect(textarea.value).toBe('book the room. for Tuesday!');
  });

  it('Enter stops the mic and sends NOTHING; a second Enter sends', async () => {
    const textarea = await renderComposer();
    await startListening();
    emit({ type: 'partial', committed: 'book the room.', tail: '' });

    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect(voiceBridge.stop).toHaveBeenCalledTimes(1);
    expect((window as any).claude.native.send).not.toHaveBeenCalled();
    expect(textarea.value).toBe('book the room.');

    // The engine's last word arrives, the mic is closed, and Enter is Enter again.
    emit({ type: 'final', text: 'Book the room.' });
    fireEvent.keyDown(textarea, { key: 'Enter' });
    expect((window as any).claude.native.send).toHaveBeenCalledTimes(1);
  });

  it('Enter pressed with the box unfocused also stops the mic (the window-level handler)', async () => {
    await renderComposer();
    await startListening();

    // Same key, the other handler: this one fires when focus is anywhere else
    // in the app, and it must make the same decision.
    fireEvent.keyDown(document.body, { key: 'Enter' });
    expect(voiceBridge.stop).toHaveBeenCalledTimes(1);
    expect((window as any).claude.native.send).not.toHaveBeenCalled();
  });

  /** The composer under the app's overlay stack, optionally with a popup open over it. */
  async function renderUnderStack(popup: boolean) {
    render(
      <EscCloseProvider>
        <ChatProvider>
          <SkillProvider>
            <InputBar sessionId="sess-1" provider="native" />
          </SkillProvider>
        </ChatProvider>
        {popup && <Dialog open onClose={() => {}} title="Session details" noScreen="test"><p>a popup</p></Dialog>}
      </EscCloseProvider>,
    );
    const textarea = screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;
    await waitFor(() => screen.getByRole('button', { name: 'Speak your message' }));
    fireEvent.change(textarea, { target: { value: 'a draft' } });
    textarea.blur();
    return textarea;
  }

  it('with no popup open, Enter on an empty spot still sends the draft', async () => {
    await renderUnderStack(false);
    fireEvent.keyDown(document.body, { key: 'Enter' });
    await waitFor(() => expect((window as any).claude.native.send).toHaveBeenCalledTimes(1));
  });

  it('with a popup open, Enter on an empty spot belongs to the popup: nothing is sent', async () => {
    // Enter must not send the draft behind a popup, or the popup's own Enter never runs.
    const textarea = await renderUnderStack(true);
    const ev = new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true });
    document.body.dispatchEvent(ev);
    expect(ev.defaultPrevented).toBe(false);
    expect((window as any).claude.native.send).not.toHaveBeenCalled();
    expect(textarea.value).toBe('a draft');
  });

  it('the Send BUTTON still sends while the mic is open — it never becomes a stop', async () => {
    const textarea = await renderComposer();
    fireEvent.change(textarea, { target: { value: 'send this now' } });
    await startListening();

    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));

    expect((window as any).claude.native.send).toHaveBeenCalledTimes(1);
    // It sends, and must not leave the mic open: the next words would refill the empty box.
    expect(voiceBridge.cancel).toHaveBeenCalled();
  });

  // Sending mid-sentence must not send the grey words and also leave them in the box.
  it('sending takes the dictation with it — no leftovers, no second copy', async () => {
    const textarea = await renderComposer();
    await startListening();
    emit({ type: 'partial', committed: 'Book the room.', tail: 'and tell' });
    await waitFor(() => expect((textarea as HTMLTextAreaElement).value).toContain('Book the room.'));

    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));

    expect((window as any).claude.native.send).toHaveBeenCalledTimes(1);
    // The box is empty afterwards — not holding the grey remainder.
    await waitFor(() => expect((textarea as HTMLTextAreaElement).value).toBe(''));
    // And a late word from the engine cannot re-fill it, because the dictation
    // was cancelled rather than left running.
    emit({ type: 'partial', committed: 'Book the room.', tail: 'and tell Sam' });
    await waitFor(() => expect((textarea as HTMLTextAreaElement).value).toBe(''));
  });

  // A second Enter during `finishing` (the last engine pass takes seconds) must not send and let the
  // late words refill the box.
  it('a second Enter during the finishing beat does not leave a duplicate draft', async () => {
    const textarea = await renderComposer();
    await startListening();
    emit({ type: 'partial', committed: 'Book the room.', tail: '' });
    await waitFor(() => expect((textarea as HTMLTextAreaElement).value).toContain('Book the room.'));

    fireEvent.keyDown(textarea, { key: 'Enter' });          // stops the mic
    fireEvent.keyDown(textarea, { key: 'Enter' });          // sends
    await waitFor(() => expect((window as any).claude.native.send).toHaveBeenCalled());
    emit({ type: 'final', text: 'Book the room.' });
    await waitFor(() => expect((textarea as HTMLTextAreaElement).value).toBe(''));
  });

  it('the "Send anyway" retry still sends while the mic is open', async () => {
    // The retry re-enters send() past the pending-prompt gate. If the Enter
    // guard had been put inside send(), this button would silently stop the
    // mic instead of sending — which is the failure this case exists to catch.
    let retry: (() => void) | null = null;
    const pendingSession = {
      activeTurnToolIds: [],
      toolCalls: new Map(),
      timeline: [{ kind: 'prompt', prompt: { promptId: 'p-1', completed: false } }],
    };
    const textarea = await renderComposer({
      provider: 'claude',
      getSessionState: () => pendingSession as any,
      onSendBlocked: (r: () => void) => { retry = r; },
    });

    fireEvent.change(textarea, { target: { value: 'push it through' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    expect(retry).toBeTypeOf('function');
    // Refused: the draft is still there.
    expect(textarea.value).toBe('push it through');

    await startListening();
    const sendInput = (window as any).claude.session.sendInput;
    sendInput.mockClear();
    act(() => { retry!(); });

    // One ESC (closing any live menu), then the message itself — a real send.
    // (The Claude Code path writes the text on a timer, so wait for it.)
    expect(sendInput).toHaveBeenCalledWith('sess-1', '\x1b');
    await waitFor(() => {
      // The message's write carries the send's id, so a phone that loses the connection right after can ask whether it arrived.
      expect(sendInput).toHaveBeenCalledWith('sess-1', expect.stringContaining('push it through'), undefined, expect.stringMatching(/^s[a-z0-9]+-[0-9a-f]{12}-[a-z0-9]+$/));
    });
    expect(voiceBridge.stop).not.toHaveBeenCalled();
  });
});

describe('InputBar — hold the space bar to talk (T9)', () => {
  let voiceBridge: Record<string, any>;

  beforeEach(() => {
    (global as any).ResizeObserver = NoopResizeObserver;
    voiceBridge = {
      status: vi.fn(async () => ({ state: 'ready', engine: 'Parakeet' })),
      download: vi.fn(async () => {}),
      start: vi.fn(async () => {}),
      stop: vi.fn(async () => {}),
      cancel: vi.fn(async () => {}),
      onEvent: (cb: (e: VoiceEvent) => void) => { holdHandlers.add(cb); return () => { holdHandlers.delete(cb); }; },
    };
    holdHandlers.clear();
    (window as any).claude = {
      native: { supported: true, send: vi.fn().mockResolvedValue({ status: 'sent' }) },
      session: { sendInput: vi.fn() },
      skills: stubSkills(),
      voice: voiceBridge,
    };
  });

  /** Deliver an engine event to the composer under test. */
  const holdHandlers = new Set<(e: VoiceEvent) => void>();
  const emitHold = (e: VoiceEvent) => { act(() => { holdHandlers.forEach((h) => h(e)); }); };

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  let rerenderComposer: () => void;
  async function renderComposer() {
    const { rerender } = render(
      <ChatProvider>
        <SkillProvider>
          <InputBar sessionId="sess-1" provider="native" />
        </SkillProvider>
      </ChatProvider>,
    );
    const textarea = screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;
    await waitFor(() => screen.getByRole('button', { name: 'Speak your message' }));
    rerenderComposer = () => rerender(
      <ChatProvider>
        <SkillProvider>
          <InputBar sessionId="sess-1" provider="native" compact />
        </SkillProvider>
      </ChatProvider>,
    );
    vi.useFakeTimers();
    return textarea;
  }

  /** Let `ms` of held-down time pass, and let the mic's start settle. */
  async function hold(ms: number) {
    await act(async () => { vi.advanceTimersByTime(ms); });
  }

  it('holding the space bar starts the mic; letting go stops it', async () => {
    const textarea = await renderComposer();
    fireEvent.keyDown(textarea, { key: ' ' });
    await hold(350);
    expect(voiceBridge.start).toHaveBeenCalledTimes(1);

    fireEvent.keyUp(textarea, { key: ' ' });
    expect(voiceBridge.stop).toHaveBeenCalledTimes(1);
  });

  // The one release path with no test: deleting the visibilitychange listener
  // left the whole suite green, so a hold that survived the page being hidden
  // would have gone unnoticed.
  it('the page being hidden mid-hold closes the microphone', async () => {
    const textarea = await renderComposer();
    fireEvent.keyDown(textarea, { key: ' ' });
    await hold(350);
    expect(voiceBridge.start).toHaveBeenCalledTimes(1);

    Object.defineProperty(document, 'visibilityState', { value: 'hidden', configurable: true });
    fireEvent(document, new Event('visibilitychange'));
    expect(voiceBridge.stop).toHaveBeenCalledTimes(1);
    Object.defineProperty(document, 'visibilityState', { value: 'visible', configurable: true });
  });

  it('a quick tap does not start or stop the mic', async () => {
    const textarea = await renderComposer();
    fireEvent.keyDown(textarea, { key: ' ' });
    await hold(100);
    fireEvent.keyUp(textarea, { key: ' ' });
    await hold(500);

    expect(voiceBridge.start).not.toHaveBeenCalled();
    expect(voiceBridge.stop).not.toHaveBeenCalled();
  });

  // Hold-space works with text already in the box. Nothing is typed while the bar is down, one space appears
  // only if the hold is abandoned, and the browser's `repeat` flag is never consulted (Electron on Linux
  // does not reliably set it).
  it('holding the space bar with text in the box starts dictation and keeps the text', async () => {
    const textarea = await renderComposer();
    fireEvent.change(textarea, { target: { value: 'Tell Sam' } });

    const cancelled = fireEvent.keyDown(textarea, { key: ' ' });
    expect(cancelled).toBe(false);          // nothing typed while the bar is down
    await hold(350);

    expect(voiceBridge.start).toHaveBeenCalledTimes(1);
    // One space between the typed half and the spoken half, added by startVoice.
    expect(textarea.value).toBe('Tell Sam ');

    emitHold({ type: 'final', text: 'the meeting moved.' });
    expect(textarea.value).toBe('Tell Sam the meeting moved. ');
  });

  it('a keyboard that repeats produces ONE space, not a run of them', async () => {
    // These repeats carry no `repeat: true`, as Electron on Linux sends them.
    const textarea = await renderComposer();
    fireEvent.change(textarea, { target: { value: 'hello' } });

    fireEvent.keyDown(textarea, { key: ' ' });
    for (let i = 0; i < 8; i += 1) {
      expect(fireEvent.keyDown(textarea, { key: ' ' })).toBe(false);   // swallowed
      await hold(30);
    }
    fireEvent.keyUp(textarea, { key: ' ' });

    // 8 repeats over 240 ms — short of the hold, so this is a space, and exactly one.
    expect(voiceBridge.start).not.toHaveBeenCalled();
    expect(textarea.value).toBe('hello ');
  });

  it('a quick tap with text in the box types exactly one space', async () => {
    const textarea = await renderComposer();
    fireEvent.change(textarea, { target: { value: 'already typing' } });
    textarea.setSelectionRange(14, 14);

    fireEvent.keyDown(textarea, { key: ' ' });
    await hold(100);                        // let go well before the hold matures
    fireEvent.keyUp(textarea, { key: ' ' });
    await hold(500);

    expect(voiceBridge.start).not.toHaveBeenCalled();
    expect(textarea.value).toBe('already typing ');
  });

  // WHY: jsdom keydown has no browser-default text insertion. Model it from
  // the LIVE value/selection, then run the queued frame only after typing.
  function typeLetter(textarea: HTMLTextAreaElement, key: string) {
    expect(fireEvent.keyDown(textarea, { key })).toBe(true);
    const { value, selectionStart: at, selectionEnd: to } = textarea;
    fireEvent.change(textarea, {
      target: { value: value.slice(0, at) + key + value.slice(to), selectionStart: at + 1, selectionEnd: at + 1 },
    });
    fireEvent.keyUp(textarea, { key });
  }

  describe.each(['release first', 'letter first'] as const)('pending space caret — %s', (order) => {
    it.each([
      { draft: 'hello', at: 5, to: 5, expected: 'hello world' },
      { draft: 'hello!', at: 5, to: 5, expected: 'hello world!' },
      { draft: 'helloOLD!', at: 5, to: 8, expected: 'hello world!' },
    ])('types at the selection in "$draft" and survives a rerender', async ({ draft, at, to, expected }) => {
      const textarea = await renderComposer();
      const frames: FrameRequestCallback[] = [];
      vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => frames.push(cb));
      fireEvent.change(textarea, { target: { value: draft } });
      textarea.setSelectionRange(at, to);
      expect(fireEvent.keyDown(textarea, { key: ' ' })).toBe(false);
      if (order === 'release first') fireEvent.keyUp(textarea, { key: ' ' });
      typeLetter(textarea, 'w');
      if (order === 'letter first') fireEvent.keyUp(textarea, { key: ' ' });
      act(() => { frames.splice(0).forEach((cb) => cb(0)); });
      for (const letter of 'orld') typeLetter(textarea, letter);
      expect(textarea.value).toBe(expected);
      expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([11, 11]);
      rerenderComposer();
      expect(textarea.value).toBe(expected);
      expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([11, 11]);
      expect(voiceBridge.start).not.toHaveBeenCalled();
    });

    it('does not overwrite a later cursor move, and keeps the space through a rerender', async () => {
      const textarea = await renderComposer();
      const frames: FrameRequestCallback[] = [];
      vi.spyOn(window, 'requestAnimationFrame').mockImplementation((cb) => frames.push(cb));
      fireEvent.change(textarea, { target: { value: 'hello!' } });
      textarea.setSelectionRange(5, 5);
      fireEvent.keyDown(textarea, { key: ' ' });
      if (order === 'release first') fireEvent.keyUp(textarea, { key: ' ' });
      else fireEvent.keyDown(textarea, { key: 'ArrowLeft' });
      expect(textarea.value).toBe('hello !');
      expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([6, 6]);
      // Model a subsequent mouse selection before any frame is painted.
      textarea.setSelectionRange(1, 3);
      if (order === 'letter first') fireEvent.keyUp(textarea, { key: ' ' });
      rerenderComposer();
      act(() => { frames.splice(0).forEach((cb) => cb(0)); });
      expect(textarea.value).toBe('hello !');
      expect([textarea.selectionStart, textarea.selectionEnd]).toEqual([1, 3]);
      expect(voiceBridge.start).not.toHaveBeenCalled();
    });
  });

  it('typing straight through a space puts it in ahead of the next letter', async () => {
    // "hello world" at speed: the w goes down before the space comes up. The
    // space must land BEFORE the w, or the box reads "hellow orld".
    const textarea = await renderComposer();
    fireEvent.change(textarea, { target: { value: 'hello' } });
    textarea.setSelectionRange(5, 5);

    fireEvent.keyDown(textarea, { key: ' ' });
    await hold(80);
    fireEvent.keyDown(textarea, { key: 'w' });

    expect(textarea.value).toBe('hello ');   // the space, already in, before the w types
    expect(voiceBridge.start).not.toHaveBeenCalled();
  });

  it('puts the space where the caret is, not at the end', async () => {
    const textarea = await renderComposer();
    fireEvent.change(textarea, { target: { value: 'TellSam about it' } });
    textarea.setSelectionRange(4, 4);        // between "Tell" and "Sam"

    fireEvent.keyDown(textarea, { key: ' ' });
    await hold(100);
    fireEvent.keyUp(textarea, { key: ' ' });

    expect(textarea.value).toBe('Tell Sam about it');
  });

  it('an empty box types no space when the hold matures', async () => {
    const textarea = await renderComposer();
    const cancelled = fireEvent.keyDown(textarea, { key: ' ' });
    expect(cancelled).toBe(false);
    await hold(350);
    expect(voiceBridge.start).toHaveBeenCalledTimes(1);
    expect(textarea.value).toBe('');
  });

  it('focus leaving the box mid-hold closes the mic', async () => {
    const textarea = await renderComposer();
    fireEvent.keyDown(textarea, { key: ' ' });
    await hold(350);
    expect(voiceBridge.start).toHaveBeenCalledTimes(1);

    // Clicking away, alt-tabbing — no key-up will ever arrive.
    fireEvent.blur(textarea);
    expect(voiceBridge.stop).toHaveBeenCalledTimes(1);
  });

  it('the whole window losing focus mid-hold closes the mic', async () => {
    const textarea = await renderComposer();
    fireEvent.keyDown(textarea, { key: ' ' });
    await hold(350);

    act(() => { window.dispatchEvent(new Event('blur')); });
    expect(voiceBridge.stop).toHaveBeenCalledTimes(1);
  });

  it('focus leaving BEFORE the 350 ms hold is up leaves the mic closed', async () => {
    // For the first 350 ms only a countdown runs. Leaving must cancel it, or the mic opens in a window the
    // user already left and no key-up ever closes it.
    const textarea = await renderComposer();
    fireEvent.keyDown(textarea, { key: ' ' });
    await hold(100);
    fireEvent.blur(textarea);
    await hold(1000);

    expect(voiceBridge.start).not.toHaveBeenCalled();
    expect(voiceBridge.stop).not.toHaveBeenCalled();
  });
});

// The idle unfocus must not dismiss an on-screen keyboard. A "coarse primary pointer" check misses touch
// laptops with a touchpad attached, so it follows how the box was last reached (finger or pen keeps focus).
describe('InputBar — idle unfocus vs the on-screen keyboard', () => {
  beforeEach(() => {
    (global as any).ResizeObserver = NoopResizeObserver;
    (window as any).claude = {
      native: { supported: true, send: vi.fn().mockResolvedValue({ status: 'sent' }) },
      session: { sendInput: vi.fn() },
      skills: stubSkills(),
    };
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function renderComposer() {
    render(
      <ChatProvider>
        <SkillProvider>
          <InputBar sessionId="sess-1" provider="native" />
        </SkillProvider>
      </ChatProvider>,
    );
    vi.useFakeTimers();
    return screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;
  }

  /** Reach the box the way a user would, then type one character. */
  function tapAndType(textarea: HTMLTextAreaElement, pointerType: string) {
    fireEvent.pointerDown(textarea, { pointerType });
    act(() => { textarea.focus(); });
    fireEvent.keyDown(textarea, { key: 'a' });
  }

  async function pause(ms: number) {
    await act(async () => { vi.advanceTimersByTime(ms); });
  }

  it('a touchpad or mouse click still lets the box unfocus after a pause', async () => {
    const textarea = renderComposer();
    tapAndType(textarea, 'mouse');
    expect(document.activeElement).toBe(textarea);
    await pause(800);
    expect(document.activeElement).not.toBe(textarea);
  });

  it.each(['touch', 'pen'])('a %s tap keeps the box focused through a pause', async (pointerType) => {
    const textarea = renderComposer();
    tapAndType(textarea, pointerType);
    await pause(800);
    expect(document.activeElement).toBe(textarea);
  });

  it('a touchpad click after a finger tap turns the unfocus back on', async () => {
    const textarea = renderComposer();
    tapAndType(textarea, 'touch');
    fireEvent.pointerDown(textarea, { pointerType: 'mouse' });
    fireEvent.keyDown(textarea, { key: 'b' });
    await pause(800);
    expect(document.activeElement).not.toBe(textarea);
  });

  it('typing on a real keyboard with the box unfocused turns the unfocus back on', async () => {
    const textarea = renderComposer();
    // A finger tap somewhere else in the app, then the folio keyboard: the
    // window-level auto-focus pulls the box in, which no soft keyboard can do.
    fireEvent.pointerDown(document.body, { pointerType: 'touch' });
    fireEvent.keyDown(document.body, { key: 'h' });
    expect(document.activeElement).toBe(textarea);
    fireEvent.keyDown(textarea, { key: 'i' });
    await pause(800);
    expect(document.activeElement).not.toBe(textarea);
  });
});

// Instant send on a phone: the box clears and the bubble goes up before the computer has answered. The computer's own window keeps drawing the bubble
// only after the answer (a send that finds a turn running is queued by the host and drawn from its queue, never as a bubble here).
describe('InputBar — instant send on a phone', () => {
  let reply: (r: unknown) => void = () => {};
  let store: ReturnType<typeof useChatStore>;
  function Probe() { store = useChatStore(); return null; }
  const bubbles = () => store.getSession('sess-1').timeline.filter((e: any) => e.kind === 'user');

  async function mount(mode: 'remote' | 'local', onToast = vi.fn()) {
    const { setConnectionMode } = await import('../platform');
    setConnectionMode(mode);
    (global as any).ResizeObserver = NoopResizeObserver;
    (window as any).claude = {
      native: { supported: true, send: vi.fn(() => new Promise((res) => { reply = res; })) },
      session: { sendInput: vi.fn(), canSend: () => true },
      skills: stubSkills(),
    };
    render(<ChatProvider><SkillProvider><Probe />
      <InputBar sessionId="sess-1" provider="native" onToast={onToast} getSessionState={(id) => store.getSession(id)} />
    </SkillProvider></ChatProvider>);
    act(() => store.dispatch({ type: 'SESSION_INIT', sessionId: 'sess-1' }));
    const input = screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;
    fireEvent.change(input, { target: { value: 'hello there' } });
    return input;
  }
  afterEach(async () => { cleanup(); (await import('../platform')).setConnectionMode('local'); });

  it('clears the box and shows the bubble at once, before the computer answers', async () => {
    const input = await mount('remote');
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    expect(input.value).toBe('');
    expect(bubbles()).toHaveLength(1);
    expect((bubbles()[0] as any).message.content).toBe('hello there');
    await act(async () => { reply({ status: 'sent' }); await Promise.resolve(); });
    expect(bubbles()).toHaveLength(1);
  });

  it('takes the bubble down and gives the words back when the computer refuses', async () => {
    const onToast = vi.fn();
    const input = await mount('remote', onToast);
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    await act(async () => { reply({ status: 'failed', reason: 'not-live' }); await Promise.resolve(); await Promise.resolve(); });
    expect(bubbles()).toHaveLength(0);
    expect(input.value).toBe('hello there');
    expect(onToast).toHaveBeenCalledTimes(1);
  });

  it('the computer\'s own window still waits for the answer before drawing the bubble', async () => {
    const input = await mount('local');
    fireEvent.click(screen.getByRole('button', { name: 'Send message' }));
    expect(input.value).toBe('');
    expect(bubbles()).toHaveLength(0);
    await act(async () => { reply({ status: 'sent' }); await Promise.resolve(); await Promise.resolve(); });
    expect(bubbles()).toHaveLength(1);
  });
});

// Discard on an unsent message (sync-fix4): the words come back, but only into an empty box, and only for this session. Nothing is sent.
describe('InputBar — words restored by Discard', () => {
  beforeEach(() => {
    (global as any).ResizeObserver = NoopResizeObserver;
    (window as any).claude = {
      native: { supported: true, send: vi.fn() },
      session: { sendInput: vi.fn() },
      skills: stubSkills(),
    };
  });
  afterEach(() => { cleanup(); vi.restoreAllMocks(); });
  const mount = () => {
    render(<ChatProvider><SkillProvider><InputBar sessionId="sess-1" provider="native" /></SkillProvider></ChatProvider>);
    return screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;
  };
  const restore = (sessionId: string, text: string) => act(() => { window.dispatchEvent(new CustomEvent('youcoded:restore-unsent-text', { detail: { sessionId, text } })); });

  it('puts the words into an empty box and sends nothing', () => {
    const box = mount();
    restore('sess-1', 'my lost words');
    expect(box.value).toBe('my lost words');
    expect((window as any).claude.native.send).not.toHaveBeenCalled();
  });
  it('leaves a draft the person already typed alone', () => {
    const box = mount();
    fireEvent.change(box, { target: { value: 'newer draft' } });
    restore('sess-1', 'my lost words');
    expect(box.value).toBe('newer draft');
  });
  it('ignores words from another session', () => {
    const box = mount();
    restore('other', 'not mine');
    expect(box.value).toBe('');
  });
});

describe('InputBar — the empty box re-measures when the theme font arrives', () => {
  // The placeholder is measured before the theme's font loads (a wider stand-in wraps it),
  // so the box must measure again once the font arrives.
  beforeEach(() => {
    (global as any).ResizeObserver = NoopResizeObserver;
    (window as any).claude = {
      session: { sendInput: vi.fn() },
      skills: stubSkills(),
    };
  });
  afterEach(() => { cleanup(); delete (window as any).claude; });

  it('takes the placeholder\'s height again once fonts finish loading', () => {
    const fonts = new EventTarget();
    Object.defineProperty(document, 'fonts', { value: fonts, configurable: true });
    let measured = 42;   // two lines, as laid out in the stand-in font
    const spy = vi.spyOn(HTMLTextAreaElement.prototype, 'scrollHeight', 'get').mockImplementation(() => measured);
    try {
      render(<ChatProvider><SkillProvider><InputBar sessionId="sess-fonts" provider="claude" /></SkillProvider></ChatProvider>);
      const box = screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;
      expect(box.dataset.chat).toBe('sess-fonts'); // LimitResumeRow cancels its wait only for its own chat's box
      expect(box.style.height).toBe('42px');
      measured = 21;      // the theme's font: one line
      act(() => { fonts.dispatchEvent(new Event('loadingdone')); });
      expect(box.style.height).toBe('21px');
    } finally {
      spy.mockRestore();
      delete (document as any).fonts;
    }
  });
});

// WHY (two-computer runs n, o and p, 2026-12-21): Enter did nothing three runs running. The real order: a "Devices" window
// stayed open over the chat, words were typed, and more than 750 ms passed before Enter, so the box had let go of focus.
describe('InputBar — a refused Enter keeps the words and says why in the log', () => {
  const noteSendRefused = vi.fn();
  const enqueue = vi.fn(async () => ({ status: 'unavailable' }));
  const sendInput = vi.fn();
  beforeEach(() => {
    vi.useFakeTimers();
    (global as any).ResizeObserver = NoopResizeObserver;
    noteSendRefused.mockReset(); sendInput.mockReset();
    (window as any).claude = {
      session: { sendInput, noteSendRefused, queue: { action: enqueue } },
      skills: { list: vi.fn().mockResolvedValue([]), getFavorites: vi.fn().mockResolvedValue([]), getChips: vi.fn().mockResolvedValue([]), getCuratedDefaults: vi.fn().mockResolvedValue([]) },
    };
  });
  afterEach(() => { cleanup(); clearChatNotice('sess-r'); vi.useRealTimers(); });
  const mount = (props: { popup?: boolean; sendBlocked?: boolean; onToast?: (m: string) => void }) => {
    render(
      <EscCloseProvider><ChatProvider><SkillProvider>
        <InputBar sessionId="sess-r" provider="claude" sendBlocked={props.sendBlocked} onToast={props.onToast} />
        {props.popup && <Dialog open title="Devices" onClose={() => {}} noScreen="test">joined</Dialog>}
      </SkillProvider></ChatProvider></EscCloseProvider>,
    );
    const box = screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;
    act(() => { box.focus(); });
    fireEvent.change(box, { target: { value: 'words to keep' } });
    fireEvent.input(box, { target: { value: 'words to keep' } });
    return box;
  };
  it('a window open over the chat: the idle box lets go, Enter belongs to the window, the words stay', () => {
    const box = mount({ popup: true });
    act(() => { vi.advanceTimersByTime(800); });
    expect(document.activeElement).not.toBe(box);
    fireEvent.keyDown(document.body, { key: 'Enter' });
    expect(box.value).toBe('words to keep');
    expect(noteSendRefused).toHaveBeenCalledExactlyOnceWith('sess-r', 'popup-open');
  });
  it('the same Enter with no window open sends', () => {
    const box = mount({});
    act(() => { vi.advanceTimersByTime(800); });
    fireEvent.keyDown(document.body, { key: 'Enter' });
    expect(box.value).toBe('');
    expect(noteSendRefused).not.toHaveBeenCalled();
  });
  it.each([['still moving here', { sendBlocked: true }, true], ['offline', {}, false]])('a refused Enter (%s) keeps the "back in the box" notice', (_why, props, online) => {
    (window as any).claude.session.canSend = () => online;
    const box = mount(props as { sendBlocked?: boolean });
    act(() => { showChatNotice('sess-r', { key: 'send-restored', text: "Your message wasn't sent. It's back in the box.", tone: 'warn', leave: 'resolved' }); });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(getChatNotice('sess-r')?.key).toBe('send-restored');
  });
  it('a send that goes ahead still clears the notice', () => {
    const box = mount({});
    act(() => { showChatNotice('sess-r', { key: 'send-restored', text: 'x', tone: 'warn', leave: 'resolved' }); });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(getChatNotice('sess-r')).toBeFalsy();
  });
  it('a chat still moving here says so instead of ignoring Enter', () => {
    const onToast = vi.fn();
    const box = mount({ sendBlocked: true, onToast });
    fireEvent.keyDown(box, { key: 'Enter' });
    expect(box.value).toBe('words to keep');
    expect(onToast).toHaveBeenCalledExactlyOnceWith('This conversation is not ready to send yet. Your message is still here.');
    expect(noteSendRefused).toHaveBeenCalledExactlyOnceWith('sess-r', 'chat-not-ready');
    expect(sendInput).not.toHaveBeenCalled();
  });
});
