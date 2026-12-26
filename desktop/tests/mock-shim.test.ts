// The few cases that tie the workbench's fake backend to REAL app code or the real contract:
// the real chat reducer and theme validator run on what the fake serves, and the fake's answer
// shapes match the real bridge types. The fake's own behaviour is deliberately not tested: a
// break there shows up the next time a screenshot run fails.
import { describe, it, expect, vi } from 'vitest';
import { createStore } from '../src/renderer/dev/workbench/mock-store';
import { createMockShim, setLatency } from '../src/renderer/dev/workbench/mock-shim';
import { validateTheme } from '../src/renderer/themes/theme-validator';
import { chatReducer } from '../src/renderer/state/chat-reducer';
import { eventToAction } from '../src/renderer/state/transcript-event-actions';
import { createSessionChatState, type ChatState } from '../src/renderer/state/chat-types';
import type { TranscriptEvent, TranscriptPageResult } from '../src/shared/types';

// Latency is real, so it would add 150ms to every awaited call in this file.
setLatency(0);

describe('fake backend vs the real app', () => {
  const shim = (scenario: Parameters<typeof createStore>[0] = 'default') =>
    createMockShim(createStore(scenario)) as any;

    // WHY (2026-10-21, #79): a native send must record the typed message in the transcript first,
  // like the real backend. That echo is what un-pends the bubble; without it the bubble stayed
  // the timeline's tail and the scripted reply drew ABOVE the message it answered.
  it('a native send echoes the typed message AFTER its ack, so the app\'s bubble is confirmed and sits above the reply', async () => {
    vi.stubGlobal('location', { search: '?reply=theme-builder&replySpeed=50' });
    vi.useFakeTimers();
    try {
      const c = shim();
      const events: any[] = [];
      let st: ChatState = new Map([['wb-2', createSessionChatState()]]);
      const apply = (a: any) => { st = chatReducer(st, a); };
      c.on.transcriptEvent((e: any) => { events.push(e); eventToAction(e, {} as any).forEach(apply); });
      // The app's order (submit-outgoing.ts sendToNative): await the ack, THEN draw the bubble.
      expect(await c.native.send('wb-2', 'build me a theme')).toEqual({ status: 'sent' });
      expect(events).toEqual([]); // no echo yet: a bubble must exist before the echo can confirm it
      apply({ type: 'USER_PROMPT', sessionId: 'wb-2', content: 'build me a theme', timestamp: Date.now() });
      await vi.advanceTimersByTimeAsync(5000);
      expect(events[0]).toMatchObject({ type: 'user-message', data: { text: 'build me a theme' } });
      const tl = st.get('wb-2')!.timeline as any[];
      const users = tl.filter((t) => t.kind === 'user');
      expect(users).toHaveLength(1); // not drawn twice
      expect(users[0].pending).toBeFalsy(); // confirmed, so not pinned to the tail
      expect(tl[0].kind).toBe('user'); // and above the assistant's reply
    } finally { vi.useRealTimers(); vi.unstubAllGlobals(); }
  });

  // session.destroy is typed `Promise<boolean>` in useIpc.ts, NOT {ok}. Getting
  // this wrong would have the caller treat a refusal as success.
  it('session.destroy resolves a boolean, and false when refused', async () => {
    expect(await shim().session.destroy('wb-1')).toBe(true);
    const refused = shim('refused');
    const before = (await refused.session.list()).length;
    expect(await refused.session.destroy('wb-1')).toBe(false);
    expect((await refused.session.list()).length).toBe(before);
  });

  // Every write honours `refused`, not just the tag/flag/note trio. A write
  // that quietly succeeds under this scenario is worse than no scenario at
  // all — it teaches the reviewer the revert path is fine when it never ran.
  it('defaults.set is refused too', async () => {
    const c = shim('refused');
    // The real defaults:set answers null when it could not write (contract: SessionDefaults | null).
    expect(await c.defaults.set({ model: 'opus' })).toBeNull();
    expect((await c.defaults.get()).model).not.toBe('opus');
  });

  it('models.memoryCheck returns a verdict from the real union', async () => {
    const res = await shim().models.memoryCheck('qwen2.5-coder:14b');
    expect(['ok', 'tight', 'too-large']).toContain(res.verdict);
  });

  // theme-context.tsx does `validateTheme(JSON.parse(raw))` and swallows the
  // failure with a console.warn — so a corrupt vendored pack would just quietly
  // never appear in the picker. Catch it here instead.
  it('serves a vendored community theme that parses and validates', async () => {
    const c = shim();
    const slugs = await c.theme.list();
    expect(slugs).toContain('halftone-dimension');

    const raw = await c.theme.readFile('halftone-dimension');
    const parsed = JSON.parse(raw);
    expect(parsed.slug).toBe('halftone-dimension');
    expect(parsed.source).toBe('community');
    expect(validateTheme(parsed)).toBeTruthy();
  });

  it('providers.agySkillsStatus answers in its own shape (null: no import yet), not the catch-all list', async () => {
    expect(await shim().providers.agySkillsStatus()).toBeNull();
  });

  // Fix (final review): SpecialistsSection's "Open folder" button reads
  // shell.openPath's resolved value as an error message whenever it is truthy
  // (real openPath resolves '' on success, an error string on failure). Before
  // this fix `shell` had no hand-written entry, so the call fell through to the
  // catch-all, which resolves EVERY unknown member to `[]` — truthy, so the
  // button always showed a blank error box. A unit test stubbing the IPC
  // channel directly would not catch this; it has to exercise the mock shim's
  // own resolution path the way the component actually calls it.
  it('shell.openPath resolves to the empty-string success value, not []', async () => {
    const result = await shim().shell.openPath('/home/destin/.youcoded/specialists');
    expect(result).toBe('');
    // The exact assertion SpecialistsSection.tsx's openFolder handler makes —
    // pin the READING, not just the value, so a future change that keeps the
    // value '' but breaks the type (e.g. wrapping it in an object) still fails.
    expect(Boolean(result)).toBe(false);
  });

});

