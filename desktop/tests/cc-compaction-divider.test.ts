// Claude Code's own compactions leave a divider: typed or automatic, as they happen and after the chat is reopened.
// WHY the real line shapes: both faults were about what Claude Code WRITES. An automatic compaction has no /compact beside it,
// and since 2026-12 a typed one records the command after its summary; the app looked only for a command before it.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { emptyTurnUsageTally, parseTranscriptLine } from '../src/main/transcript-watcher';
import { PAGE_TURNS, readTranscriptPage } from '../src/main/transcript-page';
import { eventToAction } from '../src/renderer/state/transcript-event-actions';
import { chatReducer } from '../src/renderer/state/chat-reducer';
import { createSessionChatState } from '../src/renderer/state/chat-types';
import type { TranscriptEvent } from '../src/shared/types';

const S = 'desk-1';
const at = (s: number) => new Date(Date.UTC(2026, 11, 16, 21, 15, s)).toISOString();
const boundary = (trigger: string, s: number) => ({ type: 'system', subtype: 'compact_boundary', uuid: `b${s}`, timestamp: at(s), compactMetadata: { trigger, preTokens: 368491, postTokens: 45751 } });
const summary = (s: number) => ({ type: 'user', isCompactSummary: true, uuid: `s${s}`, timestamp: at(s), message: { role: 'user', content: 'The story so far' } });
const attachment = (s: number) => ({ type: 'attachment', uuid: `t${s}`, timestamp: at(s), attachment: { type: 'x' } });
const reply = (s: number, text: string) => ({ type: 'assistant', uuid: `a${s}`, timestamp: at(s), message: { id: `m${s}`, role: 'assistant', model: 'claude-opus-5-5', stop_reason: 'end_turn', content: [{ type: 'text', text }] } });
const ask = (s: number, text: string) => ({ type: 'user', uuid: `u${s}`, promptId: `p${s}`, timestamp: at(s), message: { role: 'user', content: text } });
const command = (s: number) => ask(s, '<command-name>/compact</command-name>\n<command-message>compact</command-message>\n<command-args></command-args>');

function parse(lines: object[]): TranscriptEvent[] {
  const tally = emptyTurnUsageTally();
  return lines.flatMap((l) => parseTranscriptLine(JSON.stringify(l), S, tally, 'recorded')) as TranscriptEvent[];
}
const fresh = () => new Map([[S, createSessionChatState()]]);
function dividers(state: ReturnType<typeof fresh>) {
  const s = state.get(S)!;
  return [...s.timeline.flatMap((e) => (e.kind === 'system-marker' ? [e.marker] : [])),
    ...[...s.assistantTurns.values()].flatMap((t) => t.segments.flatMap((g) => (g.type === 'system-marker' ? [g.marker] : [])))];
}
function live(events: TranscriptEvent[], state = fresh()) {
  for (const e of events) for (const a of eventToAction(e, { live: true, allowLegacyCompaction: false, compactionPending: false })) state = chatReducer(state, a) as typeof state;
  return state;
}
const reopened = (events: TranscriptEvent[]) =>
  chatReducer(fresh(), { type: 'HISTORY_PAGE_LOADED', sessionId: S, events, hasMore: false, cursor: null } as any) as ReturnType<typeof fresh>;

const AUTO = [ask(1, 'hello'), reply(2, 'hi'), boundary('auto', 5), attachment(6), attachment(7), summary(4), reply(9, 'carrying on')];
const TYPED = [ask(1, 'hello'), reply(2, 'hi'), boundary('manual', 5), summary(4), command(3), ask(8, 'next'), reply(9, 'ok')];

describe('a Claude Code compaction leaves a divider', () => {
  for (const [how, run] of [['as it happens', live], ['after reopening the chat', reopened]] as const) {
    it(`automatic, ${how}`, () => {
      const [marker, ...rest] = dividers(run(parse(AUTO)));
      expect(rest).toEqual([]);
      expect(marker).toMatchObject({ label: 'Compacted automatically · freed 322,740 tokens', variant: 'compact', summary: 'The story so far', timestamp: Date.parse(at(5)) });
    });
    it(`typed, with the command recorded after its summary, ${how}`, () => {
      const [marker, ...rest] = dividers(run(parse(TYPED)));
      expect(rest).toEqual([]);
      expect(marker).toMatchObject({ label: 'Compacted · freed 322,740 tokens' });
    });
  }

  it('is drawn once when the same lines arrive live and again in a page', () => {
    const events = parse(AUTO);
    const state = chatReducer(live(events), { type: 'HISTORY_PAGE_LOADED', sessionId: S, events, hasMore: false, cursor: null } as any) as ReturnType<typeof fresh>;
    expect(dividers(state)).toHaveLength(1);
  });

  it('a summary with no boundary still draws nothing (a resumed chat carries one)', () => {
    expect(dividers(live(parse([summary(1), reply(2, 'hi')])))).toEqual([]);
    expect(dividers(reopened(parse([summary(1), reply(2, 'hi')])))).toEqual([]);
  });

  const pending = (extra: object) => chatReducer(fresh(), { type: 'COMPACTION_PENDING', sessionId: S, cardId: 'c', timestamp: Date.parse(at(1)), beforeContextTokens: null, ...extra } as any) as ReturnType<typeof fresh>;
  it('ends the spinner "Resume from summary" raised, instead of leaving it to claim failure', () => {
    const state = live(parse([boundary('manual', 5), summary(4)]), pending({}));
    expect(state.get(S)!.compactionPending).toBeNull();
    expect(dividers(state)).toHaveLength(1);
  });
  it('an automatic one never ends a /compact the user is still waiting on', () => {
    expect(live(parse([boundary('auto', 5), summary(4)]), pending({ hostOwned: true })).get(S)!.compactionPending?.id).toBe('c');
  });
  it('a phone whose clock runs a little ahead still sees its spinner end', () => {
    const state = live(parse([boundary('manual', 5), summary(4)]), pending({ timestamp: Date.parse(at(50)) }));
    expect(state.get(S)!.compactionPending).toBeNull();
  });
  it('a page that starts on a message queued during the compaction still draws the divider', async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'cc-divider-')), 't.jsonl');
    const turns = (from: number) => Array.from({ length: PAGE_TURNS - 1 }, (_, i) => ask(from + i, `m${i}`));
    fs.writeFileSync(file, [ask(1, 'old'), boundary('auto', 5), ask(6, 'queued meanwhile'), summary(4), ...turns(10)].map((l) => JSON.stringify(l)).join('\n') + '\n');
    const page = await readTranscriptPage({ jsonlPath: file, sessionId: S } as any);
    expect(page.events[0]).toMatchObject({ type: 'user-message', data: { text: 'queued meanwhile' } });
    expect(dividers(reopened(page.events))).toHaveLength(1);
  });
});
