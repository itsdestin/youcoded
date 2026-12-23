// @vitest-environment jsdom
// Dictation inside the message box: it belongs to the chat it was started in, and unsettled words
// never stick. The voice bridge is the phone kind (no sendAudio), so no microphone is involved.
import '@testing-library/jest-dom/vitest';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, act } from '@testing-library/react';
import { ChatProvider } from '../src/renderer/state/chat-context';
import { SkillProvider } from '../src/renderer/state/skill-context';
import { EscCloseProvider } from '../src/renderer/hooks/use-esc-close';
import InputBar from '../src/renderer/components/InputBar';
import { flushRecoveryDrafts } from '../src/renderer/state/draft-recovery';
import { MIC_REFUSED_SENTENCE, type VoiceEvent } from '../src/shared/voice-types';
import { queueBrowserStorage } from './helpers/queue-browser-storage';

// The computer's microphone, faked. Only a bridge offering `sendAudio`/`micAccess` (one test below) opens it.
let micLost: () => void;
vi.mock('../src/renderer/voice-capture', () => ({
  meterLevel: () => 0,
  probe: async () => ({ hasAudioInput: true, access: 'granted' }),
  open: async (_onSlice: unknown, onLost: () => void) => { micLost = onLost; return { close: () => {}, finish: async () => {} }; },
}));

let emit: (e: VoiceEvent) => void;
let voice: Record<string, ReturnType<typeof vi.fn>>;

