// @vitest-environment jsdom
// A send whose answer was lost puts its words back in the box. Once the chat shows that the message arrived, by whatever road, the box must not still offer it (pressing Send would run it twice).
// The real message box and send code; the computer that runs the chat is a stand-in.
import '@testing-library/jest-dom/vitest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
vi.setConfig({ testTimeout: 60_000 });
import { queueBrowserStorage } from '../helpers/queue-browser-storage';
import { ChatProvider } from '../../src/renderer/state/chat-context';
import { SkillProvider } from '../../src/renderer/state/skill-context';
import InputBar from '../../src/renderer/components/InputBar';
import { applyWatchState, resetWatchStates } from '../../src/renderer/state/watch-state';
import { resetChatDraftForTests, syncTabs } from '../../src/renderer/state/chat-draft';
import { eventToAction } from '../../src/renderer/state/transcript-event-actions';
import { routeSessionLive } from '../../src/renderer/state/transcript-batch';
import { settleSavedQueueSends } from '../../src/renderer/state/submit-outgoing';
import { allUnconfirmedSends } from '../../src/renderer/state/unconfirmed-sends';
import { settle } from './watch-world';

class NoopResizeObserver { observe() {} unobserve() {} disconnect() {} }
const UUID_A = '11111111-1111-4111-8111-111111111111'; const UUID_B = '22222222-2222-4222-8222-222222222222';
beforeEach(() => { Object.defineProperty(window, 'localStorage', { value: queueBrowserStorage(), configurable: true }); (global as any).ResizeObserver = NoopResizeObserver; });
afterEach(() => { cleanup(); resetChatDraftForTests(); resetWatchStates(); vi.restoreAllMocks(); });

type Kind = 'claude' | 'native';
/** `answer`: 'ok', 'lost' (it takes the message, nothing comes back) or 'held' (the answer waits for release(), which loses it). `asks`: whether the re-check gets through. */
function computer() {
  const taken = new Set<string>(); const ran: string[] = []; const ids: string[] = [];
  const c = { ran, ids, answer: 'ok' as 'ok' | 'lost' | 'held', asks: false, release: () => {} };
  const take = async (id: string, text: string) => {
    ids.push(id); if (!taken.has(id)) { taken.add(id); ran.push(text); }
    if (c.answer === 'held') await new Promise<void>((r) => { c.release = r; });
    if (c.answer !== 'ok') throw new Error('no answer');
  };
  (window as any).claude = {
    native: { supported: true, send: async (_s: string, text: string, _f: string[], id: string) => { await take(id, text); return { status: 'sent' }; } },
    session: {
      sendInput: vi.fn(),
      sendOutcomes: async (_s: string, asked: string[]) => { if (!c.asks) throw new Error('no answer'); return { outcomes: Object.fromEntries(asked.filter((i) => taken.has(i)).map((i) => [i, 'received'])) }; },
      queue: { action: async (_s: string, a: any) => {
        if (a.kind === 'identity') return { status: 'identity', identity: { queueId: UUID_A, sendEpoch: UUID_B } };
        if (a.kind === 'lookup') { if (!c.asks) throw new Error('no answer'); return { status: 'lookup', found: taken.has(a.sendId), identity: { queueId: UUID_A, sendEpoch: UUID_B } }; }
        await take(a.payload.sendId, a.payload.originalText);
        return { status: 'queued', itemId: a.payload.sendId, sendId: a.payload.sendId };
      } },
    },
    mesh: { state: async () => ({ on: true, devices: [] }), onNoticesChanged: () => () => undefined },
    skills: { list: vi.fn().mockResolvedValue([]), getFavorites: vi.fn().mockResolvedValue([]), getChips: vi.fn().mockResolvedValue([]), getCuratedDefaults: vi.fn().mockResolvedValue([]) },
  };
  return c;
}
const box = () => screen.getByRole('textbox') as HTMLTextAreaElement;
const wait = (ms = 400) => act(async () => { await new Promise((r) => setTimeout(r, ms)); });
const type = (v: string) => act(async () => { fireEvent.change(box(), { target: { value: v } }); });
const enter = async () => { await act(async () => { fireEvent.keyDown(box(), { key: 'Enter' }); await settle(); }); await wait(); };
function show(kind: Kind) {
  syncTabs(['s']); applyWatchState({ sessionId: 's', state: 'live' } as never);
  render(<ChatProvider><SkillProvider><InputBar sessionId="s" provider={kind} /></SkillProvider></ChatProvider>);
}
/** The chat shows the message: its own line (built-in), or the running computer's queue saying which line or row each send became (Claude Code). */
const arrives = (kind: Kind, sendId: string, row?: { takenBack: true }) => act(async () => {
  if (kind === 'native') eventToAction({ type: 'user-message', sessionId: 's', uuid: 'u1', timestamp: 1, data: { text: 'continue', sendId } } as never, {} as never);
  else routeSessionLive({ kind: 'queue', sessionId: 's', queue: row ? [{ queueId: 'q1', sendId, ...row }] : [], bound: row ? [] : [{ sendId, uuid: 'u1' }] } as never, { batcher: { push: () => {} }, contextTokens: () => null } as never);
  await settle();
});

