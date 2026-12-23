// @vitest-environment jsdom
// Keys pressed around the message box: what reaches the draft, and what must not send it.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';
import { ChatProvider } from '../src/renderer/state/chat-context';
import { SkillProvider } from '../src/renderer/state/skill-context';
import InputBar from '../src/renderer/components/InputBar';
import { flushRecoveryDrafts } from '../src/renderer/state/draft-recovery';
import { queueBrowserStorage } from './helpers/queue-browser-storage';
import * as recorder from '../src/renderer/recording/useRecorder';
import * as voiceHook from '../src/renderer/hooks/useVoiceInput';

let recordingPhase: 'idle' | 'recording' | 'saving' = 'idle';

let send: ReturnType<typeof vi.fn>;
beforeEach(() => {
  flushRecoveryDrafts(); sessionStorage.clear();
  Object.defineProperty(window, 'localStorage', { value: queueBrowserStorage(), configurable: true });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  send = vi.fn().mockResolvedValue({ status: 'sent' });
  (window as any).claude = {
    native: { supported: true, send },
    session: { sendInput: vi.fn() },
    skills: { list: vi.fn().mockResolvedValue([]), getFavorites: vi.fn().mockResolvedValue([]), getChips: vi.fn().mockResolvedValue([]), getCuratedDefaults: vi.fn().mockResolvedValue([]) },
  };
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); });

const bar = (props: Partial<React.ComponentProps<typeof InputBar>> = {}) =>
  <ChatProvider><SkillProvider><InputBar sessionId="keys" provider="native" {...props} /></SkillProvider></ChatProvider>;
const box = () => document.querySelector('textarea.input-bar-textarea') as HTMLTextAreaElement;
const type = (value: string) => fireEvent.change(box(), { target: { value } });
const unfocus = () => act(() => { box().blur(); });
const press = (init: KeyboardEventInit) => { fireEvent.keyDown(document.body, init); return document.activeElement === box(); };
const waitingCard = () => ({ activeTurnToolIds: new Set(['t']), toolCalls: new Map([['t', { status: 'awaiting-approval' }]]), timeline: [] }) as any;

describe('editing keys after the box lost focus', () => {
  const editing: KeyboardEventInit[] = [{ key: 'ArrowLeft' }, { key: 'ArrowRight' }, { key: 'Delete' },
    ...['a', 'c', 'x', 'z', 'y'].map((key) => ({ key, ctrlKey: true })), { key: 'Z', metaKey: true, shiftKey: true }];

  it('come back to a box that holds a draft', () => {
    render(bar());
    type('a typo to fix');
    for (const k of editing) { unfocus(); expect(press(k), k.key).toBe(true); }
  });

  it('leave Up, Down, Home, End and Alt+Left to the app', () => {
    render(bar());
    type('words');
    for (const k of [{ key: 'ArrowUp' }, { key: 'ArrowDown' }, { key: 'Home' }, { key: 'End' }, { key: 'ArrowLeft', altKey: true }]) {
      unfocus(); expect(press(k), k.key).toBe(false);
    }
  });

  it('do nothing with an empty box', () => {
    render(bar());
    unfocus();
    for (const k of editing) expect(press(k), k.key).toBe(false);
  });

  it('leave Left and Right to a waiting card', () => {
    render(bar({ getSessionState: waitingCard }));
    type('words'); unfocus();
    expect(press({ key: 'ArrowLeft' })).toBe(false);
    expect(press({ key: 'ArrowRight' })).toBe(false);
  });

  it('leave a selection elsewhere on the page to be copied', () => {
    render(<div><p>a reply to copy</p>{bar()}</div>);
    type('words'); unfocus();
    window.getSelection()!.selectAllChildren(screen.getByText('a reply to copy'));
    expect(press({ key: 'c', ctrlKey: true })).toBe(false);
    window.getSelection()!.removeAllRanges();
  });

  it('a click in the box keeps the cursor there', () => {
    render(bar());
    vi.useFakeTimers();
    act(() => { box().focus(); });
    fireEvent.keyDown(box(), { key: 'a' });
    act(() => { vi.advanceTimersByTime(400); });
    fireEvent.pointerDown(box(), { pointerType: 'mouse' });
    act(() => { vi.advanceTimersByTime(2000); });
    expect(document.activeElement).toBe(box());
  });
});