describe('transcript fixture', () => {
  const ID = 'wb-past-0';
  const KEY = `preview:${ID}`;

  async function allPages(): Promise<TranscriptPageResult[]> {
    const shim = createMockShim(createStore('default')) as any;
    const pages: TranscriptPageResult[] = [];
    let before: number | undefined;
    for (let n = 0; n < 20; n++) {
      const res = await shim.chatsearch.read({ provider: 'claude', id: ID, ...(before === undefined ? {} : { before }) });
      expect(res.ok).toBe(true);
      pages.push(res);
      if (!res.hasMore) break;
      before = res.cursor.offset;
    }
    return pages;
  }

  // Exactly what SessionPreviewPane does with each page.
  function replay(pages: TranscriptPageResult[]) {
    let state: ChatState = chatReducer(new Map(), { type: 'SESSION_INIT', sessionId: KEY });
    for (const p of pages) {
      state = chatReducer(state, { type: 'HISTORY_PAGE_LOADED', sessionId: KEY, events: p.events, cursor: p.cursor, hasMore: p.hasMore });
    }
    return state.get(KEY)!;
  }

  it('pages back to the start without repeating anything', async () => {
    const pages = await allPages();
    expect(pages.length).toBeGreaterThan(1);
    const uuids = pages.flatMap((p) => p.events.map((e: TranscriptEvent) => e.uuid));
    expect(new Set(uuids).size).toBe(uuids.length);
    expect(pages.every((p) => p.events.every((e: TranscriptEvent) => e.sessionId === KEY))).toBe(true);
  });

  it('replays into a chat with a real tool group inside an assistant turn', async () => {
    const s = replay(await allPages());
    expect(s.toolGroups.size).toBeGreaterThan(0);
    expect([...s.toolCalls.values()].every((t) => t.status === 'complete')).toBe(true);
    expect(s.timeline.filter((e) => e.kind === 'user').length).toBe(24);
  });
});
