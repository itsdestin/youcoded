// What this device sees and does about unread replies and red dots reaches the chat, and what others wrote applies here.
import { describe, it, expect, vi } from 'vitest';
import { createReadState, type ReadMesh } from '../src/main/read-state-wiring';
import { ReplyAttention } from '../src/main/reply-attention';

function world(opts: { watching?: boolean } = {}) {
  const settings: Record<string, any> = {};
  let listener: (chat: string) => void = () => {};
  const mesh: ReadMesh = {
    settingsOf: async () => ({ ...settings }),
    setSetting: async (_c, field, value) => { settings[field] = value; return true; },
    knowsChat: async () => true,
    onRecordChange: (cb) => { listener = cb; return () => {}; },
  };
  let summary: any = { awaitingCount: 0, attention: 'ok' };
  const readElsewhere = vi.fn();
  let clock = 1000;
  const rs = createReadState({
    mesh: () => mesh, runningChat: () => 'native:c', shownChat: async () => 'native:c', summary: () => summary,
    attention: { watches: () => !!opts.watching, readElsewhere }, now: () => clock,
  });
  return { rs, settings, readElsewhere, change: () => listener('native:c'), setSummary: (s: any) => { summary = s; }, tick: (ms: number) => { clock += ms; } };
}
const settle = () => new Promise((r) => setTimeout(r, 0));

describe('unread and red across devices', () => {
  it('writes an unwatched reply, then that it was read, and a red dot while it lasts', async () => {
    const w = world();
    w.rs.marked('s', { at: 500, kind: 'reply' }); await settle();
    expect(JSON.parse(w.settings.unread).kind).toBe('reply');
    w.rs.seen('s'); await settle();
    expect(Number(w.settings.readTo)).toBeGreaterThanOrEqual(500);
    w.setSummary({ awaitingCount: 1, attention: 'ok' }); w.rs.summaryChanged('s'); await settle();
    expect(w.settings.waits).toBe('needs-you');
    w.rs.closed('s', false); await settle();
    expect(w.settings.waits).toBe('');
  });

  it('leaves the red dot alone when the chat moved away', async () => {
    const w = world();
    w.setSummary({ awaitingCount: 0, attention: 'error' }); w.rs.summaryChanged('s'); await settle();
    w.rs.closed('s', true); await settle();
    expect(w.settings.waits).toBe('error');
  });

  it('drops the light here once read elsewhere, and reads a reply that arrives while watched', async () => {
    const w = world({ watching: true });
    w.rs.marked('s', { at: 500, kind: 'reply' }); await settle();
    w.change(); await settle();
    expect(Number(w.settings.readTo)).toBeGreaterThanOrEqual(500);
    w.change(); await settle();
    expect(w.readElsewhere).toHaveBeenCalledWith('c');
  });

  it('is told by the light: marked when nobody watched, seen when looked at or answered', () => {
    const marked = vi.fn(); const seen = vi.fn(); let front = false;
    const ra = new ReplyAttention({
      conversationOf: (id) => id, reevaluate: () => {}, sessionIds: () => [], screenShowing: () => true, buddySession: () => null,
      chime: () => {}, load: async () => ({}), save: () => {}, marked, seen,
    });
    ra.notified('s', 'done');
    expect(marked).toHaveBeenCalledWith('s', expect.objectContaining({ kind: 'note' }));
    front = true; ra.report('desktop', 1, { sessionId: 's', front, input: true });
    expect(seen).toHaveBeenCalledWith('s');
    ra.answered('t');
    expect(seen).toHaveBeenCalledWith('t');
  });
});