describe('sending while a recording is being made', () => {
  beforeEach(() => {
    vi.spyOn(recorder, 'useRecorder').mockImplementation(() => ({ available: true, phase: recordingPhase, level: 0, seconds: 1, micSilent: false, unsaved: null, retry: vi.fn(), discard: vi.fn(), start: vi.fn(), stop: vi.fn(), cancel: vi.fn() }));
  });

  for (const phase of ['recording', 'saving'] as const) {
    it(`holds Enter and the Send button while ${phase}, keeping the words`, () => {
      recordingPhase = phase;
      render(bar());
      type('about the meeting');
      fireEvent.keyDown(box(), { key: 'Enter' });
      unfocus(); press({ key: 'Enter' });
      expect(screen.getByRole('button', { name: 'Send message' })).toBeDisabled();
      expect(send).not.toHaveBeenCalled();
      expect(box().value).toBe('about the meeting');
    });
  }

  it('holds the phone terminal send too', () => {
    recordingPhase = 'saving';
    render(bar({ minimal: true, provider: 'claude' }));
    type('ls');
    fireEvent.keyDown(box(), { key: 'Enter' });
    fireEvent.submit(box().closest('form')!);
    expect((window as any).claude.session.sendInput).not.toHaveBeenCalled();
    expect(box().value).toBe('ls');
  });
});

describe('adding to the box while dictating', () => {
  let heard: Parameters<typeof voiceHook.useVoiceInput>[0];
  let voicePhase: 'listening' | 'finishing' | 'idle' = 'listening';
  const cancel = vi.fn(async () => {});
  beforeEach(() => {
    cancel.mockClear();
    voicePhase = 'listening';
    vi.spyOn(voiceHook, 'useVoiceInput').mockImplementation((o) => {
      heard = o;
      return { supported: true, readiness: { state: 'ready' }, phase: voicePhase, level: 0, seconds: 1, micSilent: false, cancel, stop: vi.fn(), start: vi.fn() } as any;
    });
  });
  const dictate = () => act(() => { heard.onPartial!('book the', 'hall'); });

  it('"Ask about this" ends dictation and keeps the words shown', () => {
    render(bar());
    dictate();
    act(() => { window.dispatchEvent(new CustomEvent('youcoded:compose-insert', { detail: { ref: { kind: 'text', text: 'a quoted line', label: 'quote' } } })); });
    expect(cancel).toHaveBeenCalled();
    expect(box().value.startsWith('book the hall ')).toBe(true);
    expect(box().value.length).toBeGreaterThan('book the hall '.length);
  });

  it('a quick chip does the same', async () => {
    (window as any).claude.skills.getChips = vi.fn().mockResolvedValue([{ label: 'Inbox', prompt: 'Check my inbox' }]);
    render(bar());
    const chip = await screen.findByRole('button', { name: 'Inbox' });
    dictate();
    fireEvent.click(chip);
    fireEvent.click(screen.getByRole('button', { name: 'Add to end' }));
    expect(cancel).toHaveBeenCalled();
    expect(box().value).toBe('book the hall Check my inbox');
  });

  // The mic is stopped and the last pass is still running: cancelling now would throw those words away.
  const lastWords = () => act(() => { voicePhase = 'idle'; heard.onFinal!('book the hall for Friday'); });

  it('"Ask about this" while the last words are on their way waits for them', () => {
    voicePhase = 'finishing';
    render(bar());
    act(() => { window.dispatchEvent(new CustomEvent('youcoded:compose-insert', { detail: { ref: { kind: 'text', text: 'a quoted line', label: 'quote' } } })); });
    expect(cancel).not.toHaveBeenCalled();
    expect(box().value).toBe('');
    lastWords();
    expect(box().value.startsWith('book the hall for Friday ')).toBe(true);
    expect(box().value.length).toBeGreaterThan('book the hall for Friday '.length);
  });

  it('a quick chip waits too, then asks about the words that arrived', async () => {
    (window as any).claude.skills.getChips = vi.fn().mockResolvedValue([{ label: 'Inbox', prompt: 'Check my inbox' }]);
    voicePhase = 'finishing';
    render(bar());
    fireEvent.click(await screen.findByRole('button', { name: 'Inbox' }));
    expect(box().value).toBe('');
    lastWords();
    fireEvent.click(screen.getByRole('button', { name: 'Add to end' }));
    expect(cancel).not.toHaveBeenCalled();
    expect(box().value).toBe('book the hall for Friday Check my inbox');
  });

  it('comments "Send to assistant" waits too, and adds to the words without sending them', () => {
    voicePhase = 'finishing';
    render(bar());
    act(() => { window.dispatchEvent(new CustomEvent('youcoded:compose-send-comments', { detail: { lead: 'Please see', refs: [{ kind: 'text', text: 'a quoted line', label: 'quote' }] } })); });
    lastWords();
    expect(box().value.startsWith('book the hall for Friday ')).toBe(true);
    expect(box().value.length).toBeGreaterThan('book the hall for Friday '.length);
    expect(send).not.toHaveBeenCalled();
  });
});

describe('Enter in terminal view', () => {
  it('does not send the chat draft that view hides', () => {
    const { rerender } = render(bar());
    type('half written');
    unfocus();
    rerender(bar({ view: 'terminal' }));
    press({ key: 'Enter' });
    expect(send).not.toHaveBeenCalled();
    rerender(bar({ view: 'chat' }));
    press({ key: 'Enter' });
    expect(send).toHaveBeenCalledTimes(1);
  });
});