for (const kind of ['claude', 'native'] as const) {
  describe(`${kind}: a message that arrived is not offered again`, () => {
    async function lost(c = computer()) {
      show(kind); c.answer = 'lost'; await type('continue'); await enter(); c.answer = 'ok';
      await vi.waitFor(() => expect(box().value).toBe('continue'));
      expect(c.ran).toEqual(['continue']);
      return c;
    }
    it('the chat shows the line: the box empties, and Send does not run it again', async () => {
      const c = await lost();
      await arrives(kind, c.ids[0]);
      expect(box().value).toBe('');
      await enter();
      expect(c.ran).toEqual(['continue']);
    });
    it('the re-check finds it: the box empties', async () => {
      const c = await lost(); c.asks = true;
      await act(async () => { await settleSavedQueueSends('s'); });
      await vi.waitFor(() => expect(box().value).toBe(''));
    });
    it('the chat shows the line before the answer is lost: the words never come back', async () => {
      const c = computer(); show(kind); c.answer = 'held';
      await type('continue'); await enter();
      await arrives(kind, c.ids[0]);
      await act(async () => { c.release(); await settle(); }); await wait();
      expect(box().value).toBe('');
      expect(allUnconfirmedSends()).toEqual([]);
    });
    it('the same words typed while it is still on its way stay in the box', async () => {
      const c = computer(); show(kind); c.answer = 'held';
      await type('continue'); await enter();
      await type('continue'); await arrives(kind, c.ids[0]);
      expect(box().value).toBe('continue');
      await act(async () => { c.release(); await settle(); }); await wait();
      expect(box().value).toBe('continue');
    });
    it('a new draft stays', async () => {
      const c = await lost(); await type('continue, please');
      await arrives(kind, c.ids[0]);
      expect(box().value).toBe('continue, please');
    });
  });
}

// Two windows of the app share the saved list and BOTH hear the chat's line; whichever hears it first takes the record. The box under test is the window that holds the words; the other is a second copy of the code.
describe('two windows on one chat', () => {
  /** What a browser gives windows that share storage: a write in one is told to the others, a moment later. */
  function shareStorage() {
    const set = window.localStorage.setItem.bind(window.localStorage);
    window.localStorage.setItem = (k: string, v: string) => { set(k, v); queueMicrotask(() => window.dispatchEvent(Object.assign(new Event('storage'), { key: k, newValue: v }))); };
  }
  async function otherWindow() {
    vi.resetModules();
    const events = await import('../../src/renderer/state/transcript-event-actions');
    /** it hears the line first; what it tells its own screen stays on its own screen */
    return (sendId: string) => act(async () => {
      const real = window.dispatchEvent.bind(window);
      const own = vi.spyOn(window, 'dispatchEvent').mockImplementation((e) => (e.type === 'youcoded:late-delivered-text' ? true : real(e)));
      events.eventToAction({ type: 'user-message', sessionId: 's', uuid: 'u1', timestamp: 1, data: { text: 'continue', sendId } } as never, {} as never);
      own.mockRestore();
      await settle();
    });
  }
  it('the other window hears the line first: this window still empties its box', async () => {
    shareStorage(); const c = computer(); show('native'); const hears = await otherWindow();
    c.answer = 'lost'; await type('continue'); await enter(); c.answer = 'ok';
    await vi.waitFor(() => expect(box().value).toBe('continue'));
    await hears(c.ids[0]);
    await vi.waitFor(() => expect(box().value).toBe(''));
    await enter();
    expect(c.ran).toEqual(['continue']);
  });
  it('the other window hears the line while this one still waits for its answer: the words never come back', async () => {
    shareStorage(); const c = computer(); show('native'); const hears = await otherWindow();
    c.answer = 'held'; await type('continue'); await enter();
    await hears(c.ids[0]);
    await act(async () => { c.release(); await settle(); }); await wait();
    expect(box().value).toBe('');
    expect(c.ran).toEqual(['continue']);
  });
});

it('claude: words a Stop hands back are not taken for an arrival', async () => {
  const c = computer(); show('claude'); c.answer = 'lost'; await type('continue'); await enter();
  await arrives('claude', c.ids[0], { takenBack: true });
  expect(box().value).toContain('continue');
});

// 1.3.5 and 1.3.6 saved an unanswered Claude Code send under another name
it('a send saved by the previous release is still looked after, and its words come back to the box', async () => {
  const request = { kind: 'enqueue', queueId: UUID_A, payload: { sendEpoch: UUID_B, sendId: 'old-1', originalText: 'from before the update', attachments: [], displayContent: 'from before the update' } };
  window.localStorage.setItem('youcoded:pending-queue-send:s:old-1', JSON.stringify(request));
  const c = computer(); c.asks = true; show('claude');
  await act(async () => { await settleSavedQueueSends('s'); });
  await vi.waitFor(() => expect(box().value).toBe('from before the update'));
  expect(window.localStorage.getItem('youcoded:pending-queue-send:s:old-1')).toBeNull();
});
