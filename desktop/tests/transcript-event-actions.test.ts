// tests/fixtures/transcript-event-actions.golden.json records what each screen did (`app`,
// `buddy`, history `page`) for every event type x payload variant in
// tests/helpers/transcript-event-matrix.ts, before the translators merged into one. So it
// pins behaviour, not whatever the code does now. Deliberate departures from it are asserted
// below.
import { describe, it, expect } from 'vitest';
import golden from './fixtures/transcript-event-actions.golden.json';
import { MATRIX } from './helpers/transcript-event-matrix';
import { eventToAction } from '../src/renderer/state/transcript-event-actions';
import { pageEventToActions } from '../src/renderer/state/transcript-page-actions';
import type { TranscriptEvent } from '../src/shared/types';
import { clearDividerId } from '../src/shared/divider-ids';
import { malformedEv } from './helpers/transcript-events';

// 'chat-moved' is newer than the recording: it draws one plain note line on every screen.
const RECORDED = MATRIX.filter((c) => c.event.type !== 'chat-moved');
describe('a chat that moved', () => {
  it('leaves its own note line, live and from history', () => {
    const c = MATRIX.find((m) => m.event.type === 'chat-moved')!;
    for (const live of [true, false]) expect(eventToAction(c.event, { live })).toEqual([expect.objectContaining({ type: 'AGY_NOTE', markerId: `chat-moved-${c.event.uuid}` })]);
  });
});

// JSON round trip: the golden file cannot hold `undefined`, and a reducer treats
// a missing field and an undefined one the same.
const plain = (v: unknown) => JSON.parse(JSON.stringify(v ?? null));


// The one departure from the recorded main-window output (see the header): a live clear carries no divider id.
const withoutLiveClearMarker = (type: string, action: any) => {
  if (type !== 'context-clear' || action?.type !== 'CLEAR_TIMELINE') return action;
  const { markerId: _m, ...rest } = action;
  return rest;
};

// The tool-result departure (see the header): the recorded action plus the event's own time.
const withToolResultTime = (event: TranscriptEvent, action: any) =>
  action?.type === 'TRANSCRIPT_TOOL_RESULT' ? { ...action, timestamp: event.timestamp } : action;

// The tool-preparing departure: it can be a reply's first content, so it carries the event's time.
const withPreparingTime = (event: TranscriptEvent, action: any) =>
  action?.type === 'NATIVE_TOOL_PREPARING' ? { ...action, timestamp: event.timestamp } : action;

// Deliberate summary departure: restore native boundaries on every screen,
// retain CC resume-summary suppression, and preserve the recorded event time.
function expectedSummary(event: TranscriptEvent, fallback: number | null = null) {
  if (event.type !== 'compact-summary') throw new Error('Expected summary fixture');
  const { sessionId, uuid, timestamp, data: d } = event;
  const recorded = d.contextUsedAfter !== undefined || d.contextUsedBefore !== undefined
    || d.usage !== undefined || d.autoCompaction !== undefined
    || d.retainedFromUuid !== undefined || d.compactionRecord !== undefined;
  return [
    ...(d.contextUsedAfter !== undefined || d.usage ? [{ type: 'NATIVE_HISTORY_REWRITTEN', sessionId, uuid,
      contextUsedTokens: d.contextUsedAfter ?? null, usage: d.usage }] : []),
    ...(recorded ? [{ type: 'COMPACTION_COMPLETE', sessionId,
      markerId: `compact-done-${uuid}`, timestamp, ...(recorded ? { recorded: true } : {}),
      afterContextTokens: d.contextUsedAfter ?? fallback, beforeContextTokens: d.contextUsedBefore,
      ...(d.summary ? { summary: d.summary } : {}), ...(d.autoCompaction ? { auto: true } : {}),
      ...(d.retainedFromUuid !== undefined ? { retainedFromUuid: d.retainedFromUuid } : {}),
    }] : []),
  ];
}

