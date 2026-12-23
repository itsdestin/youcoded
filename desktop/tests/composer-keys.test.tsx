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
const box = () => screen.getByPlaceholderText('Message your assistant...') as HTMLTextAreaElement;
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
    vi.spyOn(recorder, 'useRecorder').mockImplementation(() => ({ available: true, phase: recordingPhase, level: 0, seconds: 1, micSilent: false, start: vi.fn(), stop: vi.fn(), cancel: vi.fn() }));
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
