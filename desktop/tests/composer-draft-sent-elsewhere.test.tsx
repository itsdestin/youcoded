// @vitest-environment jsdom
// The main message box and a second box for the same chat (beside a page, or the buddy window) share one saved draft.
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, within } from '@testing-library/react';
import { ChatProvider } from '../src/renderer/state/chat-context';
import { SkillProvider } from '../src/renderer/state/skill-context';
import InputBar, { type InputBarHandle } from '../src/renderer/components/InputBar';
import { addToStoredDraft } from '../src/renderer/components/composer-draft-recovery';
import { clearRecoveryDraft, flushRecoveryDrafts, readRecoveryDraft } from '../src/renderer/state/draft-recovery';
import { queueBrowserStorage } from './helpers/queue-browser-storage';
import { RESTORE_UNSENT_EVENT } from '../src/renderer/state/submit-outgoing';

class NoopResizeObserver { observe() {} unobserve() {} disconnect() {} }

beforeEach(() => {
  Object.defineProperty(window, 'localStorage', { value: queueBrowserStorage(), configurable: true });
  sessionStorage.clear();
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
afterEach(() => { cleanup(); flushRecoveryDrafts(); vi.restoreAllMocks(); });

/** The main box, plus (when `side` names a chat) the compact box a page or the buddy window shows. */
function setup(provider: 'native' | 'antigravity' = 'native') {
  const main = React.createRef<InputBarHandle>();
  const tree = (id: string, side: string | null, covered = false) => (
    <ChatProvider><SkillProvider>
      <div data-testid="main"><InputBar ref={main} sessionId={id} covered={covered} provider={provider} /></div>
      {side && <div data-testid="side"><InputBar sessionId={side} compact provider="native" /></div>}
    </SkillProvider></ChatProvider>
  );
  const view = render(tree('a', null));
  const box = (which: 'main' | 'side') => within(view.getByTestId(which)).getByRole('textbox') as HTMLTextAreaElement;
  const type = (which: 'main' | 'side', value: string) => fireEvent.change(box(which), { target: { value } });
  return { main, view, box, type, show: (id: string, side: string | null = null, covered = false) => view.rerender(tree(id, side, covered)) };
}

describe('words sent or erased in another box do not come back', () => {
  it('after leaving the chat and coming back', () => {
    const t = setup();
    t.type('main', 'once only');
    t.show('b', 'a');
    expect(t.box('side').value).toBe('once only');
    t.type('side', '');
    t.show('b');
    expect(t.main.current!.readDraftPayload('a').text).toBe('');
    t.show('a');
    expect(t.box('main').value).toBe('');
  });

  it('when a page covered the main box, on the same chat', () => {
    const t = setup();
    t.type('main', 'once only');
    t.show('a', 'a', true);
    t.type('side', '');
    t.show('a');
    expect(t.box('main').value).toBe('');
    t.show('b');
    t.show('a');
    expect(t.box('main').value).toBe('');
  });

  it('when another window cleared the saved copy, on returning to this window', () => {
    const t = setup();
    t.type('main', 'once only');
    flushRecoveryDrafts();
    clearRecoveryDraft('composer:a'); // the buddy window sends
    act(() => { window.dispatchEvent(new Event('focus')); });
    expect(t.box('main').value).toBe('');
  });

  it('newer words typed beside the page are what the main box shows, and leaving does not undo them', () => {
    const t = setup();
    t.type('main', 'old');
    t.show('a', 'a', true);
    t.type('side', 'old and new');
    t.show('a');
    expect(t.box('main').value).toBe('old and new');
    t.show('b');
    expect(readRecoveryDraft('composer:a')?.text).toBe('old and new');
  });

  it('a recording added for the page chat keeps both the newer words and the file', () => {
    const t = setup();
    t.type('main', 'old');
    t.show('a', 'a', true);
    t.type('side', 'newer words');
    act(() => addToStoredDraft('a', { text: '', attachments: ['/p/rec.wav'] })); // the page box closed mid-save
    t.show('a', null, true);
    t.show('a');
    expect(t.box('main').value).toBe('newer words');
    expect(t.main.current!.readDraftPayload().attachments).toEqual(['/p/rec.wav']);
  });

  it.each([
    ['a file that arrives late', (m: InputBarHandle) => m.addShared('a', '', ['/p/shot.png'])],
    ['shared words and a file', (m: InputBarHandle) => m.addShared('a', 'shared', ['/p/shot.png'])],
  ])('%s joins the newer words, not the old ones', (_name, add) => {
    const t = setup();
    t.type('main', 'old');
    t.show('a', 'a', true);
    t.type('side', 'newer words');
    t.show('a', null, true);
    act(() => add(t.main.current!));
    t.show('a');
    expect(t.box('main').value).toContain('newer words');
    expect(t.main.current!.readDraftPayload().attachments).toEqual(['/p/shot.png']);
  });

  it.each([
    ['a reference added from the file', () => window.dispatchEvent(new CustomEvent('youcoded:compose-insert', { detail: { ref: { id: 'r1', kind: 'doc', path: '/p/a.md', fileName: 'a.md', quote: 'q', label: 'a.md' } } }))],
    ['comments sent to the assistant', () => window.dispatchEvent(new CustomEvent('youcoded:compose-send-comments', { detail: { lead: 'Please fix', refs: [{ id: 'r1', kind: 'doc', path: '/p/a.md', fileName: 'a.md', quote: 'q', label: 'a.md' }] } }))],
  ])('%s while the box is covered joins the newer words, not the old ones', (_name, add) => {
    const t = setup();
    t.type('main', 'old');
    t.show('a', 'a', true);
    t.type('side', 'newer words');
    t.show('a', null, true);
    act(() => { add(); });
    t.show('a');
    expect(t.box('main').value).toContain('newer words');
  });

  it.each([
    ['an Antigravity command', 'antigravity', new CustomEvent('youcoded:agy-command', { detail: { sessionId: 'a', text: '/build ', send: false } })],
    ['a discarded message', 'native', new CustomEvent(RESTORE_UNSENT_EVENT, { detail: { sessionId: 'a', text: 'unsent' } })],
  ] as const)('%s does not replace words the covered box has not seen', (_name, provider, event) => {
    const t = setup(provider);
    t.show('a', 'a', true);
    t.type('side', 'newer words');
    t.show('a', null, true);
    act(() => { window.dispatchEvent(event); });
    t.show('a');
    expect(t.box('main').value).toBe('newer words');
  });

  it('a send that fails while the box is covered does not replace the newer words', async () => {
    let answer!: (r: unknown) => void;
    (window as any).claude.native.send = vi.fn(() => new Promise((r) => { answer = r; }));
    const t = setup();
    t.type('main', 'old');
    fireEvent.keyDown(t.box('main'), { key: 'Enter' });
    expect(t.box('main').value).toBe('');
    t.show('a', 'a', true);
    t.type('side', 'newer words');
    t.show('a', null, true);
    await act(async () => { answer({ status: 'failed', reason: 'refused' }); });
    t.show('a');
    expect(t.box('main').value).toBe('newer words');
  });

  it('a saved copy that was merely lost is still given back from memory', () => {
    const t = setup();
    t.type('main', 'keep me');
    t.show('b');
    flushRecoveryDrafts();
    window.localStorage.clear(); // evicted or wiped, not sent
    t.show('a');
    expect(t.box('main').value).toBe('keep me');
  });
});