describe('eventToAction reproduces the old main-window switch', () => {
  for (const c of RECORDED) {
    it(c.name, () => {
      const actions = eventToAction(c.event, {
        live: true,
        compactionPending: c.ctx?.compactionPending,
        fallbackContextTokens: c.ctx?.statuslineContextTokens ?? null,
      });
      const old = (golden as any)[c.name].app as { via: string; action: unknown }[];
      expect(plain(actions)).toEqual(c.event.type === 'compact-summary'
        ? plain(expectedSummary(c.event, c.ctx?.statuslineContextTokens ?? null))
        : old.map((o) => plain(withPreparingTime(c.event, withToolResultTime(c.event, withoutLiveClearMarker(c.event.type, o.action))))));
      // The golden's `via` (direct vs batched) is not compared: every action is batched
      // (tests/transcript-routing.test.ts).
    });
  }
});

describe('eventToAction with live:false reproduces pageEventToActions', () => {
  for (const c of RECORDED) {
    it(c.name, () => {
      const old = (golden as any)[c.name].page;
      const expected = c.event.type === 'compact-summary' ? expectedSummary(c.event) : old ? [withToolResultTime(c.event, old)] : [];
      expect(plain(eventToAction(c.event, { live: false }))).toEqual(plain(expected));
      expect(plain(pageEventToActions(c.event))).toEqual(plain(expected));
    });
  }

  it('a page keeps both the summary accounting and boundary actions', () => {
    const c = MATRIX.find(c => c.name === 'compact-summary pending, harness figures')!;
    expect(pageEventToActions(c.event).map(a => a.type)).toEqual(['NATIVE_HISTORY_REWRITTEN', 'COMPACTION_COMPLETE']);
  });
});

// Old buddy output, minus differences that are approved or invisible in that window.
describe('eventToAction with buddy options reproduces the old buddy switch', () => {
  // The three types the old buddy never translated live: now closed (sync-fix6), pinned in the next block.
  const BUDDY_WAS_SKIPPING = new Set(['user-interrupt', 'skill-invoked', 'context-clear']);
  for (const c of RECORDED) {
    if (BUDDY_WAS_SKIPPING.has(c.event.type)) continue;
    it(c.name, () => {
      const actions = eventToAction(c.event, {
        live: true,
        compactionPending: c.ctx?.compactionPending,
        fallbackContextTokens: null,
      });
      const old = (golden as any)[c.name].buddy as { action: any }[];
      if (c.event.type === 'compact-summary') {
        expect(plain(actions)).toEqual(plain(expectedSummary(c.event)));
        return;
      }
      const stripInvisible = (a: any) => {
        const x = { ...a };
        // Nothing in the buddy window reads these (no ThinkingIndicator props, no totals).
        if (x.type === 'TRANSCRIPT_THINKING_HEARTBEAT') delete x.promptProcessing;
        if (x.type === 'NATIVE_SESSION_ERROR') { delete x.uuid; delete x.usage; }
        return x;
      };
      expect(plain(actions.map(stripInvisible))).toEqual(old.map((o) => plain(stripInvisible(withPreparingTime(c.event, withToolResultTime(c.event, o.action))))));
    });
  }
});

describe('the buddy now translates the three events it used to skip, as the main window does', () => {
  for (const c of MATRIX.filter((m) => ['user-interrupt', 'skill-invoked', 'context-clear'].includes(m.event.type))) {
    it(c.name, () => {
      const actions = eventToAction(c.event, { live: true, compactionPending: false, fallbackContextTokens: null });
      const main = (golden as any)[c.name].app as { action: unknown }[];
      expect(actions.length).toBeGreaterThan(0);
      expect(plain(actions)).toEqual(main.map((o) => withoutLiveClearMarker(c.event.type, o.action)));
    });
  }
});

