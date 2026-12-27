// Every screen turns transcript events into actions through ONE function, `eventToAction`
// (state/transcript-event-actions.ts). Guards:
//  - an unhandled new event type: its `never` check, and ALL_TYPES (a Record over the union,
//    type-checked by verify.sh);
//  - the buddy drifting from the main window: every variant runs through both option sets and
//    both screens use the one shared listener;
//  - a missing tool-use timestamp: the action type requires it.
import { describe, it, expect } from 'vitest';
import type { TranscriptEventType } from '../src/shared/types';
import type { ChatAction } from '../src/renderer/state/chat-types';
import { eventToAction } from '../src/renderer/state/transcript-event-actions';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { MATRIX, MATRIX_TYPES } from './helpers/transcript-event-matrix';

// A Record over the union: adding a TranscriptEventType without a row here is a
// COMPILE error, so the matrix below cannot silently miss a new type.
const ALL_TYPES: Record<TranscriptEventType, true> = {
  'user-message': true, 'user-interrupt': true, 'assistant-text': true, 'tool-use': true,
  'tool-result': true, 'replay-complete': true, 'turn-complete': true, 'assistant-thinking': true,
  'session-error': true, 'skill-invoked': true, 'context-clear': true, 'model-switch': true, 'compact-summary': true,
  'subagent-usage': true, 'background-task': true, 'peer-delivery': true, 'chat-moved': true,
};

// The options each window passes (App.tsx, useBuddyFeed.ts). Same compaction flag so
// the comparison isolates what the OPTIONS change; the buddy has no statusline.
const mainWindow = (pending: boolean | undefined) => ({ live: true, compactionPending: pending, fallbackContextTokens: 777 });
const buddyWindow = (pending: boolean | undefined) => ({ live: true, compactionPending: pending, fallbackContextTokens: null });

describe('transcript event surface parity', () => {
  it('the matrix exercises every transcript event type', () => {
    expect([...MATRIX_TYPES].sort()).toEqual(Object.keys(ALL_TYPES).sort());
  });

  it('every event type draws something on the buddy (no type is skipped)', () => {
    for (const type of Object.keys(ALL_TYPES)) {
      const cases = MATRIX.filter((m) => m.event.type === type);
      const draws = cases.some((c) => eventToAction(c.event, buddyWindow(c.ctx?.compactionPending)).length > 0);
      expect(draws, `${type} yields no action for the buddy`).toBe(true);
    }
  });

  describe('main window and buddy window translate every payload of every type identically', () => {
    for (const c of MATRIX) {
      it(c.name, () => {
        const pending = c.ctx?.compactionPending;
        const main = eventToAction(c.event, mainWindow(pending));
        const buddy = eventToAction(c.event, buddyWindow(pending));
        // The only thing the options may change is the compaction marker's "after"
        // figure when the event carries none: the statusline fallback, which the
        // buddy does not have. Everything else is the same action for the same event.
        const normalise = (actions: ChatAction[]) => actions.map((a) => (
          a.type === 'COMPACTION_COMPLETE' && (c.event.data as { contextUsedAfter?: number }).contextUsedAfter === undefined
            ? { ...a, afterContextTokens: 'FALLBACK' }
            : a
        ));
        expect(normalise(buddy)).toEqual(normalise(main));
      });
    }

    it('the statusline fallback only ever feeds the marker\'s "after" figure', () => {
      const c = MATRIX.find((m) => m.name === 'compact-summary pending, statusline fallback')!;
      if (c.event.type !== 'compact-summary') throw new Error('Expected summary fixture');
      const certified = { ...c.event, data: { ...c.event.data, operationId: 'host-certified' } };
      const main = eventToAction(certified, mainWindow(true)).find((a) => a.type === 'COMPACTION_COMPLETE') as Extract<ChatAction, { type: 'COMPACTION_COMPLETE' }>;
      const buddy = eventToAction(certified, buddyWindow(true)).find((a) => a.type === 'COMPACTION_COMPLETE') as Extract<ChatAction, { type: 'COMPACTION_COMPLETE' }>;
      expect(main.afterContextTokens).toBe(777);
      expect(buddy.afterContextTokens).toBeNull();
      expect(buddy.markerId).toBe(main.markerId); // the same dedupe key either way
    });
  });

  describe('the two screens share ONE listener, with no ledger of skipped types', () => {
    const src = (p: string) => readFileSync(fileURLToPath(new URL(`../src/renderer/${p}`, import.meta.url)), 'utf8');
    it('App and the buddy both attach through state/screen-feed, and neither translates events itself', () => {
      for (const file of ['hooks/useChatFeeds.ts', 'components/buddy/useBuddyFeed.ts']) {
        const code = src(file);
        expect(code, file).toContain('attachTranscriptFeed(');
        expect(code, file).toContain('attachSessionLiveFeed(');
        expect(code, file).not.toMatch(/\beventToAction\(/);
        expect(code, file).not.toMatch(/\bapplySessionLive\(/);
      }
    });
    it('the old BUDDY_LIVE ledger file is gone', () => {
      expect(existsSync(fileURLToPath(new URL('../src/renderer/components/buddy/buddy-live-events.ts', import.meta.url)))).toBe(false);
    });
  });

  describe('every tool-use action carries the event timestamp', () => {
    it('on a live stream and on a page, with and without a subagent stamp', () => {
      const toolUses = MATRIX.filter((c) => c.event.type === 'tool-use');
      expect(toolUses.length).toBeGreaterThan(0);
      for (const c of toolUses) {
        for (const opts of [mainWindow(false), buddyWindow(false), { live: false }]) {
          const [action] = eventToAction(c.event, opts);
          expect(action.type).toBe('TRANSCRIPT_TOOL_USE');
          expect((action as { timestamp?: number }).timestamp).toBe(c.event.timestamp);
        }
      }
    });

    it('is enforced by the type: an action without it does not compile', () => {
      // `timestamp` is REQUIRED on TRANSCRIPT_TOOL_USE, so a producer that forgets it
      // (the buddy once did, and every specialist note fell to the tail there) fails
      // `npm run typecheck`. This expression is the proof; it never runs.
      const forgotten = (): ChatAction =>
        // @ts-expect-error timestamp is required on TRANSCRIPT_TOOL_USE
        ({ type: 'TRANSCRIPT_TOOL_USE', sessionId: 's', uuid: 'u', toolUseId: 't', toolName: 'Read', toolInput: {} });
      expect(typeof forgotten).toBe('function');
    });
  });
});
