// @vitest-environment jsdom
// A send whose answer was lost keeps its number so that pressing Send again does not run it twice. The number is let go once the chat shows that line, on Discard, and after REUSE_MS:
// otherwise the same words typed later as a NEW message would report "sent" and never reach the assistant.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { queueBrowserStorage } from '../helpers/queue-browser-storage';

type Kind = 'claude' | 'native';
const UUID_A = '11111111-1111-4111-8111-111111111111'; const UUID_B = '22222222-2222-4222-8222-222222222222';
/** The computer that runs the chat: a number it has taken is never run again. `losing` = it takes the line and neither its answer nor the re-check arrives. */
function computer() {
  const taken = new Set<string>(); const ran: string[] = []; const ids: string[] = [];
  const c = { ran, ids, losing: false };
  const take = (id: string, text: string) => { ids.push(id); if (!taken.has(id)) { taken.add(id); ran.push(text); } };
  (window as any).claude = {
    native: { supported: true, send: async (_s: string, text: string, _f: string[], id: string) => { take(id, text); if (c.losing) throw new Error('no answer'); return { status: 'sent' }; } },
    session: {
      sendInput: vi.fn(),
      sendOutcomes: async () => { throw new Error('no answer'); },
      queue: { action: async (_s: string, a: any) => {
        if (a.kind === 'identity') return { status: 'identity', identity: { queueId: UUID_A, sendEpoch: UUID_B } };
        if (a.kind !== 'enqueue') throw new Error('no answer');
        take(a.payload.sendId, a.payload.originalText);
        if (c.losing) throw new Error('no answer');
        return { status: 'queued', itemId: a.payload.sendId, sendId: a.payload.sendId };
      } },
    },
  };
  return c;
}
/** A window showing the chat (a fresh load of the modules each time = a restarted app; the saved storage stays). */
async function screen(kind: Kind) {
  vi.resetModules();
  const out = await import('../../src/renderer/state/submit-outgoing');
  const watch = await import('../../src/renderer/state/watch-state');
  const events = await import('../../src/renderer/state/transcript-event-actions');
  const batch = await import('../../src/renderer/state/transcript-batch');
  watch.applyWatchState({ sessionId: 's', state: 'live' } as never);
  const o = () => ({ sessionId: 's', provider: kind, ptyText: 'continue', content: 'continue', paths: [], dispatch: vi.fn() });
  return {
    send: async () => { if (kind === 'native') await out.sendToNative(o()); else out.sendToClaudeCode(o()); await new Promise((r) => setTimeout(r, 60)); },
    /** the line appears in the chat: a transcript line (built-in), or the running computer's word on which line each send became (Claude Code) */
    shows: (sendId: string) => {
      if (kind === 'native') events.eventToAction({ type: 'user-message', sessionId: 's', uuid: 'u1', timestamp: 1, data: { text: 'continue', sendId } } as never, { live: true });
      else batch.routeSessionLive({ kind: 'queue', sessionId: 's', queue: [], bound: [{ sendId, uuid: 'u1' }] } as never, { batcher: { push: () => {} }, contextTokens: () => null });
    },
    discard: (sendId: string) => out.discardUnsent({ sessionId: 's', sendId, content: 'continue', attachments: [], dispatch: vi.fn() }),
  };
}
const later = (ms: number) => { const real = Date.now.bind(Date); vi.spyOn(Date, 'now').mockImplementation(() => real() + ms); };

beforeEach(() => { Object.defineProperty(window, 'localStorage', { value: queueBrowserStorage(), configurable: true }); });
afterEach(() => { vi.restoreAllMocks(); });

for (const kind of ['claude', 'native'] as const) {
  describe(`${kind}: the number of a send nobody confirmed`, () => {
    async function lost() {
      const c = computer(); const w = await screen(kind);
      c.losing = true; await w.send(); c.losing = false;
      expect(c.ran).toEqual(['continue']);
      return { c, w };
    }
    it('an honest resend soon after runs once', async () => {
      const { c, w } = await lost(); later(60_000); await w.send();
      expect(c.ran).toEqual(['continue']);
      expect(c.ids[1]).toBe(c.ids[0]);
    });
    it('once the chat shows the line, the same words are a new message', async () => {
      const { c, w } = await lost(); w.shows(c.ids[0]); await w.send();
      expect(c.ran).toEqual(['continue', 'continue']);
    });
    it('after Discard, the same words are a new message', async () => {
      const { c, w } = await lost(); w.discard(c.ids[0]); await w.send();
      expect(c.ran).toEqual(['continue', 'continue']);
    });
    it('some minutes later, the same words are a new message', async () => {
      const { c, w } = await lost(); later(6 * 60_000); await w.send();
      expect(c.ran).toEqual(['continue', 'continue']);
    });
    it('a restart keeps the number for the same few minutes, no longer', async () => {
      const { c } = await lost();
      const again = await screen(kind); later(60_000); await again.send();
      expect(c.ran).toEqual(['continue']);
      const c2 = computer(); window.localStorage.clear(); const w = await screen(kind); c2.losing = true; await w.send(); c2.losing = false;
      vi.restoreAllMocks(); later(6 * 60_000);
      await (await screen(kind)).send();
      expect(c2.ran).toEqual(['continue', 'continue']);
    });
  });
}