beforeEach(() => {
  flushRecoveryDrafts(); sessionStorage.clear();
  Object.defineProperty(window, 'localStorage', { value: queueBrowserStorage(), configurable: true });
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  vi.stubGlobal('matchMedia', () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
  const handlers = new Set<(e: VoiceEvent) => void>();
  emit = (e) => act(() => { for (const h of handlers) h(e); });
  voice = {
    status: vi.fn().mockResolvedValue({ state: 'ready', engine: 'x' }),
    start: vi.fn().mockResolvedValue(undefined), stop: vi.fn().mockResolvedValue(undefined),
    cancel: vi.fn().mockResolvedValue(undefined), download: vi.fn().mockResolvedValue(undefined),
    onEvent: vi.fn((cb: (e: VoiceEvent) => void) => { handlers.add(cb); return () => handlers.delete(cb); }),
  };
  (window as any).claude = {
    voice,
    native: { supported: true, send: vi.fn().mockResolvedValue({ status: 'sent' }) },
    session: { sendInput: vi.fn() },
    skills: {
      list: vi.fn().mockResolvedValue([]), getFavorites: vi.fn().mockResolvedValue([]),
      getChips: vi.fn().mockResolvedValue([]), getCuratedDefaults: vi.fn().mockResolvedValue([]),
    },
  };
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const wrap = (id: string, view: 'chat' | 'terminal' = 'chat', covered = false) => (
  <EscCloseProvider><ChatProvider><SkillProvider><InputBar sessionId={id} view={view} covered={covered} provider="native" /></SkillProvider></ChatProvider></EscCloseProvider>
);
const box = () => screen.getByRole('textbox') as HTMLTextAreaElement;
const type = (value: string) => fireEvent.change(box(), { target: { value } });
const talk = async () => {
  await act(async () => { await Promise.resolve(); });
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Speak your message' })); });
};

describe('dictation and switching chats', () => {
  it('stays with the chat it was started in: the other chat keeps its own unsent words', async () => {
    const h = render(wrap('voice-b'));
    type('unsent in B');
    h.rerender(wrap('voice-a'));
    type('hello');
    await talk();
    emit({ type: 'partial', committed: 'there', tail: 'friend' });
    expect(box().value).toBe('hello there friend');

    h.rerender(wrap('voice-b'));
    expect(voice.cancel).toHaveBeenCalled();
    emit({ type: 'partial', committed: 'there friend again', tail: '' });
    emit({ type: 'final', text: 'there friend again' });
    expect(box().value).toBe('unsent in B');
    expect(screen.queryByRole('button', { name: 'Stop listening' })).toBeNull();

    h.rerender(wrap('voice-a'));
    expect(box().value).toBe('hello there friend');
  });
});

describe('a tap the microphone refuses', () => {
  it('shows why at once, not only on a second tap', async () => {
    voice.start.mockRejectedValueOnce(new Error(MIC_REFUSED_SENTENCE));
    render(wrap('voice-refused'));
    await talk();
    expect(screen.getByRole('dialog', { name: 'Voice' })).toHaveTextContent('Microphone access was refused');
  });
});

describe('dictation that stops with an error', () => {
  it('keeps the grey words as ordinary text, once, and typing does not copy them', async () => {
    render(wrap('voice-err'));
    await talk();
    emit({ type: 'partial', committed: 'there', tail: 'friend' });
    emit({ type: 'error', message: 'engine stopped' });
    expect(box().value).toBe('there friend');
    type(box().value + '!');
    type(box().value + '!');
    expect(box().value).toBe('there friend!!');
  });
});

describe('switching to the terminal', () => {
  it('stops listening when the message box goes off screen, keeping the words', async () => {
    const h = render(wrap('voice-term'));
    await talk();
    emit({ type: 'partial', committed: 'keep this', tail: '' });
    h.rerender(wrap('voice-term', 'terminal'));
    expect(voice.stop).toHaveBeenCalledOnce();
    emit({ type: 'final', text: 'keep this' });
    h.rerender(wrap('voice-term'));
    expect(box().value).toBe('keep this ');
  });
});

describe('a full-screen page over the chat', () => {
  it('stops listening when it covers the message box, keeping the words', async () => {
    const h = render(wrap('voice-cover'));
    await talk();
    emit({ type: 'partial', committed: 'keep this', tail: '' });
    h.rerender(wrap('voice-cover', 'chat', true));
    expect(voice.stop).toHaveBeenCalledOnce();
    emit({ type: 'final', text: 'keep this' });
    h.rerender(wrap('voice-cover'));
    expect(box().value).toBe('keep this ');
  });
});

describe('an engine error that is not this box’s dictation', () => {
  it('(writing out a recording uses the same engine) raises no voice typing card', async () => {
    render(wrap('voice-other'));
    await act(async () => { await Promise.resolve(); });
    emit({ type: 'error', message: 'engine stopped while writing out' });
    expect(screen.queryByRole('dialog', { name: 'Voice' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Speak your message' })).toBeInTheDocument();
  });
});

describe('Try again while the last words are still being written', () => {
  it('waits for them, so they are not typed twice', async () => {
    Object.assign(voice, { sendAudio: vi.fn(), micAccess: vi.fn().mockResolvedValue('granted') });
    render(wrap('voice-lost'));
    await talk();
    emit({ type: 'partial', committed: 'hello', tail: 'world' });
    await act(async () => { micLost(); });
    const retry = () => screen.getByRole('button', { name: 'Try again' });
    await act(async () => { fireEvent.click(retry()); });
    emit({ type: 'final', text: 'hello world' });
    expect(box().value).toBe('hello world ');
    // Once the words are in, Try again listens again.
    await act(async () => { fireEvent.click(retry()); });
    expect(voice.start).toHaveBeenCalledTimes(2);
    expect(box().value).toBe('hello world ');
  });
});

describe('a tap on a mic that was blocked', () => {
  it('looks again and starts listening when it can now', async () => {
    voice.start.mockRejectedValueOnce(new Error(MIC_REFUSED_SENTENCE));
    render(wrap('voice-again'));
    await talk();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: "Voice isn't available" })); });
    expect(voice.start).toHaveBeenCalledTimes(2);
    expect(screen.getByRole('button', { name: 'Stop listening' })).toBeInTheDocument();
    expect(screen.queryByRole('dialog', { name: 'Voice' })).toBeNull();
  });
});