describe('a clear\'s divider: a page draws it, a live event does not (the record draws it live)', () => {
  const clear = MATRIX.find((m) => m.event.type === 'context-clear')!.event;
  it('live: resets the turn with no divider id', () => {
    const [a] = eventToAction(clear, { live: true });
    expect(a).toMatchObject({ type: 'CLEAR_TIMELINE' });
    expect((a as { markerId?: string }).markerId).toBeUndefined();
  });
  it('page: draws it, with the id the computer\'s record uses for the same clear', () => {
    expect(eventToAction(clear, { live: false })[0]).toMatchObject({ type: 'CLEAR_TIMELINE', markerId: clearDividerId(clear.uuid) });
  });
});

describe('compaction certification and explicit legacy fallback', () => {
  const summary = malformedEv('compact-summary', { summary: 'Unproven old summary' }, { sessionId: 's', uuid: 'old', timestamp: 1 });
  it('does not turn an uncertified CC summary into success just because another operation is pending', () => {
    expect(eventToAction(summary, { live: true, compactionPending: true })).toEqual([]);
    expect(eventToAction(summary, { live: true, compactionPending: true, allowLegacyCompaction: false })).toEqual([]);
  });
  it('keeps the pending-only compatibility path exclusive to explicitly legacy hosts', () => {
    expect(eventToAction(summary, { live: true, compactionPending: true, allowLegacyCompaction: true }))
      .toEqual([expect.objectContaining({ type: 'COMPACTION_COMPLETE', markerId: 'compact-done-old' })]);
    expect(eventToAction(summary, { live: false, compactionPending: true, allowLegacyCompaction: true })).toEqual([]);
  });
});

describe('eventToAction ignores what it does not know', () => {
  it('returns nothing, and does not throw, for an unknown type (Kotlin sends streaming-text)', () => {
    // Kotlin's flat, data-less 'streaming-text' is not in the union at all.
    const e = malformedEv('streaming-text', undefined, { sessionId: 's', uuid: 'u', timestamp: 1 });
    expect(eventToAction(e, { live: true })).toEqual([]);
    expect(eventToAction(e, { live: false })).toEqual([]);
  });
});

// A malformed line must never throw inside an IPC listener, on any screen.
describe('eventToAction on events with a missing text or data bag', () => {
  const PATHS: Array<[string, (e: TranscriptEvent) => ReturnType<typeof eventToAction>]> = [
    ['main window (live)', (e) => eventToAction(e, { live: true })],
    ['buddy (live)', (e) => eventToAction(e, { live: true, compactionPending: false, fallbackContextTokens: null })],
    ['history page', (e) => eventToAction(e, { live: false })],
  ];
  const bare = (type: string, data?: unknown) =>
    malformedEv(type, data, { sessionId: 's', uuid: 'u', timestamp: 1 });

  for (const [path, run] of PATHS) {
    it(`${path}: an assistant-text with no text becomes an empty text`, () => {
      for (const data of [undefined, {}]) {
        expect(run(bare('assistant-text', data))).toEqual([expect.objectContaining({ type: 'TRANSCRIPT_ASSISTANT_TEXT', text: '' })]);
      }
    });

    it(`${path}: a user-message with no text draws no bubble`, () => {
      for (const data of [undefined, {}, { text: '' }]) expect(run(bare('user-message', data))).toEqual([]);
    });

    it(`${path}: no event type throws when its data bag is missing`, () => {
      for (const c of RECORDED) {
        expect(() => run(malformedEv(c.event.type, undefined, { uuid: c.event.uuid })), `${c.event.type}`).not.toThrow();
        expect(() => run(malformedEv(c.event.type, {}, { uuid: c.event.uuid })), `${c.event.type} {}`).not.toThrow();
      }
    });
  }
});

it('files recorded as attached (assistant and Antigravity chats) are drawn as chips, as the queue\'s are', () => {
  const [action] = eventToAction({ type: 'user-message', sessionId: 's', uuid: 'u', timestamp: 1, data: { text: '', attachments: ['/tmp/up/shot.png'] } } as never, {} as never);
  expect(action).toMatchObject({ type: 'TRANSCRIPT_USER_MESSAGE', attachedFiles: ['/tmp/up/shot.png'] });
});
