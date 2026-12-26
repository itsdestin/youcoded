// The chat state logic (the reducer behind the chat screen), driven the way a real session drives it: each
// scenario feeds the actions a conversation produces and checks what a person would see on screen.
// Covers sending, replay, queued messages, permission asks, specialists, background shells, attention, usage,
// compaction and dividers, plus reopening a saved conversation page by page.
import { describe, it, expect, vi, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { NativeHome } from '../src/main/native-home';
import { SessionStore, type NativeSessionHeader } from '../src/main/harness/session-store';
import { readTranscriptPage } from '../src/main/transcript-page';
import { parseTranscriptLine } from '../src/main/transcript-watcher';
import { chatReducer, markOrphanedShellRuns } from '../src/renderer/state/chat-reducer';
import { applyOpenReply, holdHistoryUntilPage } from '../src/renderer/state/session-fill';
import { projectTimeline } from '../src/renderer/state/timeline-presentation';
import { serializeChatState, deserializeChatState, createSessionChatState } from '../src/renderer/state/chat-types';
import type { ChatState, ChatAction } from '../src/renderer/state/chat-types';
import { hookEventToAction } from '../src/renderer/state/hook-dispatcher';
import { eventToAction } from '../src/renderer/state/transcript-event-actions';
import { pageEventToActions } from '../src/renderer/state/transcript-page-actions';
import { selectNativeStatusChips } from '../src/renderer/components/StatusBar';
import { buildUsageSnapshot } from '../src/renderer/state/usage-snapshot';
import { emptyTotals } from '../src/renderer/state/session-totals';
import type { HookEvent, SpecialistRunView, ShellRunView, TranscriptEvent, TranscriptEventType, DataOf } from '../src/shared/types';
import { ev as mkEv } from './helpers/transcript-events';
import {
  S, start, feed, from, act_ as act, send, heard, say, think, toolUse, result, done, beat, ask, answered, expired, child,
  ss, tool, users, userTexts, kinds, turns, segments, texts, slots, markers,
} from './helpers/chat-timeline';

const queued = (st: ChatState, queueId: string, content: string, timestamp: number) =>
  feed(st, act('QUEUE_SYNCED', { queue: [...(ss(st).queuedMessages ?? []), { queueId, content, timestamp }] }));
// WHY: an unchanged state object means "no re-render"; many rows assert exactly that.
const sameState = (st: ChatState, a: ChatAction) => expect(chatReducer(st, a)).toBe(st);
const U = (o: Record<string, number | boolean> = {}) => ({ inputTokens: 10, outputTokens: 2, cacheReadTokens: 0, cacheCreationTokens: 0, ...o });
const withCards = (st: ChatState, edit: (c: Map<string, any>) => void) => { const s0 = ss(st); const c = new Map(s0.toolCalls); edit(c); return new Map(st).set(S, { ...s0, toolCalls: c }); };

describe('a conversation from send to turn end', () => {
  it('walks one exchange: send, confirm, reasoning, text, tools, results, end', () => {
    let st = from(send('read it', 900));
    expect(ss(st).isThinking).toBe(true);
    expect(users(st)).toMatchObject([{ pending: true }]);
    st = feed(st, heard('u1', 'read it', 1000));   // the transcript confirms the optimistic bubble in place
    expect(users(st)).toMatchObject([{ pending: false }]);
    expect(users(st)[0].message.timestamp).toBeDefined();
    expect(ss(st)).toMatchObject({ isThinking: true, currentGroupId: null });

    st = feed(st, think('r1', 'Let me ', 1001, { partId: 'rp1' }), think('r2', 'look', 1002, { partId: 'rp1' }),
      say('a1', 'Looking', 1003, { partId: 'p1', model: 'claude-sonnet-4-6' }), say('a2', ' closer', 1004, { partId: 'p1' }));
    expect(segments(st)).toMatchObject([{ type: 'reasoning', content: 'Let me look' }, { type: 'text', content: 'Looking closer' }]);
    expect(turns(st)[0].model).toBe('claude-sonnet-4-6');   // known while still streaming, not clobbered by later chunks

    st = feed(st, toolUse('t1', 'Read', { file_path: '/a.ts' }), toolUse('t2', 'Bash', { command: 'ls' }));
    expect(ss(st).toolGroups.size).toBe(1);   // tools batched in one step share a group
    expect(tool(st, 't1')).toMatchObject({ status: 'running', input: { file_path: '/a.ts' } });
    const group1 = ss(st).currentGroupId;
    st = feed(st, result('t1', 'file contents'), result('t2', 'no such dir', true));
    expect(tool(st, 't1')).toMatchObject({ status: 'complete', response: 'file contents' });
    expect(tool(st, 't2')).toMatchObject({ status: 'failed', error: 'no such dir' });
    st = feed(st, say('a3', 'next step', 1010), toolUse('t3', 'Write', { file_path: '/b.ts' }));
    expect(ss(st).currentGroupId).not.toBe(group1);   // text between tools ends a group
    expect(segments(st).map((g) => g.type)).toEqual(['reasoning', 'text', 'tool-group', 'text', 'tool-group']);
    expect(kinds(st)).toEqual(['user', 'assistant-turn']);

    const turnId = ss(st).currentTurnId!;
    st = feed(st, done('end', 2000, { stopReason: 'max_tokens', model: 'claude-opus-4-7', anthropicRequestId: 'req_abc', usage: U({ inputTokens: 100, outputTokens: 4096, cacheReadTokens: 5, cacheCreationTokens: 2 }) }));
    expect(ss(st).assistantTurns.get(turnId)).toMatchObject({ stopReason: 'max_tokens', model: 'claude-opus-4-7', anthropicRequestId: 'req_abc', usage: { inputTokens: 100, outputTokens: 4096, cacheReadTokens: 5, cacheCreationTokens: 2 } });
    expect(ss(st)).toMatchObject({ isThinking: false, currentTurnId: null, currentGroupId: null });
    expect(tool(st, 't3').status).toBe('failed');   // the unanswered tool does not stay running forever
  });

  it('merges streamed deltas only when they share a part id, and reasoning clears a stuck reading', () => {
    const segs = (...a: ChatAction[]) => segments(from(...a)).map((g: any) => `${g.type}:${g.content}`);
    expect(segs(say('1', 'Hello ', 1, { partId: 'p1' }), say('2', 'world', 2, { partId: 'p1' }))).toEqual(['text:Hello world']);
    expect(segs(say('1', 'A', 1, { partId: 'p1' }), say('2', 'B', 2, { partId: 'p2' }))).toEqual(['text:A', 'text:B']);
    expect(segs(say('1', 'first block'), say('2', 'second block'))).toEqual(['text:first block', 'text:second block']);   // whole blocks carry no part id
    expect(segs(say('1', 'A', 1, { partId: 'p1' }), think('2', 'hm', 2, { partId: 'r1' }), say('3', 'B', 3, { partId: 'p2' }))).toEqual(['text:A', 'reasoning:hm', 'text:B']);
    expect(segs(think('1', 'one ', 1, { partId: 'r1' }), think('2', 'two', 2, { partId: 'r1' }))).toEqual(['reasoning:one two']);
    expect(segs(think('1', 'a', 1, { partId: 'r1' }), think('2', 'b', 2, { partId: 'r2' }), think('3', 'c'), think('4', 'd'))).toEqual(['reasoning:a', 'reasoning:b', 'reasoning:c', 'reasoning:d']);
    expect(ss(feed(from(act('ATTENTION_STATE_CHANGED', { state: 'stuck' })), think('1', 'x', 1, { partId: 'r1' }))).attentionState).toBe('ok');
  });

  it('a reply shows the time of its latest activity and never moves back', () => {
    const M = 60_000;
    let st = from(say('a1', 'Looking', M));
    const id = ss(st).currentTurnId!;
    const at = () => ss(st).assistantTurns.get(id)!.timestamp;
    st = feed(st, toolUse('t1', 'Bash', {}, { timestamp: 2 * M }));
    expect(at()).toBe(2 * M);
    const before = ss(st).assistantTurns;
    st = feed(st, result('t1', 'ok', false, { timestamp: 2 * M + 30_000 }));
    expect(ss(st).assistantTurns).toBe(before);   // same minute: no copy of every reply
    st = feed(st, toolUse('t2', 'Bash', {}, { timestamp: M }));
    expect(at()).toBe(2 * M);                     // a late or replayed event never rewinds it
    st = feed(st, result('t2', 'ok', false, { timestamp: 40 * M }));
    expect(at()).toBe(40 * M);
    st = feed(st, say('a3', 'Done', 41 * M), done('end', 42 * M));
    expect(at()).toBe(42 * M);
    st = feed(st, heard('u2', 'next', 43 * M), say('a4', 'Second', 50 * M));
    expect(ss(st).assistantTurns.get(id)!.timestamp).toBe(42 * M);   // a later reply does not touch a finished one
    vi.useFakeTimers();   // a reopened reply that starts with a tool shows that step's time, not the moment it was reopened
    try {
      vi.setSystemTime(Date.UTC(2026, 9, 21, 22, 8));
      const yesterday = Date.UTC(2026, 9, 21, 0, 14);
      const old = from(toolUse('t1', 'Read', {}, { timestamp: yesterday }));
      expect(ss(old).assistantTurns.get(ss(old).currentTurnId!)!.timestamp).toBe(yesterday);
    } finally { vi.useRealTimers(); }
  });

  it('a turn that ends with no content mints a footer-only turn only for an abnormal stop, once', () => {
    const silent = (o: Record<string, unknown> = {}) => done('u-1', 12345, { stopReason: 'empty_response', model: 'stealth/ox-alpha', usage: U({ inputTokens: 21, outputTokens: 5 }), ...o });
    let st = from(silent());
    expect(turns(st)).toMatchObject([{ segments: [], stopReason: 'empty_response', model: 'stealth/ox-alpha', timestamp: 12345 }]);
    expect(ss(st).timeline.some((e: any) => e.kind === 'assistant-turn' && e.turnId === turns(st)[0].id)).toBe(true);
    expect(ss(st)).toMatchObject({ currentTurnId: null, isThinking: false });
    expect(kinds(from(done('u-1', 1, { stopReason: 'end_turn' })))).toEqual([]);
    expect(kinds(from(silent(), silent(), silent()))).toEqual(['assistant-turn']);   // replayed turn-completes add no ghost turn
    const text = say('text-1', 'partial answer', 900), maxed = done('u-2', 1000, { stopReason: 'max_tokens' });
    st = from(text, maxed, text, maxed);
    expect(turns(st)).toHaveLength(1);
    expect(turns(st)[0].stopReason).toBe('max_tokens');
    expect(ss(from(done()))).toMatchObject({ isThinking: false, currentTurnId: null });   // no turn in flight: must not throw
  });
});

describe('the same events delivered twice (replay, re-dock, re-emit)', () => {
  it('drops repeated uuids but never judges by content, and absorbs re-emitted tool cards', () => {
    let st = from(heard('uuid-1', 'yes'), heard('uuid-1', 'yes'));
    expect(users(st)).toHaveLength(1);
    st = feed(st, heard('uuid-2', 'yes', 2));                  // same words, different line: a real second message
    expect(users(st)).toHaveLength(2);
    st = feed(st, say('a1', 'the answer', 3), say('a1', 'the answer', 3), say('d1', 'Hel', 4, { partId: 'text-0' }), say('d2', 'lo', 5, { partId: 'text-0' }));
    expect(texts(st)).toEqual(['the answer', 'Hello']);
    const Q = { questions: [{ question: 'Which?', header: 'Pick', options: [] }] };
    const q = toolUse('toolu_ask', 'AskUserQuestion', Q, { uuid: 'line-1' });
    let c = from(q, q, q);
    expect(slots(c, 'toolu_ask')).toBe(1);                      // cards dedup by tool id, not line uuid
    c = feed(c, done('turn-1'), q);
    expect(slots(c, 'toolu_ask')).toBe(1);
    expect(ss(c).toolGroups.size).toBe(1);                      // a stale group id must not mint a second group
    c = feed(c, toolUse('toolu_bash', 'Bash', { command: 'ls' }, { uuid: 'line-1' }));
    expect(slots(c, 'toolu_bash')).toBe(1);                     // a genuinely new tool on the same line still shows
    const p = ask('req-1', 'AskUserQuestion', Q);
    c = feed(from(q), p, p);
    expect([...ss(c).toolCalls.keys()].filter((k) => k.startsWith('perm-'))).toEqual([]);
  });

  it('keeps the seen-uuid set in place while streaming, and tolerates a snapshot without one', () => {
    let st = from(say('u0', 'w'));
    const seen = ss(st).seenUuids;
    st = feed(st, say('u1', 'w'));
    expect(ss(st).seenUuids).toBe(seen);   // per-word work must not copy the whole set
    const before = st;
    expect(feed(st, say('u1', 'w'))).toBe(before);
    st = feed(st, heard('um', 'hi'), done('tc', 5));
    expect(ss(st).seenUuids).toBe(seen);
    expect(seen.has('um') && seen.has('tc') && seen.has('u1')).toBe(true);
    const legacy = new Map(start()).set(S, { ...ss(start()), seenUuids: undefined as unknown as Set<string> });
    expect(ss(feed(legacy, act('TRANSCRIPT_SKILL_INVOKED', { uuid: 'sk1', skillId: 'x', displayName: 'x', timestamp: 1 }))).seenUuids.has('sk1')).toBe(true);
  });

  it('a tool card is copied only as far as it changed', () => {
    const snap = (st: ChatState) => JSON.stringify({ c: [...ss(st).toolCalls], g: [...ss(st).toolGroups], t: [...ss(st).assistantTurns], tl: ss(st).timeline });
    const one = from(toolUse('t1'));
    const frozen = snap(one);
    const two = feed(one, toolUse('t2'));
    expect(ss(two).assistantTurns).toBe(ss(one).assistantTurns);   // a second tool joining the open group leaves the turn alone
    expect(ss(two).timeline).toBe(ss(one).timeline);
    expect(ss(two).toolGroups).not.toBe(ss(one).toolGroups);
    expect(ss(two).toolGroups.get(ss(two).currentGroupId!)!.toolIds).toEqual(['t1', 't2']);
    expect(snap(one)).toBe(frozen);                                 // the earlier state was not written through
    const again = feed(two, toolUse('t1'));
    expect(ss(again).toolGroups).toBe(ss(two).toolGroups);
    expect(ss(again).assistantTurns).toBe(ss(two).assistantTurns);
    expect(ss(feed(two, result('never-seen'))).toolCalls).toBe(ss(two).toolCalls);   // an orphan result changes nothing
    const text = from(say('txt', 'hi'));
    const textSnap = snap(text);
    const withTool = feed(text, toolUse('t1'));
    expect(ss(withTool).currentTurnId).toBe(ss(text).currentTurnId);
    expect(ss(withTool).assistantTurns).not.toBe(ss(text).assistantTurns);
    expect(segments(withTool).map((g) => g.type)).toEqual(['text', 'tool-group']);
    expect(snap(text)).toBe(textSnap);
  });

  it('totals count a turn, an edit and a specialist edit exactly once, and skip a specialist turn-complete', () => {
    const patch = [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 2, lines: [' ctx', '-a', '+b', '+c'] }];
    const edit = result('t1', 'ok', false, { toolName: 'Edit', structuredPatch: patch });
    expect(ss(from(toolUse('t1', 'Edit', {}), edit, edit)).totals).toMatchObject({ linesAdded: 2, linesRemoved: 1 });
    expect(ss(from(edit, edit)).totals).toMatchObject({ linesAdded: 0, linesRemoved: 0 });   // orphan result: no tool-use ever seen
    const sub = (o: Record<string, unknown>) => child('task-1', o);
    const w = result('ct-1', 'ok', false, sub({ toolName: 'Write', structuredPatch: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 3, lines: ['+x', '+y', '+z'] }] }));
    expect(ss(from(toolUse('task-1', 'Task', {}), toolUse('ct-1', 'Write', {}, sub({})), w, w)).totals.linesAdded).toBe(3);
    expect(ss(from(toolUse('task-1', 'Task', {}), result('ct-orphan', 'ok', false, sub({ structuredPatch: patch })))).totals.linesAdded).toBe(0);

    const usage = U({ inputTokens: 1000, outputTokens: 90, cacheReadTokens: 800, cacheCreationTokens: 20 });
    let st = from(done('t-a', 1, { usage }), done('t-a', 1, { usage }), done('t-a', 1, { usage }));
    expect(ss(st).totals).toMatchObject({ inputTokens: 1000, outputTokens: 90, cacheReadTokens: 800 });
    st = feed(st, done('t-b', 2, { usage }));
    expect(ss(st).totals.inputTokens).toBe(2000);
    expect(ss(deserializeChatState(serializeChatState(st))).totals.inputTokens).toBe(2000);
    const legacy: any = serializeChatState(st);
    legacy.sessions[0][1].totals = undefined;
    expect(ss(deserializeChatState(legacy)).totals.inputTokens).toBe(0);
    expect(ss(from(done('c1', 1, sub({ usage: U({ inputTokens: 500, outputTokens: 50, costUsd: 0.9 }) })))).totals).toMatchObject({ inputTokens: 0, costUsd: 0, specialistCostUsd: 0 });
    st = from(done('c2', 1, { usage: U({ costUsd: 0.5 }) }));
    expect(ss(st).totals.costUsd).toBeCloseTo(0.5, 10);
    expect(ss(st).totals).toMatchObject({ specialistCostUsd: 0, specialistRuns: 0 });
    expect(ss(from(done('c3', 1, { usage: U({ free: true }) }))).totals).toMatchObject({ anyFree: true, anyUnpriced: false, anyPriced: false });
  });
});

describe('sending while the computer is busy', () => {
  it('confirms pending bubbles one by one and appends what nobody typed here', () => {
    let st = from(send('yes', 1000), send('yes', 1100));        // rapid-fire identical sends are two messages
    expect(users(st)).toHaveLength(2);
    st = feed(st, heard('u1', 'yes', 1050), heard('u2', 'yes', 1150), heard('u3', 'typed in the terminal', 1200));
    expect(users(st).slice(0, 2)).toMatchObject([{ pending: false }, { pending: false }]);
    expect(userTexts(st)).toEqual(['yes', 'yes', 'typed in the terminal']);
  });

  it('shows the same order on the sending device and a watching device', () => {
    const order = (st: ChatState) => ss(st).timeline.map((e: any) => (e.kind === 'user' ? `user:${e.message.content}` : e.kind));
    const settled = (st: ChatState) => users(st).every((e) => e.pending === false);
    const t1 = [heard('u1', 'what are you up to', 1), say('a1', 'Just started.', 2), done('t1', 3), heard('u2', 'aadsf', 4), say('a2', 'Unsure.', 5), done('t2', 6)];
    expect(order(from(send('what are you up to', 0), send('aadsf', 0.5), ...t1.slice(0, 3))).at(-1)).toBe('user:aadsf');   // a second message sent before the first reply lands after that reply
    expect(order(from(send('what are you up to', 0), send('aadsf', 0.5), ...t1))).toEqual(order(from(...t1)));
    const t2 = [heard('u1', 'first', 1), say('a1', 'Part one', 2), say('a1b', 'Part two', 3), done('t1', 4), heard('u2', 'second', 5)];   // typed on the computer mid-reply
    expect(order(from(send('first', 0), t2[0], t2[1], send('second', 2.5), ...t2.slice(2)))).toEqual(order(from(...t2)));
    expect(order(from(send('from phone', 0), heard('u1', 'from terminal', 1)))).toEqual(['user:from terminal', 'user:from phone']);   // terminal text is not placed below this device's unsent bubble
    expect(order(from(send('from phone', 0), heard('u1', 'from terminal', 1), heard('u2', 'from phone', 2)))).toEqual(order(from(heard('u1', 'from terminal', 1), heard('u2', 'from phone', 2))));
    const t3 = [heard('u1', 'first', 1), say('a1', 'Working', 2), heard('q1', 'second', 3), say('a2', 'Also', 4), done('t1', 5), heard('u3', 'third', 6), say('a3', 'Third', 7), done('t3', 8)];
    const sender = from(send('first', 0), t3[0], t3[1], send('second', 2.5), ...t3.slice(2, 5), send('third', 5.5), ...t3.slice(5));
    expect(order(sender)).toEqual(order(from(...t3)));
    expect(settled(sender)).toBe(true);
    const t4 = [heard('u1', 'hello', 1), say('a1', 'hi', 2), done('t1', 3), heard('c1', '/reload-plugins', 4, { slashCommand: true })];   // a slash command leaves no watcher thinking
    const cmd = from(send('hello', 0), ...t4.slice(0, 3), send('/reload-plugins', 3.5), t4[3]);
    expect(order(cmd)).toEqual(order(from(...t4)));
    expect(settled(cmd) && !ss(from(...t4)).isThinking).toBe(true);
    // pictures, and spacing Claude Code rewrote, still confirm; different words never do
    const pic = send('/home/d/shot.png what is this', 0, { attachments: ['/home/d/shot.png'] });
    const t5 = [heard('u1', '[Image #1] what is this', 1), say('a1', 'A cat', 2), done('t1', 3), heard('u2', 'thanks', 4)];
    const withPic = from(pic, ...t5.slice(0, 3), send('thanks', 3.5), t5[3]);
    expect(kinds(withPic)).toEqual(kinds(from(...t5)));
    expect(settled(withPic)).toBe(true);
    const spaced = from(send('see this: Purpose\tPath\tOriginal outcome and rules.md', 0), heard('u1', 'see this: PurposePath Original outcome  and rules.md', 1));
    expect([users(spaced).length, settled(spaced)]).toEqual([1, true]);
    const different = from(send('run the tests', 0), heard('u1', 'run the test s now', 1));
    expect([users(different).length, settled(different)]).toEqual([2, false]);
    const onlyPics = from(send('/home/d/a.png /home/d/b.png', 0, { attachments: ['/home/d/a.png', '/home/d/b.png'] }), heard('u1', '[Image #1] [Image #2]', 1));
    expect([users(onlyPics).length, settled(onlyPics)]).toEqual([1, true]);
  });

  it('shows no bubble for the /compact and /clear echoes, but still starts the turn and confirms a typed one', () => {
    const st = from(heard('u-compact', '/compact', 1000));
    expect(users(st)).toHaveLength(0);
    expect(ss(st).isThinking).toBe(true);
    expect(ss(st).seenUuids.has('u-compact')).toBe(true);
    expect(users(from(heard('c2', '/compact focus on the auth work'), heard('c3', '/clear', 2, { slashCommand: true })))).toHaveLength(0);
    expect(users(from(heard('r', 'why did /compact take so long?')))).toHaveLength(1);
    expect(users(from(send('/compact', 1000), heard('u-esc', '/compact', 1001)))).toMatchObject([{ pending: false }]);   // the optimistic bubble must not stay pending
  });

  it('keeps a host-injected message marked so it is not drawn as the user\'s own', () => {
    const meta = { childId: 'c1', title: 'Vega', agentType: 'researcher', status: 'completed', steps: 3 };
    const st = from(heard('u-inj', '[Background specialist finished] Vega completed the task.', 1000, { injected: 'specialist-report', injectedMeta: meta }), heard('u-real', 'thanks', 2000));
    expect(users(st)[0]).toMatchObject({ injected: 'specialist-report', injectedMeta: meta });
    expect(users(st)[1].injected).toBeUndefined();
  });

  it('a message the computer may not have received can be noted, changed, cleared, or discarded', () => {
    const bubble = (st: ChatState) => users(st).find((e) => e.sendId === 'id1');
    const note = (st: ChatState, n: string | null, id = 'id1') => feed(st, act('SEND_NOTE', { sendId: id, note: n }));
    let st = note(from(send('hello', 1, { sendId: 'id1' }), send('other', 2, { sendId: 'id2' })), 'unsure');
    expect(bubble(st).sendNote).toBe('unsure');
    expect(users(st)[1].sendNote).toBeUndefined();             // only that bubble
    expect(note(st, 'unsure')).toBe(st);
    expect(note(st, 'not-sent', 'nobody')).toBe(st);
    expect(bubble(note(st, 'not-sent')).sendNote).toBe('not-sent');
    expect(bubble(note(note(st, 'not-sent'), null)).sendNote).toBeUndefined();
    const confirmed = feed(st, heard('e1', 'hello', 3));
    expect(note(confirmed, 'not-sent')).toBe(confirmed);        // too late: the computer has it
    const gone = feed(st, act('SEND_DISCARD', { sendId: 'id1' }));
    expect(userTexts(gone)).toEqual(['other']);
    sameState(gone, act('SEND_DISCARD', { sendId: 'id1' }));
    const idle = from(send('hello', 1, { sendId: 'id1' }));    // the spinner this send started stops only when nothing else is running
    expect(ss(note(idle, 'unsure')).isThinking).toBe(true);
    expect(ss(note(idle, 'not-sent')).isThinking).toBe(false);
    expect(ss(feed(idle, act('SEND_DISCARD', { sendId: 'id1' }))).isThinking).toBe(false);
    const busy = from(heard('u0', 'first'), say('a0', 'working', 2, { turnId: 't1' }), send('more', 3, { sendId: 'id9' }));
    expect(ss(note(busy, 'not-sent', 'id9')).isThinking).toBe(true);
  });
});

describe('queued messages', () => {
  it('wait outside the timeline and join its end when the transcript drains them', () => {
    let st = from(heard('u0', 'go'), say('a0', 'streaming'));
    const live = { currentTurnId: ss(st).currentTurnId, currentGroupId: ss(st).currentGroupId, timeline: ss(st).timeline };
    st = queued(queued(st, 'q-1', 'hi', 1), 'q-2', 'hi', 2);
    expect(ss(st)).toMatchObject(live);                           // a queue snapshot touches neither the timeline nor the live turn
    expect(ss(st).queuedMessages).toHaveLength(2);
    st = feed(st, heard('u-1', 'hi', 3));
    expect(users(st).at(-1)).toMatchObject({ pending: false });
    expect(ss(st).queuedMessages).toEqual([{ queueId: 'q-2', content: 'hi', timestamp: 2 }]);   // the OLDEST same-text entry goes
    st = feed(queued(from(send('same text', 1)), 'q-1', 'same text', 2), heard('u-1', 'same text', 3));
    expect(users(st)).toMatchObject([{ pending: false }]);
    expect(ss(st).queuedMessages).toEqual([]);
  });

  it('removal touches only the matching entry, and is a no-op for strangers and for a drain that won the race', () => {
    const st = queued(queued(from(send('keep (sent)', 1)), 'q-1', 'cancel me', 2), 'q-2', 'keep (queued)', 3);
    expect(ss(st).timeline).toHaveLength(1);
    const removed = feed(st, act('QUEUED_MESSAGE_REMOVED', { queueId: 'q-1' }));
    expect(ss(removed).queuedMessages).toEqual([{ queueId: 'q-2', content: 'keep (queued)', timestamp: 3 }]);
    expect(ss(removed).timeline).toHaveLength(1);
    sameState(st, act('QUEUED_MESSAGE_REMOVED', { queueId: 'ghost-id' }));
    expect(chatReducer(st, { type: 'QUEUED_MESSAGE_REMOVED', sessionId: 'ghost-session', queueId: 'q-1' })).toBe(st);
    const none: ChatState = new Map();
    expect(chatReducer(none, { type: 'QUEUE_SYNCED', sessionId: 'ghost', queue: [] } as ChatAction)).toBe(none);
    const raced = feed(queued(start(), 'q-1', 'racer', 1), heard('u-1', 'racer', 2));
    expect(ss(raced).queuedMessages).toEqual([]);
    sameState(raced, act('QUEUED_MESSAGE_REMOVED', { queueId: 'q-1' }));
  });

  it('keep the host\'s state per row, and bind an instant bubble to the transcript line the host names', () => {
    const paused = [{ queueId: 'old-one', content: 'hi', timestamp: 1, sendEpoch: 'epoch', status: 'waiting', paused: true }, { queueId: 'old-two', content: 'hi', timestamp: 2, sendEpoch: 'epoch', status: 'waiting', paused: true }];
    let st = feed(start(), act('QUEUE_SYNCED', { queue: paused }));
    const rows = ss(st).queuedMessages;
    st = feed(st, heard('fresh-uuid', 'hi', 3));              // a fresh identical message does not eat the paused rows
    expect(ss(st).queuedMessages).toBe(rows);
    expect(users(st)).toHaveLength(1);
    const row = { queueId: 'item', content: 'original display', timestamp: 1, sendEpoch: 'epoch', sendId: 'send', attachments: ['/tmp/image'], status: 'waiting', paused: true, editing: true };
    st = feed(start(), act('QUEUE_SYNCED', { queue: [row] }));
    expect(ss(st).queuedMessages[0]).toEqual(row);
    const changed = { ...row, paused: false, editing: false, status: 'delivering' };
    st = feed(st, act('QUEUE_SYNCED', { queue: [changed] }));
    expect(ss(st).queuedMessages[0]).toEqual(changed);
    expect(ss(st).timeline).toHaveLength(0);
    // an instant bubble is confirmed by the transcript line the host says it became, whatever words were recorded
    const instant = send('/tmp/a.png what is this', 1, { attachments: ['/tmp/a.png'], sendId: 'send-1', sendTransport: 'queue' });
    st = feed(from(instant), send('/tmp/a.png what is this', 2, { attachments: ['/tmp/a.png'], sendId: 'send-1' }));
    expect(users(st)).toHaveLength(1);
    st = feed(st, act('QUEUE_SYNCED', { queue: [], bound: [{ sendId: 'send-1', uuid: 'row-1' }] }), heard('row-1', 'something else entirely', 3));
    expect(users(st)).toMatchObject([{ pending: false, uuid: 'row-1', message: { content: '/tmp/a.png what is this', attachments: ['/tmp/a.png'] } }]);
    st = feed(from(send('see @notes.md', 1, { sendId: 'send-1', sendTransport: 'queue' }), heard('row-1', 'see "/abs/notes.md"', 2)));   // the line arrived first as its own entry
    expect(users(st)).toHaveLength(2);
    st = feed(st, act('QUEUE_SYNCED', { queue: [], bound: [{ sendId: 'send-1', uuid: 'row-1' }] }));
    expect(users(st)).toMatchObject([{ uuid: 'row-1', pending: false }]);
    st = from(send('hi', 1, { sendId: 'send-1', sendTransport: 'queue' }));   // the host listing the send hands the bubble to the queue strip and lowers the spinner
    expect(ss(st).isThinking).toBe(true);
    st = feed(st, act('QUEUE_SYNCED', { queue: [{ queueId: 'q', content: 'hi', timestamp: 1, sendEpoch: 'e', sendId: 'send-1', status: 'waiting' }] }));
    expect(users(st)).toHaveLength(0);
    expect(ss(st)).toMatchObject({ isThinking: false });
    expect(ss(st).queuedMessages).toHaveLength(1);
    expect(users(from(heard('row', 'what is this', 1, { attachedFiles: ['/q/shot.png'] })))[0].message).toMatchObject({ content: '/q/shot.png what is this', attachments: ['/q/shot.png'] });
  });
});

describe('permission asks find the card they are about', () => {
  const Q1 = { questions: [{ question: 'Which framework?', header: 'Framework', options: [{ label: 'React' }] }] };
  const Q2 = { questions: [{ question: 'Which database?', header: 'Database', options: [{ label: 'Postgres' }] }] };
  const q = (st: ChatState, id: string) => (tool(st, id).input as any).questions[0].question;
  const awaiting = (st: ChatState) => [...ss(st).toolCalls.values()].filter((t) => t.status === 'awaiting-approval');

  it('binds to the running tool whose input matches, falls back to name, and never binds a different tool', () => {
    let st = from(toolUse('a', 'Bash', { command: 'ls' }), toolUse('b', 'Bash', { command: 'rm -rf build' }), ask('r1', 'Bash', { command: 'rm -rf build' }, { denyListed: true, permissionMode: 'full-auto' }));
    expect(tool(st, 'b')).toMatchObject({ status: 'awaiting-approval', requestId: 'r1', denyListed: true, permissionMode: 'full-auto' });
    expect(tool(st, 'a').status).toBe('running');
    st = from(toolUse('a', 'Write', { file_path: '/x', content: 'one' }), toolUse('b', 'Write', { content: 'two', file_path: '/y' }), ask('r2', 'Write', { file_path: '/y', content: 'two' }));   // key order does not matter
    expect(awaiting(st).map((t) => t.toolUseId)).toEqual(['b']);
    st = from(toolUse('a', 'Bash', { command: 'ls' }), toolUse('b', 'Bash', { command: 'pwd' }), ask('r3', 'Bash', { command: 'echo mismatched' }));
    expect(awaiting(st).map((t) => t.toolUseId)).toEqual(['a']);   // an input that matches nothing degrades to the first same-name tool
    st = from(toolUse('toolu_bash'), ask('r-read', 'Read', { file_path: '/etc/hosts' }));
    expect(tool(st, 'toolu_bash')).toMatchObject({ toolName: 'Bash', status: 'running' });
    expect(tool(st, 'toolu_bash').requestId).toBeUndefined();
    expect(tool(st, 'perm-r-read')).toMatchObject({ toolName: 'Read', status: 'awaiting-approval' });
    st = from(ask('r4', 'Bash', { command: 'sudo ls' }, { denyListed: true, permissionMode: 'full-auto' }));   // the hook beat the transcript: a synthetic card that carries the ask's flags
    expect(tool(st, 'perm-r4')).toMatchObject({ status: 'awaiting-approval', denyListed: true, permissionMode: 'full-auto' });
  });

  it('is safe to repeat: the heartbeat never makes a second card, but heals a wiped or lost one', () => {
    const r = ask('req-hb', 'Bash', { command: 'ls' });
    let st = from(toolUse('tool-a'), r);
    sameState(st, r);                                          // identical state object: no re-render every few seconds
    st = feed(st, toolUse('tool-b', 'Bash', { command: 'pwd' }), r);
    expect(awaiting(st).map((t) => t.toolUseId)).toEqual(['tool-a']);
    st = feed(withCards(st, (c) => c.set('tool-a', { ...c.get('tool-a'), status: 'running', requestId: undefined })), r);   // a later event overwrote the ask
    expect(tool(st, 'tool-a')).toMatchObject({ status: 'awaiting-approval', requestId: 'req-hb' });
    expect([...ss(st).toolCalls.values()].filter((t) => t.requestId === 'req-hb')).toHaveLength(1);
    st = feed(new Map(st).set(S, { ...ss(st), toolCalls: new Map(), activeTurnToolIds: new Set<string>() }), r);   // the card is gone entirely
    expect(tool(st, 'perm-req-hb').status).toBe('awaiting-approval');
    expect(ss(st).activeTurnToolIds.has('perm-req-hb')).toBe(true);   // awaiting cards render from this set: outside it, nowhere
  });

  it('shows the input the ask is about, and keeps answered placeholders from being taken over', () => {
    let st = from(toolUse('toolu_ask_1', 'AskUserQuestion', Q1), ask('req-1', 'AskUserQuestion', Q1), answered('req-1'), ask('req-2', 'AskUserQuestion', Q2));
    expect(awaiting(st).find((t) => t.requestId === 'req-2')!.input).toEqual(Q2);
    st = from(ask('req-1', 'AskUserQuestion', Q1), answered('req-1'), toolUse('toolu_ask_1', 'AskUserQuestion', Q1), result('toolu_ask_1', 'answered'));
    expect([...ss(st).toolCalls].filter(([id, t]) => id.startsWith('perm-') && t.status === 'running')).toEqual([]);   // no stranded placeholder
    st = from(ask('req-1', 'AskUserQuestion', Q1), answered('req-1'), toolUse('toolu_ask_2', 'AskUserQuestion', Q2));
    expect([q(st, 'toolu_ask_2'), q(st, 'perm-req-1')]).toEqual(['Which database?', 'Which framework?']);
    expect((tool(from(toolUse('toolu_bash'), ask('req-1', 'AskUserQuestion', Q1)), 'toolu_bash').input as any).command).toBe('ls');   // another tool's input is not swapped
    expect(q(from(toolUse('toolu_ask_1', 'AskUserQuestion', Q1), ask('req-2', 'AskUserQuestion', {})), 'toolu_ask_1')).toBe('Which framework?');   // an omitted tool_input never blanks a card
    st = from(toolUse('toolu_ask_1', 'AskUserQuestion', Q1), toolUse('toolu_ask_2', 'AskUserQuestion', Q2), ask('req-2', 'AskUserQuestion', Q2));
    expect(awaiting(st)[0].toolUseId).toBe('toolu_ask_2');             // exact input beats an older same-name card
  });

  it('a preparing card that already holds an ask keeps it when the real tool-use lands', () => {
    const input = { agent: 'explorer', prompt: 'find config', work_dir: '/p', description: 'd' };
    let st = from(act('NATIVE_TOOL_PREPARING', { toolCallId: 'call-1', toolName: 'Task', chars: 120 }), ask('req-prep', 'Task', input, { denyListed: false, external: false, permissionMode: 'ask' }));
    expect(tool(st, 'call-1').status).toBe('awaiting-approval');
    st = feed(st, toolUse('call-1', 'Task', input, { uuid: 'uuid-call-1', timestamp: 1000 }));
    expect(tool(st, 'call-1')).toMatchObject({ status: 'awaiting-approval', requestId: 'req-prep', permissionMode: 'ask', input });
    expect(tool(st, 'call-1').preparing).toBeFalsy();
    expect([...ss(st).toolCalls.keys()].filter((k) => k === 'call-1' || k.startsWith('perm-'))).toEqual(['call-1']);
    st = from(act('NATIVE_TOOL_PREPARING', { toolCallId: 'call-2', toolName: 'Bash', chars: 10 }), toolUse('call-2', 'Bash', { command: 'ls' }));
    expect(tool(st, 'call-2')).toMatchObject({ status: 'running' });
    expect(tool(st, 'call-2').requestId).toBeUndefined();
  });

  it('maps the hook payloads to ask actions, keeping the deny-list flag only when the host sent it', () => {
    const evt = (type: string, payload: Record<string, unknown>) => hookEventToAction({ type, sessionId: S, payload, timestamp: 1 } as HookEvent) as any;
    expect(evt('PermissionRequest', { _requestId: 'native-abc', tool_name: 'Bash', tool_input: { command: 'git push --force' }, denyListed: true })).toMatchObject({ type: 'PERMISSION_REQUEST', denyListed: true });
    const cc = evt('PermissionRequest', { _requestId: 'cc-xyz', tool_name: 'Bash', tool_input: { command: 'ls' }, permission_suggestions: ['Bash(ls:*)'] });
    expect(cc.denyListed).toBeUndefined();
    expect(cc.permissionSuggestions).toEqual(['Bash(ls:*)']);
    expect(evt('PermissionExpired', { _requestId: 'r1', _reason: 'hook-closed' })).toMatchObject({ type: 'PERMISSION_EXPIRED', reason: 'hook-closed' });
    for (const r of ['something-new', undefined]) expect(evt('PermissionExpired', { _requestId: 'r1', _reason: r })).not.toHaveProperty('reason');
    expect(evt('PermissionResolved', { _requestId: 'r1' })).toEqual({ type: 'PERMISSION_RESOLVED_ELSEWHERE', sessionId: S, requestId: 'r1' });
    expect(evt('PermissionResolved', {})).toBeNull();
  });
});

describe('an ask is answered, expires, or is settled somewhere else', () => {
  const withAsk = (id = 'r1', toolName = 'Bash') => from(heard('m1', 'go'), toolUse('t1', toolName), ask(id, toolName, { command: 'ls' }));
  const perm = tool;
  const turnAsk = () => from(ask('r1', 'Bash', {}));
  const resolved = (id: string, o: Record<string, unknown> = {}) => act('PERMISSION_RESOLVED_ELSEWHERE', { requestId: id, ...o });
  const resolveCard = (st: ChatState, id: string) => feed(st, act('PERMISSION_CARD_RESOLVED', { toolUseId: id }));
  const EXPIRED = tool(feed(withAsk(), expired('r1')), 't1').error;   // the settled-failure text, whatever it says

  it('a real tool returns to running on an answer; a budget gate closes complete and stays closed through the turn end', () => {
    expect(tool(feed(withAsk(), answered('r1')), 't1').status).toBe('running');
    const gate = (id: string, steps: number) => ask(id, 'max_steps', { steps });
    let st = from(gate('req-1', 50), answered('req-1'));
    expect(perm(st, 'perm-req-1')).toMatchObject({ status: 'complete' });
    expect(perm(st, 'perm-req-1').requestId).toBeUndefined();
    st = feed(st, gate('req-2', 100));                          // a second trip in the same turn gets a FRESH card
    expect(perm(st, 'perm-req-1').status).toBe('complete');
    expect(perm(st, 'perm-req-2')).toMatchObject({ status: 'awaiting-approval', requestId: 'req-2', input: { steps: 100 } });
    st = feed(from(gate('req-1', 50), answered('req-1')), act('TRANSCRIPT_TURN_COMPLETE', {}));
    expect(perm(st, 'perm-req-1')).toMatchObject({ status: 'complete' });
    expect(perm(st, 'perm-req-1').error).toBeUndefined();       // an answered gate is not failed by the normal finish
  });

  it('expiry keeps or settles the card by reason', async () => {
    const { hasPendingInteraction, canRetrySubmit } = await import('../src/renderer/state/pty-input-gate');
    const kept = feed(turnAsk(), expired('r1', 'hook-closed'));   // the hook went away while Claude Code's own menu may still be up
    expect(perm(kept, 'perm-r1')).toMatchObject({ status: 'awaiting-approval', expired: true });
    expect(perm(kept, 'perm-r1').requestId).toBeUndefined();
    expect(perm(kept, 'perm-r1').error).toBeUndefined();
    expect(hasPendingInteraction(ss(kept))).toBe(true);           // nothing may be typed into the live menu
    expect(canRetrySubmit(ss(kept))).toBe(false);
    for (const reason of [undefined, 'delivery-failed', 'unroutable']) {
      const t = perm(feed(turnAsk(), expired('r1', reason)), 'perm-r1');
      expect(t.status).toBe('failed');
      expect(t.expired).toBeUndefined();
      expect(t.error).toBe(EXPIRED);
    }
    const timedOut = perm(feed(turnAsk(), expired('r1', 'app-timeout')), 'perm-r1');
    expect(timedOut.status).toBe('failed');
    expect(timedOut.error).toBeTruthy();
    expect(timedOut.error).not.toBe(EXPIRED);                     // timing out reads differently from a closed request
  });

  it('a kept card survives the real tool-use, a re-emit and a snapshot, and settles only quietly or by the tool itself', async () => {
    const { hasPendingInteraction } = await import('../src/renderer/state/pty-input-gate');
    const keep = () => feed(turnAsk(), expired('r1', 'hook-closed'));
    const settled = resolveCard(keep(), 'perm-r1');
    expect(perm(settled, 'perm-r1')).toMatchObject({ status: 'complete' });
    expect(perm(settled, 'perm-r1').expired).toBeUndefined();
    expect(perm(resolveCard(turnAsk(), 'perm-r1'), 'perm-r1').status).toBe('awaiting-approval');   // a live ask is left alone
    const real = toolUse('toolu_1');
    let st = feed(keep(), real, real);                            // the real tool-use replaces the placeholder, twice
    expect([...ss(st).toolCalls.keys()].filter((k) => k.startsWith('perm-'))).toEqual([]);
    expect(perm(st, 'toolu_1')).toMatchObject({ status: 'awaiting-approval', expired: true });
    expect(hasPendingInteraction(ss(st))).toBe(true);
    expect(perm(resolveCard(st, 'toolu_1'), 'toolu_1').status).toBe('complete');
    const ok = feed(st, result('toolu_1'));
    expect(perm(ok, 'toolu_1')).toMatchObject({ status: 'complete' });
    expect(perm(ok, 'toolu_1').expired).toBeUndefined();
    expect(perm(feed(st, result('toolu_1', 'no', true)), 'toolu_1').expired).toBeUndefined();
    expect(deserializeChatState(serializeChatState(keep())).get(S)!.toolCalls.get('perm-r1')).toMatchObject({ status: 'awaiting-approval', expired: true });
    st = feed(keep(), act('SESSION_PROCESS_EXITED', { exitCode: 1 }));   // the turn then fails it: a late settle cannot erase the failure
    const failure = perm(st, 'perm-r1');
    expect(failure.status).toBe('failed');
    expect(perm(resolveCard(st, 'perm-r1'), 'perm-r1')).toMatchObject({ status: 'failed', error: failure.error });
    const stale = withCards(keep(), (c) => c.set('perm-r1', { ...c.get('perm-r1'), status: 'failed', error: 'real failure', expired: true }));   // the flag alone is not enough
    expect(perm(resolveCard(stale, 'perm-r1'), 'perm-r1')).toMatchObject({ status: 'failed', error: 'real failure' });
  });

  it('answered elsewhere clears the ask with a neutral note; later events resolve it the same either way', () => {
    const before = withAsk();
    expect(tool(before, 't1').status).toBe('awaiting-approval');
    const after = feed(before, resolved('r1'));
    expect(tool(after, 't1')).toMatchObject({ status: 'running', answeredElsewhere: true });
    expect(tool(after, 't1').requestId).toBeUndefined();
    expect(tool(after, 't1').error).toBeUndefined();
    sameState(feed(before, answered('r1')), resolved('r1'));      // the answering device already moved it on
    expect(tool(feed(withAsk('r1', 'max_steps'), resolved('r1')), 't1').status).toBe('complete');   // a gate closes as an answer would
    for (const order of [[resolved('r1'), expired('r1')], [expired('r1'), resolved('r1')]]) {   // broker order either way ends failed-as-expired with no note
      const t = tool(feed(withAsk(), ...order), 't1');
      expect(t).toMatchObject({ status: 'failed', error: EXPIRED });
      expect(t.answeredElsewhere).toBeUndefined();
    }
    expect(tool(feed(withAsk(), resolved('r1'), answered('r1')), 't1')).toMatchObject({ status: 'running', answeredElsewhere: true });   // a watcher keeps its note
    const silent = feed(withAsk(), resolved('r1', { silent: true }));   // a desktop window clears without a note
    expect(tool(silent, 't1')).toMatchObject({ status: 'running' });
    expect(tool(silent, 't1').answeredElsewhere).toBeUndefined();
    expect(tool(feed(silent, expired('r1')), 't1')).toMatchObject({ status: 'failed', error: EXPIRED });
    const again = feed(withAsk(), resolved('r1'), ask('r2', 'Bash', { command: 'ls' }));   // a new ask binding the same card drops the old note
    expect(tool(again, 't1')).toMatchObject({ status: 'awaiting-approval', requestId: 'r2' });
    expect(tool(again, 't1').answeredElsewhere).toBeUndefined();
    const early = from(heard('m1', 'go'), ask('early', 'Bash', { command: 'ls' }), resolved('early'), toolUse('real', 'Bash', { command: 'ls' }));
    expect(tool(early, 'real')).toMatchObject({ answeredElsewhere: true, resolvedRequestId: 'early' });   // the note survives the real tool-use reclaiming a synthetic card
    expect(tool(feed(early, expired('early')), 'real')).toMatchObject({ status: 'failed', error: EXPIRED });
    sameState(withCards(withAsk(), (c) => c.set('t1', { ...c.get('t1'), status: 'running' })), resolved('r1'));   // a running card with a stale request id is left alone
  });

  it('replay-complete keeps listed asks awaiting and resolves the rest, also nested inside a specialist card', () => {
    const st = feed(withAsk(), toolUse('t2', 'Read', { p: 1 }), ask('r2', 'Read', { p: 1 }));
    const after = feed(st, act('PERMISSION_REPLAY_COMPLETE', { pendingRequestIds: ['r2'] }));
    expect(tool(after, 't1')).toMatchObject({ status: 'running', answeredElsewhere: true });
    expect(tool(after, 't2')).toMatchObject({ status: 'awaiting-approval', requestId: 'r2' });
    sameState(start(), act('PERMISSION_REPLAY_COMPLETE', { pendingRequestIds: [] }));
    const nested = (reqs: string[]) => withCards(feed(withAsk('r1', 'Task'), answered('r1')), (c) => c.set('t1', { ...c.get('t1'), subagentSegments: reqs.map((r) => ({ type: 'tool', id: r, toolUseId: r, toolName: 'Bash', input: {}, status: 'awaiting-approval', requestId: r })) }));
    const segs = (s: ChatState) => tool(s, 't1').subagentSegments as any[];
    const cancelled = feed(nested(['nested']), resolved('nested'));
    expect(segs(cancelled)[0].status).toBe('running');
    expect(segs(feed(cancelled, expired('nested')))[0]).toMatchObject({ status: 'failed', error: EXPIRED });
    const replayed = segs(feed(nested(['gone', 'open']), act('PERMISSION_REPLAY_COMPLETE', { pendingRequestIds: ['open'] })));
    expect(replayed[0]).toMatchObject({ status: 'running' });
    expect(replayed[0].requestId).toBeUndefined();
    expect(replayed[1]).toMatchObject({ status: 'awaiting-approval', requestId: 'open' });
  });

  it('an admin password ask flips the Bash card to waiting and back, on the card or inside a specialist card', () => {
    const pw = (o: Record<string, unknown> = {}) => act('PASSWORD_REQUEST', { requestId: 'req-1', toolUseId: 'bash-1', command: 'apt update', ...o });
    const resolve = (id = 'req-1') => act('PASSWORD_RESOLVED', { requestId: id });
    let st = from(toolUse('bash-1', 'Bash', { command: 'apt update' }), pw());
    expect(tool(st, 'bash-1')).toMatchObject({ status: 'awaiting-approval', passwordAsk: { requestId: 'req-1', command: 'apt update' } });
    const open = st;
    sameState(open, pw());                                       // heartbeat: identical state
    st = feed(st, pw({ requestId: 'req-2', triesLeft: 2, via: 'install.sh' }));
    expect(tool(st, 'bash-1').passwordAsk).toEqual({ requestId: 'req-2', command: 'apt update', via: 'install.sh', triesLeft: 2 });
    sameState(st, resolve('not-this-one'));
    st = feed(st, resolve('req-2'));
    expect(tool(st, 'bash-1')).toMatchObject({ status: 'running' });
    expect(tool(st, 'bash-1').passwordAsk).toBeUndefined();
    st = feed(open, result('bash-1'), resolve());                // the command finishing while the ask is open settles the card; a late resolve does not revive it
    expect(tool(st, 'bash-1')).toMatchObject({ status: 'complete' });
    expect(tool(st, 'bash-1').passwordAsk).toBeUndefined();
    sameState(start(), pw());                                    // never fabricates a card
    const spec = { childId: 'child-1', agentType: 'worker', title: 'Wren', parentToolCallId: 'task-1' };
    st = from(toolUse('task-1', 'Task', {}), toolUse('child-bash', 'Bash', { command: 'apt update' }, child('task-1')), pw({ toolUseId: 'child-bash', specialist: spec }));
    const seg = () => (tool(st, 'task-1').subagentSegments as any[]).find((g) => g.toolUseId === 'child-bash');
    expect(tool(st, 'task-1').passwordAsk).toBeUndefined();
    expect(tool(st, 'task-1').status).toBe('running');
    expect(seg()).toMatchObject({ status: 'awaiting-approval', passwordAsk: { requestId: 'req-1', command: 'apt update' } });
    sameState(st, pw({ toolUseId: 'child-bash', specialist: spec }));
    st = feed(st, resolve());
    expect(seg()).toMatchObject({ status: 'running' });
    expect(seg().passwordAsk).toBeUndefined();
    st = from(toolUse('child-bash', 'Bash', { command: 'apt update' }), pw({ toolUseId: 'child-bash', specialist: { ...spec, parentToolCallId: 'task-not-loaded' } }));   // no Task card loaded yet
    expect(tool(st, 'child-bash')).toMatchObject({ status: 'awaiting-approval', specialist: { title: 'Wren' } });
    const evt = (type: string, payload: Record<string, unknown>) => hookEventToAction({ type, sessionId: S, payload, timestamp: 1 } as HookEvent) as any;
    expect(evt('PasswordRequest', { _requestId: 'req-1', toolUseId: 'bash-1', command: 'apt update', via: 'install.sh', triesLeft: 2 })).toEqual({ type: 'PASSWORD_REQUEST', sessionId: S, requestId: 'req-1', toolUseId: 'bash-1', command: 'apt update', via: 'install.sh', triesLeft: 2, specialist: undefined });
    for (const p of [{ toolUseId: 'b', command: 'x' }, { _requestId: 'r', command: 'x' }, { _requestId: 'r', toolUseId: 'b' }]) expect(evt('PasswordRequest', p)).toBeNull();
    expect(evt('PasswordRequest', { _requestId: 'r', toolUseId: 'b', command: 'x', specialist: { not: 'a childId' } }).specialist).toBeUndefined();
    expect(evt('PasswordResolved', { _requestId: 'req-1' })).toEqual({ type: 'PASSWORD_RESOLVED', sessionId: S, requestId: 'req-1' });
    expect(evt('PasswordResolved', {})).toBeNull();
  });
});

describe('a specialist delegated through a Task card', () => {
  const TASK = 'task-1';
  const run = (o: Partial<SpecialistRunView> = {}): SpecialistRunView => ({ childId: 'child-1', parentToolCallId: TASK, agentType: 'explorer', title: 'Nadia', background: false, status: 'running', startedAt: 1000, steps: 1, ...o });
  const changed = (st: ChatState, r: SpecialistRunView) => feed(st, act('SPECIALIST_RUN_CHANGED', { run: r }));
  const note = (text: string, at: number) => ({ text, from: 'user' as const, at });
  const card = (st: ChatState, id = TASK) => tool(st, id);
  const segsOf = (st: ChatState, id = TASK) => (card(st, id).subagentSegments ?? []) as any[];
  const trail = (st: ChatState) => segsOf(st).map((g) => (g.type === 'note' ? `note:${g.content}` : g.type === 'tool' ? `tool:${g.toolUseId}` : g.type));
  const kid = (toolUseId: string, timestamp: number) => toolUse(toolUseId, 'Read', { file_path: `${toolUseId}.ts` }, child(TASK, { timestamp }));
  const launch = () => from(toolUse(TASK, 'Task', { description: 'hire a specialist' }));

  it('threads the child\'s text, tools and results onto the Task card without touching the main timeline', () => {
    let st = feed(launch(), toolUse('c1', 'Read', { file_path: '/a' }, child(TASK)));
    expect(segsOf(st)).toMatchObject([{ type: 'tool', toolUseId: 'c1', toolName: 'Read', status: 'running' }]);
    expect(ss(st).toolCalls.has('c1') || ss(st).activeTurnToolIds.has('c1')).toBe(false);
    const groups = ss(st).toolGroups.size;
    st = feed(st, toolUse('c1', 'Read', { file_path: '/updated' }, child(TASK)), result('c1', 'file contents', false, child(TASK)));   // re-emit updates in place
    expect(segsOf(st)).toMatchObject([{ status: 'complete', response: 'file contents' }]);
    st = feed(st, toolUse('c2', 'Edit', {}, child(TASK)), result('c2', 'ENOENT', true, child(TASK)));
    expect(segsOf(st)[1]).toMatchObject({ status: 'failed', error: 'ENOENT' });
    expect(segsOf(st)[1].response).toBeUndefined();
    const patch = [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: [' x', '-y', '+z'] }];
    st = feed(st, toolUse('c3', 'Edit', {}, child(TASK)), result('c3', 'edited', false, child(TASK, { structuredPatch: patch })));
    expect(segsOf(st)[2].structuredPatch).toEqual(patch);
    expect(ss(st).toolGroups.size).toBe(groups);
    st = feed(launch(), say('t1', 'First', 1000, child(TASK)), toolUse('mid', 'Read', {}, child(TASK, { timestamp: 1000 })), say('d1', 'The bug is ', 1001, child(TASK, { partId: 'p1' })), say('d2', 'in the build.', 1002, child(TASK, { partId: 'p1' })), say('d3', 'Other.', 1003, child(TASK, { partId: 'p2' })));
    expect(segsOf(st).map((g) => (g.type === 'text' ? g.content : g.type))).toEqual(['First', 'tool', 'The bug is in the build.', 'Other.']);
    const replay = (s: ChatState) => feed(s, say('d1', 'The bug is ', 1001, child(TASK, { partId: 'p1' })), say('d2', 'in the build.', 1002, child(TASK, { partId: 'p1' })));
    expect(segsOf(replay(replay(launch()))).map((g) => g.content)).toEqual(['The bug is in the build.']);   // replaying a multi-delta report twice reproduces it once
    sameState(launch(), toolUse('c1', 'Read', {}, child('toolu_nonexistent')));   // an unknown parent is a no-op
    expect(segsOf(feed(feed(launch(), toolUse('c1', 'Read', {}, child(TASK))), act('CLEAR_TIMELINE', { markerId: 'm1', timestamp: 1000 })))).toHaveLength(1);
  });

  it('the child\'s own end of turn does not end or relabel the parent turn', () => {
    let st = from(heard('u', 'Run an agent', 999), say('p', 'Dispatching', 1000, { model: 'claude-opus-4-7' }), toolUse(TASK, 'Agent', { description: 'Find bug', subagent_type: 'Explore', prompt: 'go' }));
    const turnId = ss(st).currentTurnId!;
    st = feed(st, done('sub-done', 2000, child(TASK, { stopReason: 'end_turn', model: 'claude-haiku-4-5', anthropicRequestId: 'req_sub' })));
    expect(ss(st).assistantTurns.get(turnId)).toMatchObject({ model: 'claude-opus-4-7', stopReason: null, anthropicRequestId: null });
    expect(ss(st)).toMatchObject({ currentTurnId: turnId, isThinking: true });
    expect(tool(st, TASK).status).not.toBe('failed');
  });

  it('run updates fill the card, park until their card exists, and cannot be rewound by stale pushes', () => {
    let st = changed(launch(), run({ notes: [note('first', 100), note('second', 200)] }));
    expect(segsOf(st).map((g) => g.content)).toEqual(['first', 'second']);
    sameState(st, act('SPECIALIST_RUN_CHANGED', { run: JSON.parse(JSON.stringify(ss(st).toolCalls.get(TASK)!.specialistRun)) }));   // identical view: no churn
    st = changed(st, run({ steps: 2, notes: [note('first', 100), note('second', 200), note('third', 300)] }));
    expect(segsOf(st).map((g) => g.timestamp)).toEqual([100, 200, 300]);
    st = changed(st, run({ steps: 1, notes: [note('first', 100)] }));             // an older push re-sent: nothing dropped or doubled
    expect(new Set(segsOf(st).map((g) => g.id)).size).toBe(3);
    const twins = segsOf(changed(launch(), run({ notes: [note('same', 500), note('same', 500)] })));
    expect(twins).toHaveLength(2);
    expect(twins[0].id).not.toBe(twins[1].id);
    const r = run({ status: 'completed', parentToolCallId: 'later', notes: [note('look at the tests too', 5)] });   // a record before its card is parked, then applied the moment the card appears
    let early = changed(start(), r);
    expect(ss(early).toolCalls.has('later')).toBe(false);
    expect(ss(early).parkedSpecialistRuns?.get('child-1')).toBe(r);
    early = feed(early, toolUse('later', 'Task', {}));
    expect(card(early, 'later').specialistRun).toEqual(r);
    expect(segsOf(early, 'later')).toMatchObject([{ content: 'look at the tests too' }]);
    expect(ss(early).parkedSpecialistRuns).toBeUndefined();
    expect(card(feed(changed(changed(start(), run({ parentToolCallId: 'x', seq: 5, status: 'completed' })), run({ parentToolCallId: 'x', seq: 3 })), toolUse('x', 'Task', {})), 'x').specialistRun!.status).toBe('completed');   // newest parked record wins
    st = changed(launch(), run({ seq: 5, status: 'completed', endedAt: 2000, steps: 9 }));   // lower or equal seq dropped, newer applied, unstamped applied
    sameState(st, act('SPECIALIST_RUN_CHANGED', { run: run({ seq: 4, status: 'running', steps: 3 }) }));
    sameState(st, act('SPECIALIST_RUN_CHANGED', { run: run({ seq: 5, status: 'running' }) }));
    expect(card(changed(changed(launch(), run({ seq: 1 })), run({ seq: 2, status: 'completed', endedAt: 2000 }))).specialistRun!.status).toBe('completed');
    st = changed(changed(changed(launch(), run()), run({ seq: 3, status: 'completed', endedAt: 2000 })), run({ status: 'failed', endedAt: 3000 }));
    expect(card(st).specialistRun!.status).toBe('failed');       // an unstamped push (older build) must not freeze the card
    const done1 = changed(launch(), run({ seq: 1, status: 'completed', endedAt: 2000 }));
    expect([2, 3, 4].reduce((s2, seq) => changed(s2, run({ seq, status: 'completed', endedAt: 2000 })), done1)).toBe(done1);   // identical-but-seq absorbed
    st = changed(feed(launch(), result(TASK, 'The specialist is working in the background.')), run({ status: 'interrupted', endedAt: 2000 }));
    expect(card(st)).toMatchObject({ status: 'complete', specialistRun: { status: 'interrupted' } });   // a stopped specialist keeps its launching card complete
  });

  it('places a note where it happened in the activity trail, whichever arrives first', () => {
    const notesOn = (st: ChatState, ...n: ReturnType<typeof note>[]) => changed(st, run({ steps: n.length, notes: n }));
    let st = feed(launch(), kid('t1', 100), kid('t2', 300));
    expect(trail(notesOn(st, note('mid', 200)))).toEqual(['tool:t1', 'note:mid', 'tool:t2']);
    expect(trail(notesOn(st, note('late', 400)))).toEqual(['tool:t1', 'tool:t2', 'note:late']);
    expect(trail(notesOn(feed(launch(), kid('t1', 100)), note('early', 50)))).toEqual(['note:early', 'tool:t1']);
    st = notesOn(st, note('mid', 200), note('after', 350));
    expect(trail(feed(st, kid('t3', 500)))).toEqual(['tool:t1', 'note:mid', 'tool:t2', 'note:after', 'tool:t3']);
    st = feed(launch(), { ...(kid('t1', 100) as any), timestamp: undefined }, kid('t2', 300));   // an event with no time cannot be ordered: it appends
    expect(trail(notesOn(st, note('mid', 200)))).toEqual(['tool:t1', 'note:mid', 'tool:t2']);
    st = changed(launch(), run({ notes: [note('mid', 200)] }));
    expect(trail(feed(st, kid('t1', 100)))).toEqual(['tool:t1', 'note:mid']);   // a row stamped earlier than a note goes before it
    expect(trail(feed(st, { ...(kid('t1', 100) as any), timestamp: undefined }))).toEqual(['note:mid', 'tool:t1']);
    st = feed(st, say('u-txt', 'looking', 100, child(TASK)), think('u-thk', 'hmm', 150, child(TASK)));
    expect(segsOf(st).map((g) => g.type)).toEqual(['text', 'thinking', 'note']);
    const deltas = feed(changed(launch(), run({ notes: [note('mid', 200)] })), say('d1', 'look', 100, child(TASK, { partId: 'p1' })), say('d2', 'ing', 100, child(TASK, { partId: 'p1' })));
    expect(segsOf(deltas).map((g) => g.content)).toEqual(['looking', 'mid']);   // deltas still merge behind a slotted note
    st = feed(changed(launch(), run({ notes: [note('mid', 200)] })), kid('t1', 100), kid('t2', 300));
    expect(trail(notesOn(st, note('mid', 200), note('later', 250)))).toEqual(['tool:t1', 'note:mid', 'note:later', 'tool:t2']);
    expect(trail(notesOn(feed(launch(), kid('t1', 100), kid('t2', 100)), note('mid', 100)))).toEqual(['tool:t1', 'tool:t2', 'note:mid']);   // same millisecond keeps arrival order
  });

  it('an ask from a specialist reclaims its placeholder in place and never takes over the parent\'s tool', () => {
    let st = feed(launch(), ask('req-2', 'Bash', { command: 'ls' }, { specialist: { childId: 'child-1', agentType: 'explorer', title: 'Nadia', parentToolCallId: TASK } }));
    expect(segsOf(st).map((g) => g.id)).toEqual(['sa-perm-req-2']);
    st = feed(st, toolUse('child-tool-1', 'Bash', { command: 'ls' }, child(TASK)));
    expect(segsOf(st)).toMatchObject([{ id: 'sa-tool-child-tool-1', toolUseId: 'child-tool-1', status: 'awaiting-approval', requestId: 'req-2' }]);
    st = from(toolUse('parent-bash', 'Bash', { command: 'npm test' }), ask('req-helper', 'Bash', { command: 'rm -rf dist' }, { specialist: { childId: 'child-x', agentType: 'worker', title: 'Wren', parentToolCallId: 'task-not-loaded' } }));
    expect(tool(st, 'parent-bash')).toMatchObject({ status: 'running' });
    expect(tool(st, 'parent-bash').requestId).toBeUndefined();
    const own = [...ss(st).toolCalls.values()].find((t) => t.requestId === 'req-helper')!;
    expect(own.toolUseId).not.toBe('parent-bash');
    expect(own.specialist?.title).toBe('Wren');
  });

  it('a resumed child restarts its run on the original card while its events name the resume call', () => {
    const RESUME = 'task-resume';
    const report = (uuid: string, text: string, status: string, parent: string, at: number) => heard(uuid, text, at, { injected: 'specialist-report', injectedMeta: { childId: 'child-1', title: 'Nadia', agentType: 'explorer', status, parentToolCallId: parent } });
    const base = () => feed(changed(feed(launch(), toolUse(RESUME, 'Task', {})), run({ status: 'failed', endedAt: 2000, seq: 5 })), report('rep1', 'It broke', 'failed', TASK, 2100));
    expect(card(base()).specialistReport?.status).toBe('failed');
    const resumed = changed(base(), run({ status: 'running', startedAt: 3000, seq: 6 }));
    expect(card(resumed).specialistRun?.status).toBe('running');
    expect(card(resumed).specialistReport).toBeUndefined();                  // the old report would read Failed over the new run
    expect(card(changed(base(), run({ status: 'running', startedAt: 3000, seq: 1 }))).specialistRun?.status).toBe('running');   // host restarted: stamp counter began again
    expect(card(changed(base(), run({ status: 'running', startedAt: 1000, seq: 2 })))).toMatchObject({ specialistRun: { status: 'failed' }, specialistReport: { status: 'failed' } });   // an old straggler of the FIRST run
    let st = feed(changed(changed(base(), run({ status: 'running', startedAt: 3000, seq: 6 })), run({ status: 'completed', startedAt: 3000, endedAt: 4000, seq: 7 })), report('rep2', 'Fixed it', 'completed', RESUME, 4100));
    expect(card(st).specialistReport).toMatchObject({ status: 'completed', text: 'Fixed it' });
    expect(card(st, RESUME).specialistReport).toBeUndefined();
    st = feed(changed(base(), run({ status: 'running', startedAt: 3000, seq: 6 })), ask('req-r', 'Bash', { command: 'ls' }, { specialist: { childId: 'child-1', agentType: 'explorer', title: 'Nadia', parentToolCallId: RESUME } }), toolUse('child-tool', 'Read', { file_path: '/x' }, child(RESUME, { timestamp: 3500 })));
    expect(segsOf(st).some((g) => g.requestId === 'req-r')).toBe(true);
    expect(segsOf(st).some((g) => g.toolUseId === 'child-tool')).toBe(true);
    expect(segsOf(st, RESUME)).toHaveLength(0);
    expect(segsOf(feed(changed(launch(), run()), toolUse('ct', 'Read', {}, child(TASK, { timestamp: 2 }))))).toHaveLength(1);   // an ordinary, never-resumed card is unchanged
  });
});

describe('background shell commands', () => {
  const run = (o: Partial<ShellRunView> = {}): ShellRunView => ({ toolUseId: 't1', shellId: 'sh-1', status: 'running', startedAt: 1_000, tail: 'a', logPath: '/log', ...o });
  const shell = (st: ChatState, r: ShellRunView) => feed(st, act('SHELL_RUN_CHANGED', { run: r }));
  const bash = (st: ChatState, id: string, input: Record<string, unknown>, response?: string) => feed(st, toolUse(id, 'Bash', input), ...(response === undefined ? [] : [result(id, response)]));
  const meta = { kind: 'shell' as const, runs: [{ shellId: 'sh-1', toolUseId: 't1', exitCode: 0, elapsedMs: 5_000, logPath: '/log' }] };
  const finished = (o: Record<string, unknown> = {}) => heard('n1', '[Background command finished]\nout\nFull log: /log', 10_000, { injected: 'shell-complete', injectedMeta: meta, ...o });

  it('lands on its card, folds the finish notice into it, and is marked stopped when the app was quit', () => {
    let st = shell(bash(start(), 't1', { command: 'x', run_in_background: true }, 'Started in the background (shell id sh-1).'), run());
    expect(tool(st, 't1').shellRun?.shellId).toBe('sh-1');
    const cards = ss(st).toolCalls;
    st = shell(st, run({ toolUseId: 'nope', shellId: 'sh-9' }));      // an unknown card is parked, not dropped
    expect(ss(st).toolCalls).toBe(cards);
    expect(ss(st).parkedShellRuns?.get('nope')?.shellId).toBe('sh-9');
    // the finish notice: no bubble, fills a missing record, never overwrites a live one, several runs fold
    st = bash(start(), 't1', { command: 'x', run_in_background: true }, 'Started in the background (shell id sh-1).');
    const before = ss(st).timeline.length;
    st = feed(st, finished());
    expect(ss(st).timeline).toHaveLength(before);
    expect(tool(st, 't1').shellRun).toEqual({ toolUseId: 't1', shellId: 'sh-1', status: 'exited', exitCode: 0, stopReason: undefined, detached: undefined, startedAt: 5_000, endedAt: 10_000, tail: '', logPath: '/log' });
    expect(ss(st).isThinking).toBe(true);                             // the model still reads this turn
    const live = feed(shell(bash(start(), 't1', { command: 'x', run_in_background: true }), run({ status: 'exited', exitCode: 0, endedAt: 6_000, tail: 'real' })), finished());
    expect(tool(live, 't1').shellRun).toMatchObject({ tail: 'real', startedAt: 1_000 });
    st = feed(bash(bash(start(), 't1', { command: 'x' }), 't2', { command: 'y' }), finished({ injectedMeta: { kind: 'shell', runs: [meta.runs[0], { shellId: 'sh-2', toolUseId: 't2', stopReason: 'user', elapsedMs: 100, logPath: '/l2' }] } }));
    expect(tool(st, 't1').shellRun?.status).toBe('exited');
    expect(tool(st, 't2').shellRun).toMatchObject({ status: 'stopped', stopReason: 'user' });
    expect(users(feed(start(), finished())).some((e) => e.injected === 'shell-complete')).toBe(true);   // no matching card: older sessions show it
    // a reopened chat: a card whose result announced a shell with no live record reads stopped
    st = bash(start(), 't1', { command: 'x', run_in_background: true }, 'Started in the background (shell id sh-4f2a). You\'ll be told when it finishes.');
    st = bash(st, 't2', { command: 'y' }, 'Still running after 2m — handed off to the background (shell id sh-9c10). You\'ll be told when it finishes.');
    st = bash(st, 't3', { command: 'z' }, 'plain output\n[cwd: /x · exit 0]');
    st = shell(bash(st, 't4', { command: 'w', run_in_background: true }, 'Started in the background (shell id sh-live).'), run({ toolUseId: 't4', shellId: 'sh-live' }));
    st = feed(st, act('TRANSCRIPT_REPLAY_COMPLETE', { sessionIdle: false }));
    expect(tool(st, 't1').shellRun).toEqual({ toolUseId: 't1', shellId: 'sh-4f2a', status: 'stopped', stopReason: 'app-quit', detached: false, startedAt: 0, tail: '', logPath: '' });
    expect(tool(st, 't2').shellRun).toMatchObject({ shellId: 'sh-9c10', status: 'stopped', stopReason: 'app-quit', detached: true });
    expect(tool(st, 't3').shellRun).toBeUndefined();
    expect(tool(st, 't4').shellRun?.status).toBe('running');
    expect(markOrphanedShellRuns(ss(bash(start(), 't3', { command: 'z' }, 'plain')).toolCalls)).toBeNull();
  });
});

describe('a card still being written, and a turn that ends around running tools', () => {
  const prep = (chars: number, o: Record<string, unknown> = {}) => act('NATIVE_TOOL_PREPARING', { toolCallId: 'c1', toolName: 'Write', chars, ...o });

  it('shows a preparing card that the real tool-use supersedes in place, and prunes it when cleared', () => {
    let st = from(prep(0));
    expect(tool(st, 'c1')).toMatchObject({ toolUseId: 'c1', toolName: 'Write', status: 'running', preparing: true, preparingChars: 0, input: {} });
    expect(slots(st, 'c1')).toBe(1);
    expect(ss(st).activeTurnToolIds.has('c1')).toBe(true);
    const groupId = [...ss(st).toolGroups.values()][0].id;
    const turnId = ss(st).currentTurnId!;
    st = feed(st, prep(512), prep(2048));
    expect(ss(st).toolCalls.size).toBe(1);
    expect(tool(st, 'c1').preparingChars).toBe(2048);
    const cleared = feed(st, prep(2048, { cleared: true }));
    expect(ss(cleared).toolGroups.size).toBe(0);
    expect(ss(cleared).toolCalls.has('c1')).toBe(false);
    expect(ss(cleared).activeTurnToolIds.has('c1')).toBe(false);
    expect(ss(cleared).assistantTurns.get(turnId)!.segments).toEqual([]);
    st = feed(st, toolUse('c1', 'Write', { file_path: 'a.ts', content: 'x' }));
    expect(tool(st, 'c1')).toMatchObject({ status: 'running', input: { file_path: 'a.ts', content: 'x' } });
    expect(tool(st, 'c1').preparing).toBeUndefined();
    expect(slots(st, 'c1')).toBe(1);
    expect([...ss(st).toolGroups.values()][0].id).toBe(groupId);
    sameState(st, prep(2048, { cleared: true }));                    // a retry-clear racing the landed tool-use must not delete a real card
    const real = from(toolUse('t1'));
    for (const a of [act('NATIVE_TOOL_PREPARING', { toolCallId: 't1', toolName: 'Bash', chars: 40 }), act('NATIVE_TOOL_PREPARING', { toolCallId: 't1', toolName: 'Bash', chars: 0, cleared: true }), act('NATIVE_TOOL_PREPARING', { toolCallId: 'nope', toolName: 'Bash', chars: 0, cleared: true })]) sameState(real, a);
    const ticked = feed(from(act('NATIVE_TOOL_PREPARING', { toolCallId: 'p1', toolName: 'Bash', chars: 5 })), act('NATIVE_TOOL_PREPARING', { toolCallId: 'p1', toolName: 'Bash', chars: 50 }));
    expect(tool(ticked, 'p1').preparingChars).toBe(50);
  });

  it('the end of the turn drops cards that never ran but fails real running ones, whoever ended it', () => {
    let st = from(prep(2048), toolUse('real-1'), done('u-2', 2000));
    expect(ss(st).toolCalls.has('c1')).toBe(false);
    expect(tool(st, 'real-1').status).toBe('failed');
    st = from(heard('u', 'go'), say('a', 'working', 1, { turnId: 'turn-1' }), toolUse('tool-1', 'Bash', {}), toolUse('tool-2', 'Edit', {}), ask('r', 'Edit', {}));   // an interrupt fails running and awaiting tools alike
    expect(tool(st, 'tool-2').status).toBe('awaiting-approval');
    const turnId = ss(st).currentTurnId!;
    st = feed(st, act('TRANSCRIPT_INTERRUPT', { uuid: 'u-1', timestamp: 2000, kind: 'plain' }));
    expect(ss(st).assistantTurns.get(turnId)?.stopReason).toBe('interrupted');
    for (const id of ['tool-1', 'tool-2']) expect(tool(st, id)).toMatchObject({ status: 'failed' });
    expect(tool(st, 'tool-1').error).toBeTruthy();
    const ended = feed(from(heard('u', 'go'), toolUse('tool-1', 'Bash', {})), done('end', 3000));
    expect(tool(st, 'tool-1').error).not.toBe(tool(ended, 'tool-1').error);   // the card says it was interrupted, not merely ended
    expect(ss(st)).toMatchObject({ isThinking: false, currentTurnId: null, attentionState: 'ok' });
    expect(ss(st).activeTurnToolIds.size).toBe(0);
    expect(ss(from(act('TRANSCRIPT_INTERRUPT', { uuid: 'u-1', timestamp: 2, kind: 'plain' }))).isThinking).toBe(false);   // safe with no turn in flight
    sameState(from(), { type: 'TRANSCRIPT_INTERRUPT', sessionId: 'no-such-session', uuid: 'u', timestamp: 1, kind: 'plain' } as ChatAction);
    st = from(heard('u1', 'hi', 1000), toolUse('tool-1'));   // a session taken over by another device ends its turn cleanly and adds no marker
    const len = ss(st).timeline.length;
    st = feed(st, act('SESSION_MOVED', { device: 'MacBook Pro' }));
    expect(ss(st)).toMatchObject({ isThinking: false, attentionState: 'ok' });
    expect(ss(st).activeTurnToolIds.size).toBe(0);
    expect(tool(st, 'tool-1').status).toBe('failed');
    expect(markers(st)).toHaveLength(0);
    expect(ss(st).timeline).toHaveLength(len);
    expect(ss(from(act('SESSION_MOVED', { device: 'Linux Desktop' }))).toolCalls.size).toBe(0);
    sameState(start(), { type: 'SESSION_MOVED', sessionId: 'nope', device: 'x' } as ChatAction);
    const replayed = (idle: boolean, extra: ChatAction[] = []) => feed(from(toolUse('toolu_1', 'Bash', { command: 'sleep 1000' }), ...extra), act('TRANSCRIPT_REPLAY_COMPLETE', { sessionIdle: idle }));   // an interrupted transcript: a tool left running fails when idle, stays when mid-turn
    expect(tool(replayed(true), 'toolu_1').status).toBe('failed');
    expect(ss(replayed(true)).isThinking).toBe(false);
    expect(tool(replayed(false), 'toolu_1').status).toBe('running');
    expect(tool(replayed(true, [result('toolu_1', 'a.txt')]), 'toolu_1').status).toBe('complete');
    sameState(start(), { type: 'TRANSCRIPT_REPLAY_COMPLETE', sessionId: 'nope', sessionIdle: true } as ChatAction);
  });

  it('tools batched in a step share a group; reasoning splits it, heartbeats do not', () => {
    const three = from(toolUse('t1'), toolUse('t2'), toolUse('t3'));
    expect(ss(three).toolGroups.size).toBe(1);
    expect(ss(three).toolGroups.get(ss(three).currentGroupId!)!.toolIds).toEqual(['t1', 't2', 't3']);
    for (const [between, groups] of [[think('r-1', 'thinking', 1000), 2], [beat(), 1], [beat({ stallWarning: { retryInMs: 5000, willRetry: true } }), 1]] as const) {
      expect(ss(from(toolUse('t1'), between, toolUse('t2'))).toolGroups.size).toBe(groups);
    }
  });
});

describe('attention: stuck, stalled, errored, exited', () => {
  it('walks a chat through stuck and back, with the elapsed clock restarting on each park', () => {
    let st = start();
    expect(ss(st).attentionState).toBe('ok');
    sameState(st, act('ATTENTION_STATE_CHANGED', { state: 'ok' }));
    st = feed(st, act('ATTENTION_STATE_CHANGED', { state: 'stuck' }));
    expect(ss(st).attentionState).toBe('stuck');
    expect(ss(feed(st, say('u1', 'here is my answer', 2000))).attentionState).toBe('ok');        // any real event clears it
    expect(ss(feed(st, done('u1', 3000))).attentionState).toBe('ok');
    const lastBefore = ss(st).lastActivityAt;
    vi.useFakeTimers();
    try {
      vi.setSystemTime(lastBefore + 5000);
      const hb = feed(st, beat());
      expect(ss(hb).attentionState).toBe('ok');
      expect(ss(hb).lastActivityAt).toBeGreaterThan(lastBefore);
      vi.setSystemTime(1_000_000);   // park -> repeat parks keep the clock -> a tool wakes it -> park again restarts it
      st = feed(start(), beat({ stalled: true }));
      expect(ss(st)).toMatchObject({ attentionState: 'stalled', stalledSince: 1_000_000 });
      vi.setSystemTime(1_050_000);
      expect(ss(feed(st, beat({ stalled: true }))).stalledSince).toBe(1_000_000);
      vi.setSystemTime(1_030_000);
      st = feed(st, toolUse('t1'));
      expect(ss(st).attentionState).toBe('ok');
      vi.setSystemTime(1_320_000);
      st = feed(st, beat({ stalled: true }));
      expect(ss(st).stalledSince).toBe(1_320_000);
      st = feed(st, beat());
      expect(ss(st)).toMatchObject({ attentionState: 'ok', stalledSince: null });
    } finally { vi.useRealTimers(); }
    st = from(send('hi', 1), beat({ stallWarning: { retryInMs: 15_000, willRetry: true } }));   // a stall warning must not assert health
    expect(ss(st).attentionState).toBe('stuck');
    expect(ss(st).stallWarning).not.toBeNull();
    st = feed(st, toolUse('t1', 'Read', { file_path: 'a.ts' }, { timestamp: 2 }));
    expect(ss(st)).toMatchObject({ attentionState: 'ok', stallWarning: null });
  });

  it('a permission ask clears the banner; an error shows until the next prompt; an exit ends the turn', () => {
    let st = from(heard('u1', 'hi', 1000), toolUse('tool-1'), act('ATTENTION_STATE_CHANGED', { state: 'stuck' }), ask('req-1', 'Bash', { command: 'ls' }));
    expect(ss(st).attentionState).toBe('ok');
    sameState(start(), act('SESSION_PROCESS_EXITED', { exitCode: 0 }));   // a clean exit with nothing in flight changes nothing
    st = feed(from(heard('u1', 'hi', 1000)), act('SESSION_PROCESS_EXITED', { exitCode: 137 }));
    expect(ss(st)).toMatchObject({ attentionState: 'session-died', isThinking: false });
    st = feed(from(heard('u1', 'hi', 1000), toolUse('tool-1')), act('SESSION_PROCESS_EXITED', { exitCode: 0 }));
    expect(ss(st).attentionState).toBe('session-died');
    expect(tool(st, 'tool-1').status).toBe('failed');
    st = from(send('do a thing', 1), act('NATIVE_SESSION_ERROR', { message: 'Rate limit exceeded', errorCode: 'openrouter-credit-short' }));
    expect(ss(st)).toMatchObject({ isThinking: false, attentionState: 'error', errorMessage: 'Rate limit exceeded', currentTurnId: null, errorCode: 'openrouter-credit-short' });
    expect(ss(deserializeChatState(serializeChatState(st))).errorCode).toBe('openrouter-credit-short');
    st = feed(st, send('retry', 2));
    expect(ss(st)).toMatchObject({ attentionState: 'ok', errorMessage: null, errorCode: null });
  });

  it('an abandoned retry drops only the trailing run of its parts', () => {
    const drop = (st: ChatState, ...partIds: string[]) => feed(st, act('NATIVE_PARTS_DROPPED', { partIds }));
    expect(segments(drop(from(say('1', 'Now I will', 1, { partId: 'p1' })), 'p1'))).toEqual([]);
    expect(segments(drop(from(say('1', 'keep', 1, { partId: 'keep-me' })), 'p1'))).toHaveLength(1);
    let st = drop(from(say('u1', 'finished step one', 1, { partId: 'text-0' }), toolUse('tool-1'), say('u3', 'abandoned half sentence', 2, { partId: 'text-0' })), 'text-0');
    expect(segments(st).map((g) => g.type)).toEqual(['text', 'tool-group']);   // an earlier finished step that reused the same fallback part id survives
    expect(texts(st)).toEqual(['finished step one']);
    st = drop(from(say('u1', 'finished step', 1, { partId: 'text-0' }), toolUse('tool-1'), think('u3', 'abandoned', 2, { partId: 'reason-1' }), say('u4', 'abandoned text', 3, { partId: 'text-1' })), 'reason-1', 'text-1');
    expect(texts(st)).toEqual(['finished step']);
    expect(segments(st).map((g) => g.type)).toEqual(['text', 'tool-group']);
  });

  it('prefill progress shows from a heartbeat and clears when output, a turn end, an interrupt or a new prompt arrives', () => {
    const prefilling = () => from(beat({ uuid: 'h1', timestamp: 1, promptProcessing: { promptTokens: 5519, budgetMs: 0, processed: 5519 } }));
    const pp = (st: ChatState) => ss(st).promptProcessing;
    expect(pp(prefilling())).not.toBeNull();
    for (const a of [say('a1', 'hello', 2, { partId: 'p1' }), think('r1', 'thinking', 2, { partId: 'p1' }), done('t1', 3), act('TRANSCRIPT_INTERRUPT', { uuid: 'i1', timestamp: 3 }), send('next', 4)]) expect(pp(feed(prefilling(), a))).toBeNull();
    expect(pp(feed(prefilling(), beat({ uuid: 'h2', timestamp: 5, stallWarning: { retryInMs: 15_000, willRetry: true } })))).not.toBeNull();   // that warning is ABOUT this prefill
  });

  it('a skill invocation starts a clean turn with exactly one card and never shows its instructions', () => {
    const invoke = (uuid = 'u1') => act('TRANSCRIPT_SKILL_INVOKED', { uuid, timestamp: 1, skillId: 'p:theme-builder', displayName: 'Theme Builder', skillPath: '/x/SKILL.md' });
    const dirty = new Map(start()).set(S, { ...ss(start()), currentTurnId: 'old', currentGroupId: 'g', attentionState: 'error', errorMessage: 'boom', stallWarning: { retryInMs: 1, willRetry: true }, promptProcessing: { promptTokens: 9, budgetMs: 1 } } as any);
    const st = feed(dirty, invoke());
    expect(ss(st)).toMatchObject({ isThinking: true, currentTurnId: null, currentGroupId: null, attentionState: 'ok', errorMessage: null, stallWarning: null, promptProcessing: null });
    expect(ss(st).timeline.filter((e) => e.kind === 'skill-invocation')).toHaveLength(1);
    expect(JSON.stringify(ss(st).timeline)).not.toContain('skill-instructions');
    expect(ss(feed(st, invoke())).timeline.filter((e) => e.kind === 'skill-invocation')).toHaveLength(1);
  });

  it('tracks which local model is loaded without disturbing the turn, and re-renders only on a real change', () => {
    const model = (state: string, id: string, size: number, loaded?: number) => act('NATIVE_MODEL_STATE_CHANGED', { state, modelId: id, sizeBytes: size, ...(loaded === undefined ? {} : { loadedBytes: loaded }) });
    let st = from(send('hi', 1), model('loading', 'Qwen-2B', 2e9));
    expect(ss(st)).toMatchObject({ modelState: 'loading', modelInfo: { modelId: 'Qwen-2B', sizeBytes: 2e9 }, isThinking: true, modelEverResident: false });
    st = feed(st, model('loaded', 'Qwen-2B', 2e9), model('sleeping', 'Qwen-2B', 2e9));
    expect(ss(st).modelEverResident).toBe(true);                 // latches: a sleeping model once used may be reloaded
    expect(ss(feed(st, model('sleeping', 'Qwen-2B', 2e9)))).toBe(ss(st));
    st = feed(st, model('unloaded', 'Gemma-12B', 9e9));
    expect(ss(st)).toMatchObject({ modelEverResident: false, modelInfo: { modelId: 'Gemma-12B' } });   // not carried to a different model
    st = feed(from(model('loading', 'Qwen-9B', 9e9, 1e9)), model('loading', 'Qwen-9B', 9e9, 6e9));
    expect(ss(st).modelLoadedBytes).toBe(6e9);
    expect(ss(feed(st, model('loading', 'Qwen-9B', 9e9, 6e9)))).toBe(ss(st));
  });

  it('stores the session\'s starting context once, and survives a snapshot', () => {
    const rec = { modelLabel: 'qwen', contextWindowTokens: 16384, summary: 'trimmed', systemPrompt: 'You are YouCoded', projectInstructions: { path: '/repo/CLAUDE.md', text: '#', truncated: true, note: 'n' },
      skills: [{ id: 's1', label: 'theme-builder', path: '/repo/SKILL.md', truncated: true, note: 'cut' }], tools: ['Read'], droppedMcpServers: ['docs-index'] };
    const st = feed(start(), act('SESSION_CONTEXT', { context: rec }));
    expect(ss(st).sessionContext).toEqual(rec);
    expect(ss(feed(st, act('SESSION_CONTEXT', { context: rec })))).toBe(ss(st));
    expect(ss(deserializeChatState(serializeChatState(st))).sessionContext).toEqual(rec);
    expect(ss(feed(st, act('SESSION_CONTEXT', { context: null }))).sessionContext).toBeNull();
    expect(chatReducer(st, { type: 'SESSION_CONTEXT', sessionId: 'ghost', context: rec })).toBe(st);
  });
});

describe('live usage progress during a native turn', () => {
  const usage = (n: number) => ({ inputTokens: n, outputTokens: 2, cacheReadTokens: 0, cacheCreationTokens: 0 });
  const progress = (n: number, timestamp: number, uuid: string) => beat({ usageProgress: usage(n), timestamp, uuid });

  it('replaces cumulative progress, stays per session, and is never saved', () => {
    let st = feed(from(act('SESSION_INIT', { sessionId: 'x' } as any)), progress(10, 100, 'p1'));
    st = feed(st, act('TRANSCRIPT_THINKING_HEARTBEAT', { sessionId: 'other', usageProgress: usage(20), timestamp: 101, uuid: 'p2' }), progress(30, 102, 'p3'));
    expect(ss(st).inProgressUsage).toEqual(usage(30));
    expect(ss(st).totals).toEqual(start().get(S)!.totals);
    expect(JSON.stringify(serializeChatState(st))).not.toContain('inProgressUsage');
    expect(ss(deserializeChatState(serializeChatState(st))).inProgressUsage).toBeNull();
    st = from(progress(30, 102, 'new'));                         // stale, duplicate, or usage-silent heartbeats change nothing
    sameState(st, progress(10, 100, 'old'));
    sameState(st, progress(99, 103, 'new'));
    expect(ss(feed(st, progress(40, 104, 'newer'), beat())).inProgressUsage).toEqual(usage(40));
  });

  it('clears when the turn ends any way, and fences a late attach by the host terminal time, not the renderer clock', () => {
    for (const end of [done('end', 201, {}), act('TRANSCRIPT_INTERRUPT', { uuid: 'end', timestamp: 201, kind: 'plain' }), act('NATIVE_SESSION_ERROR', { message: 'failed', timestamp: 201 })]) {
      const st = feed(from(progress(10, 100, 'p1')), end);
      expect(ss(st).inProgressUsage).toBeNull();
      sameState(st, progress(10, 150, 'late'));
    }
    const live = from(progress(10, 100, 'p1'));
    expect(ss(feed(live, act('TRANSCRIPT_REPLAY_COMPLETE', { sessionIdle: false }))).inProgressUsage).toEqual(usage(10));
    expect(ss(feed(live, act('TRANSCRIPT_REPLAY_COMPLETE', { sessionIdle: true }))).inProgressUsage).toBeNull();
    for (const rendererTime of [1, 999_999]) {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(rendererTime);
      try {
        let st = feed(from(progress(10, 100, 'old')), done('end', 110));
        expect(ss(st).usageProgressAt).toBe(110);
        sameState(st, progress(11, 105, 'late'));
        st = feed(st, heard(`user-${rendererTime}`, 'next', 120), progress(20, 130, 'next-progress'));
        expect(ss(st).inProgressUsage).toEqual(usage(20));      // the renderer's own clock never blocks a newer turn
      } finally { clock.mockRestore(); }
    }
    expect(ss(feed(from(progress(30, 102, 'new')), done('end', 105), progress(30, 102, 'attach'))).inProgressUsage).toBeNull();
  });

  it('measured progress replaces the gauge set by a /compact or /clear rewrite; a late attach does not dismiss a newer stall', () => {
    let st = feed(start(), act('NATIVE_HISTORY_REWRITTEN', { uuid: 'rewrite', contextUsedTokens: 0 }), beat({ timestamp: 100, uuid: 'silent', usageProgress: { ...usage(20), liveProgress: true } }));
    expect(ss(st).contextUsedOverride).toBe(0);
    st = feed(st, beat({ timestamp: 101, uuid: 'measured', usageProgress: { ...usage(30), liveProgress: true, contextUsedTokens: 400 } }));
    expect(ss(st).contextUsedOverride).toBeNull();
    st = feed(from(progress(10, 100, 'old')), beat({ timestamp: 200, uuid: 'stall', stalled: true, stallWarning: { retryInMs: 5000, willRetry: false } }));
    expect(ss(st).attentionState).toBe('stalled');
    sameState(st, progress(15, 150, 'attach'));
    st = feed(st, beat({ timestamp: 210, uuid: 'resumed' }));
    expect(ss(st)).toMatchObject({ attentionState: 'ok', stallWarning: null, inProgressUsage: usage(10) });
  });
});

describe('context size after a history rewrite, compaction or clear', () => {
  const TURN_USAGE = { inputTokens: 60_000, outputTokens: 900, cacheReadTokens: 0, cacheCreationTokens: 0, contextLength: 100_000, contextUsedTokens: 80_000 };
  const rewritten = (uuid: string, tokens: number, usage?: Record<string, unknown>) => act('NATIVE_HISTORY_REWRITTEN', { uuid, contextUsedTokens: tokens, ...(usage ? { usage } : {}) });

  it('the re-based occupancy beats the last measurement (zero is a reading), until a measurement beats it', () => {
    expect(selectNativeStatusChips(TURN_USAGE, 100_000)!.contextPct).toBe(20);
    expect(selectNativeStatusChips(TURN_USAGE, 100_000, 12_000)).toMatchObject({ contextUsedTokens: 12_000, contextPct: 88 });
    expect(selectNativeStatusChips(TURN_USAGE, 100_000, 0)).toMatchObject({ contextUsedTokens: 0, contextPct: 100 });
    for (const none of [null, undefined]) expect(selectNativeStatusChips(TURN_USAGE, 100_000, none)!.contextPct).toBe(20);
    const session = { timeline: [{ kind: 'assistant-turn' as const, turnId: 't1' }], assistantTurns: new Map([['t1', { usage: TURN_USAGE }]]), totals: emptyTotals(), contextUsedOverride: 12_000 };
    expect(buildUsageSnapshot({ sessionId: S, now: 1, stats: null, contextPercent: null, usage: null, isNative: true, session } as any)!.contextPercent).toBe(88);   // the /usage card reads it through the same selector as the bar
    const cost = { inputTokens: 40_000, outputTokens: 600, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: 0.13 };
    let st = feed(start(), rewritten('evt-1', 12_000, cost), rewritten('evt-1', 12_000, cost));
    expect(ss(st).contextUsedOverride).toBe(12_000);
    expect(ss(st).totals.inputTokens).toBe(40_000);              // the summarize call is billed once
    expect(ss(st).totals.costUsd).toBeCloseTo(0.13, 10);
    st = feed(start(), rewritten('evt-clear', 800));
    expect(ss(st)).toMatchObject({ contextUsedOverride: 800 });
    expect(ss(st).totals.inputTokens).toBe(0);                   // a /clear carries occupancy and no bill
    st = feed(st, done('turn-1', 2, { stopReason: 'end_turn', model: 'm', usage: TURN_USAGE }));
    expect(ss(st).contextUsedOverride).toBeNull();
    expect(ss(feed(st, rewritten('evt-clear', 800))).contextUsedOverride).toBeNull();   // a re-delivered rewrite cannot roll back a newer measurement
  });

  it('a compaction marker says what it freed, whether the numbers came from the harness or from Claude Code', () => {
    const freed = (st: ChatState) => markers(st)[0].label;
    expect(freed(from(act('COMPACTION_COMPLETE', { markerId: 'm1', auto: true, beforeContextTokens: 80_000, afterContextTokens: 12_000 })))).toMatch(/68,000/);
    expect(freed(from(act('COMPACTION_PENDING', { cardId: 'c1', beforeContextTokens: 50_000 }), act('COMPACTION_COMPLETE', { markerId: 'm2', afterContextTokens: 20_000 })))).toMatch(/30,000/);
    for (const retainedFromUuid of ['u-kept', null]) expect(markers(from(act('COMPACTION_COMPLETE', { markerId: 'k', auto: true, afterContextTokens: 1, retainedFromUuid })))[0].retainedFromUuid).toBe(retainedFromUuid);
    expect('retainedFromUuid' in markers(from(act('COMPACTION_PENDING', { cardId: 'p', beforeContextTokens: 1 }), act('COMPACTION_COMPLETE', { markerId: 'cc', afterContextTokens: 1 })))[0]).toBe(false);
  });

  it('an auto compaction keeps the live turn and its running tool; a manual one leaves the end of the turn to the real end event', () => {
    const busy = () => new Map(start()).set(S, { ...ss(start()), isThinking: true, activeTurnToolIds: new Set(['running-tool']), currentTurnId: 'turn-live', toolCalls: new Map([['background-specialist', { status: 'running', name: 'Task' } as any]]) });
    const auto = act('COMPACTION_COMPLETE', { markerId: 'compact-1', auto: true, beforeContextTokens: 80_000, afterContextTokens: 12_000, summary: 'summary' });
    let st = feed(busy(), auto, auto);
    expect(ss(st)).toMatchObject({ isThinking: true, currentTurnId: 'turn-live' });
    expect(ss(st).activeTurnToolIds.has('running-tool')).toBe(true);
    expect(tool(st, 'background-specialist').status).toBe('running');
    expect(ss(st).timeline.filter((e) => e.kind === 'compacting')).toHaveLength(0);
    expect(markers(st).filter((m) => m.id === 'compact-1')).toHaveLength(1);   // a replayed event adds no second marker
    st = feed(busy(), act('COMPACTION_PENDING', { cardId: 'pending', beforeContextTokens: 80_000 }), act('COMPACTION_COMPLETE', { markerId: 'manual', afterContextTokens: 12_000 }));
    expect(ss(st)).toMatchObject({ isThinking: true, currentTurnId: 'turn-live' });
    st = feed(st, done('real-end', 100));
    expect(ss(st)).toMatchObject({ isThinking: false, currentTurnId: null });
    expect(ss(st).activeTurnToolIds.size).toBe(0);
    const idle = start();   // a native auto compaction needs no pending card; a stale non-auto event is ignored
    expect(ss(idle).compactionPending).toBeNull();
    expect(markers(feed(idle, act('COMPACTION_COMPLETE', { markerId: 'auto-marker-1', afterContextTokens: null, auto: true, summary: 'Earlier: user asked X.' })))[0]).toMatchObject({ variant: 'compact', summary: 'Earlier: user asked X.' });
    sameState(idle, act('COMPACTION_COMPLETE', { markerId: 'stale-marker', afterContextTokens: null }));
  });

  it('a compaction that fails or is stopped leaves the running reply untouched and marks nothing as summarized', () => {
    const working = from(toolUse('tool-1', 'Bash', { command: 'work' }, { uuid: 'running-tool', timestamp: 10 }));
    const refused = feed(working, act('COMPACTION_PENDING', { cardId: 'compact-request', beforeContextTokens: 1000 }), act('COMPACTION_COMPLETE', { markerId: 'compact-refused', afterContextTokens: null, aborted: true }));
    expect(ss(refused)).toMatchObject({ currentTurnId: ss(working).currentTurnId, isThinking: ss(working).isThinking });
    expect(tool(refused, 'tool-1')).toEqual(tool(working, 'tool-1'));
    expect(ss(refused).activeTurnToolIds).toEqual(ss(working).activeTurnToolIds);
    expect(markers(feed(from(say('old', 'Still in context', 10)), act('COMPACTION_PENDING', { cardId: 'c', beforeContextTokens: 1000 }), act('COMPACTION_COMPLETE', { markerId: 'x', afterContextTokens: null, aborted: true }))).some((m) => m.variant === 'compact')).toBe(false);
    let st = from(act('COMPACTION_PENDING', { cardId: 'p', beforeContextTokens: null, awaitsResult: true }));   // a stopped native summary drops its card with no marker
    expect(ss(st).compactionPending?.awaitsResult).toBe(true);
    st = feed(st, act('COMPACTION_CANCELLED', {}));
    expect(ss(st).compactionPending).toBeNull();
    expect(ss(st).timeline).toHaveLength(0);
    sameState(st, act('COMPACTION_CANCELLED', {}));
    const pending = from(act('COMPACTION_PENDING', { cardId: 'new', beforeContextTokens: 200, timestamp: 20 }));   // stale outcomes never disturb a newer identified spinner
    sameState(pending, act('COMPACTION_CANCELLED', { operationId: 'old' }));
    sameState(pending, act('COMPACTION_COMPLETE', { operationId: 'old', markerId: 'old-failed', afterContextTokens: null, aborted: true }));
    const late = feed(pending, act('COMPACTION_COMPLETE', { operationId: 'old', markerId: 'old-success', afterContextTokens: 100, timestamp: 10, recorded: true }));
    expect(ss(late).compactionPending).toEqual(ss(pending).compactionPending);
    expect(ss(late).timeline.some((e) => e.kind === 'compacting' && e.id === 'new')).toBe(true);
    sameState(pending, act('COMPACTION_PENDING', { cardId: 'new', beforeContextTokens: 200, timestamp: 999 }));   // replaying its start does not relocate it
    expect(ss(pending).compactionPending!.startedAt).toBe(20);
  });

  it('slash /compact marks its native card to await the result, and a Stop cancels instead of reporting a failure', async () => {
    const { REMOTE_SCREEN_CAPABILITIES } = await import('../src/shared/capabilities');
    vi.stubGlobal('window', { claude: { capabilities: { ...REMOTE_SCREEN_CAPABILITIES, sessionRecord: false } } });
    try {
      const { dispatchSlashCommand } = await import('../src/renderer/state/slash-command-dispatcher');
      for (const native of [true, false]) {
        const dispatch = vi.fn();
        dispatchSlashCommand({ raw: '/compact', sessionId: S, view: 'chat', files: [], dispatch, timeline: [], callbacks: {}, deferUiEffectsToRuntime: native } as any);
        expect(dispatch.mock.calls.map((c) => c[0]).find((a) => a.type === 'COMPACTION_PENDING').awaitsResult).toBe(native ? true : undefined);
      }
    } finally { vi.unstubAllGlobals(); }
    const { runNativeSlashAction } = await import('../src/renderer/state/native-slash-actions');
    const dispatch = vi.fn();
    (globalThis as any).window = { claude: { native: { compact: async () => ({ ok: false, reason: 'interrupted' }) } } };
    try {
      expect(await runNativeSlashAction({ kind: 'compact' }, { sessionId: S, dispatch })).toBe(false);
    } finally { delete (globalThis as any).window; }
    expect(dispatch).toHaveBeenCalledWith({ type: 'COMPACTION_CANCELLED', sessionId: S });
    expect(dispatch).toHaveBeenCalledWith({ type: 'CONTROL_FAILURE_CARD', sessionId: S, op: 'compact', why: 'interrupted' });
  });
});

describe('dividers inside a conversation: compaction, model switch, clear', () => {
  const compact = (id: string, ts = 20) => act('COMPACTION_COMPLETE', { markerId: id, recorded: true, auto: true, timestamp: ts, afterContextTokens: 100 });
  const reply = (text: string, uuid: string) => say(uuid, text, 10, { partId: 'text-0' });
  const visible = (st: ChatState) => {
    const view = projectTimeline(ss(st).timeline, ss(st).assistantTurns);
    return view.timeline.flatMap((e) => (e.kind === 'system-marker' ? [e.marker.id] : e.kind === 'assistant-turn' ? view.assistantTurns.get(e.turnId)!.segments.filter((g) => g.type === 'text').map((g: any) => g.content) : []));
  };
  const switched = (id: string, label: string, ts = 2) => act('MODEL_SWITCH_MARKER', { markerId: id, timestamp: ts, label });

  it('keeps repeated dividers between old and newly streamed text with reused part ids, and absorbs a replayed one', () => {
    let st = from(reply('before', 'a'));
    const logical = ss(st).currentTurnId;
    st = feed(st, compact('first'), reply('between', 'b'), compact('second'), reply('after', 'c'));
    expect(visible(st)).toEqual(['before', 'first', 'between', 'second', 'after']);
    expect(ss(st).currentTurnId).toBe(logical);
    expect(ss(st).assistantTurns.size).toBe(1);
    sameState(st, compact('first'));
    st = feed(from(reply('before', 'a')), switched('model-cut', 'Switched', 20), reply('after', 'b'));   // a model switch divider sits before later text and can be retracted
    expect(visible(st)).toEqual(['before', 'model-cut', 'after']);
    expect(visible(feed(st, act('MODEL_SWITCH_RETRACT', { markerId: 'model-cut' })))).toEqual(['before', 'after']);
    st = feed(from(reply('before', 'a')), compact('cut'), reply('discarded attempt', 'b'), act('NATIVE_PARTS_DROPPED', { partIds: ['text-0'] }), reply('replacement', 'c'));   // a retry keeps what came before the boundary
    expect(visible(st)).toEqual(['before', 'cut', 'replacement']);
    st = from(toolUse('one', 'Read', {}, { uuid: 't1', timestamp: 10 }));   // late tool results stay above the boundary, new tools start below it
    const firstGroup = ss(st).currentGroupId;
    st = feed(st, compact('cut'), toolUse('two', 'Read', {}, { uuid: 't2', timestamp: 30 }), result('one', 'old result'));
    expect(ss(st).currentGroupId).not.toBe(firstGroup);
    expect(projectTimeline(ss(st).timeline, ss(st).assistantTurns).timeline.map((e) => e.kind)).toEqual(['assistant-turn', 'system-marker', 'assistant-turn']);
    expect(tool(st, 'one').status).toBe('complete');
    expect(ss(st).toolGroups.get(firstGroup!)!.toolIds).toEqual(['one']);
    st = feed(from(reply('before', 'a')), compact('compact-done-same'), reply('after', 'b'),   // a saved boundary already inside a live turn is not drawn twice, also after a snapshot
      act('HISTORY_PAGE_LOADED', { cursor: null, hasMore: false, events: [{ type: 'compact-summary', sessionId: S, uuid: 'same', timestamp: 20, data: { autoCompaction: true, contextUsedAfter: 100, summary: 'saved' } }] }));
    expect(visible(st)).toEqual(['before', 'compact-done-same', 'after']);
    expect(visible(deserializeChatState(serializeChatState(st)))).toEqual(visible(st));
  });

  it('keeps a pending send last below clears, compactions and model switches, and keeps only where the user landed', () => {
    for (const a of [act('CLEAR_TIMELINE', { markerId: 'clear', timestamp: 2 }), act('COMPACTION_PENDING', { cardId: 'pending', beforeContextTokens: null }), act('COMPACTION_COMPLETE', { recorded: true, markerId: 'compact', timestamp: 2, afterContextTokens: 10 }), switched('s', 'x', 10)]) expect(kinds(from(send('waiting', 1), a)).at(-1)).toBe('user');
    expect(kinds(from(send('Next', 9), switched('switch', 'x', 10), say('older', 'Finishing the earlier reply', 11))).at(-1)).toBe('user');
    const labels = (st: ChatState) => markers(st).map((m) => m.label);
    let st = from(send('waiting', 1), switched('m1', 'Haiku', 2), switched('m2', 'Sonnet', 2), switched('m3', 'Opus', 2));
    expect(labels(st)).toEqual(['Opus']);
    expect(kinds(st).at(-1)).toBe('user');
    st = feed(st, heard('u1', 'waiting', 3), switched('m4', 'Fable', 4));
    expect(labels(st)).toEqual(['Opus', 'Fable']);
    const failed = (s2: ChatState) => feed(s2, act('CONTROL_FAILURE_CARD', { op: 'compact', detail: 'model unavailable' }));   // a failure card sits above a pending bubble, is replaced rather than doubled, and leaves with the next turn
    expect(kinds(failed(from(send('hi', 1))))).toEqual(['control-failure', 'user']);
    expect(kinds(failed(failed(start())))).toEqual(['control-failure']);
    expect(kinds(feed(failed(start()), act('CONTROL_FAILURE_CLEARED', { op: 'compact' })))).toEqual([]);
    expect(kinds(feed(failed(start()), send('next', 2)))).toEqual(['user']);
    expect(kinds(feed(failed(start()), act('SESSION_FILL_RESET', {})))).toEqual(['control-failure']);
    expect(serializeChatState(failed(start())).sessions[0][1].timeline).toEqual([]);
  });

  it('a clear keeps the conversation readable, ends the turn, and is drawn once even when replayed', () => {
    const talk = () => from(heard('u1', 'first question', 1), say('a1', 'first answer', 2, { partId: 'p1' }), heard('u2', 'second question', 3));
    const clear = (st: ChatState, id = 'm1') => feed(st, act('CLEAR_TIMELINE', { markerId: id, timestamp: 100 }));
    const before = ss(talk()).timeline.length;
    const st = clear(talk());
    expect(ss(st).timeline).toHaveLength(before + 1);
    expect(userTexts(st)).toEqual(['first question', 'second question']);
    expect(ss(st).timeline.at(-1)).toMatchObject({ kind: 'system-marker', marker: { variant: 'clear' } });
    expect(ss(clear(feed(talk(), send('x', 4)))).isThinking).toBe(false);
    expect(markers(clear(clear(talk()), 'm2'))).toHaveLength(2);
    expect(markers(clear(clear(talk())))).toHaveLength(1);        // the computer's numbered event can be replayed
  });
});

// ---------------------------------------------------------------------------------------------------------
// Reopening a saved conversation: history pages merged into the chat timeline, and what a page must carry
// (interrupted tools, usage, compaction, discarded retries) so it reads like the live chat did.
// ---------------------------------------------------------------------------------------------------------
const ev = (type: string, uuid: string, data: Record<string, unknown>, timestamp = 1): TranscriptEvent => ({ type, sessionId: S, uuid, timestamp, data }) as unknown as TranscriptEvent;
const said = (uuid: string, text: string) => ev('user-message', uuid, { text });
const replied = (uuid: string, text: string, partId?: string) => ev('assistant-text', uuid, { text, ...(partId ? { partId } : {}) }, 2);
const ranTool = (id: string, command = 'sleep 30') => ev('tool-use', `use-${id}`, { toolUseId: id, toolName: 'Bash', toolInput: { command } }, 2);
const ended = (uuid: string, data: Record<string, unknown> = { stopReason: 'end_turn' }) => ev('turn-complete', uuid, data, 4);
const page = (events: TranscriptEvent[], o: Record<string, unknown> = {}) => act('HISTORY_PAGE_LOADED', { events, cursor: null, hasMore: false, ...o });
const cursor = (offset: number, size = 500) => ({ path: 'p', offset, sizeAtRead: size });

describe('opening a saved conversation page by page', () => {
  it('builds the timeline from the newest page, prepends older pages, and never shows an entry twice', () => {
    expect(createSessionChatState().history).toEqual({ cursor: null, hasMore: false, loading: false });
    let st = feed(from(), act('HISTORY_PAGE_REQUESTED', {}));
    expect(ss(st).history.loading).toBe(true);
    st = feed(st, page([said('u2', 'newer'), replied('a2', 'reply newer')], { cursor: cursor(50), hasMore: true }));
    expect(ss(st).history).toEqual({ cursor: cursor(50), hasMore: true, loading: false });
    expect(kinds(st)).toEqual(['user', 'assistant-turn']);
    st = feed(st, act('HISTORY_PAGE_REQUESTED', {}), act('HISTORY_PAGE_FAILED', {}));   // a failed request keeps the cursor so it can be retried
    expect(ss(st).history).toMatchObject({ loading: false, cursor: cursor(50) });
    st = feed(st, page([said('u1', 'older'), replied('a1', 'reply older')]));   // the older page goes in front and its ids do not collide
    expect(userTexts(st)).toEqual(['older', 'newer']);
    expect(ss(st).history).toMatchObject({ hasMore: false, cursor: null });
    const turnIds = ss(st).timeline.filter((e) => e.kind === 'assistant-turn').map((e: any) => e.turnId);
    expect(new Set(turnIds).size).toBe(2);
    for (const id of turnIds) expect(ss(st).assistantTurns.has(id)).toBe(true);
    expect(ss(deserializeChatState(serializeChatState(st))).history).toEqual(ss(st).history);   // a phone's snapshot keeps the paging state
    const legacy = serializeChatState(st);
    delete (legacy.sessions[0][1] as any).history;
    expect(ss(deserializeChatState(legacy)).history).toEqual({ cursor: null, hasMore: false, loading: false });   // an older host's snapshot has none
    expect(chatReducer(st, { type: 'HISTORY_PAGE_REQUESTED', sessionId: 'nope' })).toBe(st);
  });

  it('a retry in progress is remembered while it loads, and cleared once it gives up or a page lands', () => {
    let st = feed(from(), act('HISTORY_PAGE_FAILED', { retrying: true }), act('HISTORY_PAGE_REQUESTED', {}));
    expect(ss(st).history.retrying).toBe(true);
    st = feed(st, act('HISTORY_PAGE_FAILED', { lost: true }));
    expect(ss(st).history).not.toHaveProperty('retrying');
    expect(ss(st).history.failed).toBe(true);
    st = feed(st, act('HISTORY_PAGE_LOADED', { events: [], cursor: null, hasMore: false }));
    expect(ss(st).history).not.toHaveProperty('failed');
  });

  it('a page that overlaps what the live stream already delivered adds nothing twice, and its usage adds to the session total', () => {
    let st = from(heard('u1', 'run it', 1), say('a1', 'a reply', 2), toolUse('t1', 'Bash', { command: 'sleep 10' }, { uuid: 'use-1' }));
    st = feed(st, page([said('u0', 'earlier'), replied('a0', 'done'), said('u1', 'run it'), replied('a1', 'a reply'), ev('tool-use', 'use-1', { toolUseId: 't1', toolName: 'Bash', toolInput: { command: 'sleep 10' } }, 3)]));
    expect(userTexts(st)).toEqual(['earlier', 'run it']);
    expect(ss(st).timeline.filter((e) => e.kind === 'assistant-turn')).toHaveLength(2);   // the old reply and the live one
    expect([...ss(st).toolGroups.values()].filter((g) => g.toolIds.includes('t1'))).toHaveLength(1);   // tool cards dedup by tool id, not line id
    expect(tool(st, 't1').status).toBe('running');
    const turn = (uuid: string, out: number) => ended(uuid, { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: out, cacheReadTokens: 0, cacheCreationTokens: 0 } });
    st = from(page([said('u1', 'hi'), replied('a1', 'yo'), turn('t1', 40)], { cursor: cursor(5, 9), hasMore: true }));
    expect(ss(st).totals.outputTokens).toBe(40);
    st = feed(st, page([said('u0', 'older'), replied('a0', 'older reply'), turn('t0', 25)]));
    expect(ss(st).totals.outputTokens).toBe(65);
  });

  it('keeps a page that arrives before its chat exists, leaves other chats alone, and drops the bare /compact echo', () => {
    const early = chatReducer(new Map(), { type: 'HISTORY_PAGE_LOADED', sessionId: S, events: [said('p1', 'hi'), replied('p2', 'Hi! What can I help with?')], cursor: null, hasMore: false } as ChatAction);
    expect(userTexts(early)).toEqual(['hi']);
    expect(users(feed(early, act('SESSION_INIT', {})))).toHaveLength(1);   // the init that follows keeps the loaded history
    const other: ChatState = new Map([['other', createSessionChatState()]]);
    const out = chatReducer(other, { type: 'HISTORY_PAGE_LOADED', sessionId: 'early', events: [], cursor: null, hasMore: false } as ChatAction);
    expect(out.has('early')).toBe(true);
    expect(out.get('other')).toBe(other.get('other'));
    const st = from(page([said('h1', 'first question'), said('h2', '/compact'), replied('h3', 'an answer'), said('h4', 'second question')]));
    expect(userTexts(st)).toEqual(['first question', 'second question']);
    expect(ss(st).timeline.filter((e) => e.kind === 'assistant-turn')).toHaveLength(1);
  });

  it('tools left running by a chat closed mid-turn fail on reopen without ending a newer live turn', () => {
    const live = from(toolUse('live', 'Bash', { command: 'sleep 10' }, { uuid: 'live-use' }));
    const st = feed(live, page([said('old-user', 'before crash'), ranTool('old')], { reconcileInterrupted: true }));
    expect(tool(st, 'old')).toMatchObject({ status: 'failed' });
    expect(tool(st, 'old').error).toBeTruthy();
    expect(tool(st, 'live').status).toBe('running');
    expect(ss(st).activeTurnToolIds.has('live')).toBe(true);
    const idle = from(page([said('prompt', 'before crash'), ranTool('old')], { reconcileInterrupted: true }));
    expect(tool(idle, 'old').status).toBe('failed');
    expect(ss(idle).activeTurnToolIds.size).toBe(0);
    expect(ss(idle).isThinking).toBe(false);
    const mixed = from(page([ranTool('old'), ranTool('new')], { reconcileInterruptedToolIds: ['old'] }));   // only the named pre-resume tools fail
    expect([tool(mixed, 'old').status, tool(mixed, 'new').status]).toEqual(['failed', 'running']);
    expect(tool(from(page([ranTool('live')])), 'live').status).toBe('running');
  });
});

// WHY (a past chat continued on the phone should feel seamless): the restarted session takes the past tab's
// timeline over, and its refill must not empty the screen while the page that replaces it is not ready yet.
describe('a past chat taken over by its restarted session', () => {
  const PAST = 'past:c1';
  const pastWith = (...actions: ChatAction[]) => feed(chatReducer(new Map(), { type: 'SESSION_INIT', sessionId: PAST }), ...actions.map((a) => ({ ...a, sessionId: PAST }) as ChatAction));

  it('moves the timeline to the new session as it stands', () => {
    const st = feed(pastWith(heard('o1', 'old')), act('SESSION_STATE_MOVE', { from: PAST, to: S, sessionId: undefined }));
    expect(st.has(PAST)).toBe(false);
    expect(userTexts(st)).toEqual(['old']);
  });

  it('keeps the history on screen until a page arrives to replace it', () => {
    let st = from(heard('o1', 'old'));
    const deps = { dispatch: (a: ChatAction) => { st = chatReducer(st, a); }, flush: () => {}, play: () => {} };
    const reply = (page: unknown) => ({ ok: true, resume: 'page', before: [], after: [], page, facts: { working: false } }) as any;
    holdHistoryUntilPage(S);
    applyOpenReply(deps, S, reply(null), { acceptPage: false });
    expect(userTexts(st)).toEqual(['old']);
    applyOpenReply(deps, S, reply({ events: [mkEv('user-message', { text: 'fresh' }, { uuid: 'f1', sessionId: S, timestamp: 2 })], cursor: null, hasMore: false }), { acceptPage: true });
    expect(userTexts(st)).toEqual(['fresh']);
  });

  it('draws the first message without thinking dots while the chat is not running, and starts them when the restarted chat sends it', () => {
    let st = pastWith(send('go on', 1, { sendId: 's1', noTurn: true }));
    expect(st.get(PAST)!.isThinking).toBe(false);
    expect(st.get(PAST)!.timeline.filter((e) => e.kind === 'user')).toHaveLength(1);
    st = feed(st, act('SESSION_STATE_MOVE', { from: PAST, to: S, sessionId: undefined }), send('go on', 2, { sendId: 's1' }));
    expect(ss(st).isThinking).toBe(true);
    expect(users(st)).toHaveLength(1); // the same send, not a second bubble
  });
});

describe('a retry that discarded part of a reply, when the chat is reopened', () => {
  const drop = (uuid: string, partIds: string[]) => ev('assistant-thinking', uuid, { dropPart: { partIds } }, 3);
  const load = (events: TranscriptEvent[], base: ChatState = start()) => feed(base, page(events));
  const shown = (st: ChatState) => turns(st).flatMap((t) => t.segments.map((g) => (g.type === 'text' ? g.content : `<${g.type}>`)));
  let root = '';
  afterEach(() => { if (root) fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }); root = ''; });

  it('removes the half-answer, only the trailing run, tolerates an older-page marker, is idempotent, and leaves a live open turn alone', () => {
    expect(shown(load([said('u1', 'hi'), replied('a1', 'HALF-ANSWER', 'text-0'), drop('d1', ['text-0']), replied('a2', 'REPLACEMENT', 'text-0'), ended('t1')]))).toEqual(['REPLACEMENT']);
    expect(shown(load([said('u1', 'hi'), replied('a1', 'FINISHED', 'text-0'), ranTool('t'), replied('a2', 'HALF-ANSWER', 'text-0'), drop('d1', ['text-0']), replied('a3', 'REPLACEMENT', 'text-0'), ended('t1')]))).toEqual(['FINISHED', '<tool-group>', 'REPLACEMENT']);
    expect(shown(load([drop('d1', ['text-0']), replied('a2', 'REPLACEMENT', 'text-0'), ended('t1')]))).toEqual(['REPLACEMENT']);   // a page cut mid-turn must not throw or erase anything
    const events = [said('u1', 'hi'), replied('a1', 'HALF-ANSWER', 'text-0'), drop('d1', ['text-0']), replied('a2', 'REPLACEMENT', 'text-0'), ended('t1')];
    const twice = feed(load(events, load(events)), act('NATIVE_PARTS_DROPPED', { partIds: ['text-0'] }));
    expect(shown(twice)).toContain('REPLACEMENT');
    expect(shown(twice)).not.toContain('HALF-ANSWER');
    const merged = load(events, from(heard('lu', 'now', 9), say('la', 'LIVE-PARTIAL', 9, { partId: 'text-0' })));
    expect(shown(merged)).toContain('LIVE-PARTIAL');
    expect(shown(merged)).toContain('REPLACEMENT');
    expect(shown(merged)).not.toContain('HALF-ANSWER');
  });

  it('end to end from the saved file: a reopened conversation does not show the discarded half-answer', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-dropdisk-'));
    const store = new SessionStore(new NativeHome(root));
    const header: NativeSessionHeader = { v: 1, sessionId: S, harnessId: 'chat', binding: { providerId: 'openrouter', modelId: 'm' }, cwd: root, createdAt: 1 };
    await store.create(header);
    for (const e of [said('u1', 'hi'), replied('a1', 'HALF-ANSWER-TO-BE-DISCARDED', 'text-0'), ev('assistant-thinking', 'r1', { text: 'hmm', partId: 'reasoning-0' }, 2),   // a reasoning part forces the half-answer onto disk before the marker arrives
      drop('d1', ['text-0', 'reasoning-0']), replied('a2', 'REPLACEMENT', 'text-0'), ended('t1')]) await store.append(root, e);
    const saved = await readTranscriptPage({ jsonlPath: store.transcriptPath(S, root), sessionId: S, endOffset: null, format: 'native' });
    expect(shown(load(saved.events))).toEqual(['REPLACEMENT']);
  });
});

describe("Claude Code's resume placeholder after a crash", () => {
  // Claude Code writes "No response requested." before the first message after a crash-resume; the chat must show no
  // bubble for it and mark the cut-off reply interrupted instead. It also writes a hidden "Continue" line just before.
  const line = (uuid: string, content: string) => ({ type: 'user', promptId: `p-${uuid}`, uuid, timestamp: '2026-11-23T19:00:00.000Z', message: { role: 'user', content } });
  const assistant = (stop: string, content: unknown[]) => ({ type: 'assistant', uuid: 'a1', timestamp: '2026-11-23T19:00:01.000Z', message: { model: 'claude-opus-5-5', role: 'assistant', stop_reason: stop, content } });
  const cutOff = [line('u1', 'check the deck'), assistant('tool_use', [{ type: 'text', text: 'Looking now.' }, { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }])];
  const finished = [line('u1', 'check the deck'), assistant('end_turn', [{ type: 'text', text: 'All done.' }])];
  const hiddenContinue = { type: 'user', isMeta: true, uuid: 'meta', timestamp: '2026-11-23T19:44:00.000Z', message: { role: 'user', content: 'Continue from where you left off.' } };
  const placeholder = { type: 'assistant', uuid: 'ph', timestamp: '2026-11-23T19:44:00.000Z', message: { model: '<synthetic>', role: 'assistant', stop_reason: 'stop_sequence', usage: { input_tokens: 0, output_tokens: 0 }, content: [{ type: 'text', text: 'No response requested.' }] } };
  const NEW = 'pc crashed. please continue as you were';
  const newPrompt = line('u2', NEW);
  const eventsOf = (lines: object[]) => lines.flatMap((l) => parseTranscriptLine(JSON.stringify(l), S) as TranscriptEvent[]);
  const live = (st: ChatState, lines: object[]) => eventsOf(lines).reduce((acc, e) => eventToAction(e, { live: true }).reduce((s2, a) => chatReducer(s2, a), acc), st);
  const reopened = (lines: object[]) => from(page(eventsOf(lines), { reconcileInterrupted: true }));
  const firstReply = (st: ChatState) => turns(st)[0];

  it('hides the placeholder and marks the cut-off reply interrupted, whether all of it is history or the placeholder arrives live', () => {
    let st = start();
    for (const e of eventsOf([...cutOff, hiddenContinue, placeholder, newPrompt])) for (const a of eventToAction(e, { live: false })) st = chatReducer(st, a);
    expect(ss(st).timeline.filter((e) => e.kind === 'assistant-turn')).toHaveLength(1);
    expect(firstReply(st).stopReason).toBe('interrupted');
    expect(texts(st)).not.toContain('No response requested.');
    expect(users(st)).toHaveLength(2);
    expect(ss(st).isThinking).toBe(true);
    st = reopened(cutOff);
    expect(firstReply(st).stopReason).toBeNull();
    st = live(st, [hiddenContinue, placeholder]);
    expect(firstReply(st).stopReason).toBe('interrupted');
    expect(ss(st).timeline.filter((e) => e.kind === 'assistant-turn')).toHaveLength(1);
  });

  // WHY: after a background helper reports back, Claude Code records the same words tagged with the real model. Its terminal
  // shows nothing; the chat must show nothing too: no bubble, no "Interrupted." on the earlier finished reply, and no turn
  // left thinking.
  it('draws nothing for a real-model "No response requested." reply, live or from history', () => {
    const modelTagged = { type: 'assistant', uuid: 'nr', timestamp: '2026-11-23T19:50:00.000Z', message: { model: 'claude-opus-5-5', role: 'assistant', stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 7 }, content: [{ type: 'text', text: 'No response requested.' }] } };
    for (const st of [live(start(), [...finished, modelTagged]), reopened([...finished, modelTagged])]) {
      expect(ss(st).timeline.filter((e) => e.kind === 'assistant-turn')).toHaveLength(1);
      expect(firstReply(st).stopReason).toBe('end_turn');
      expect(texts(st)).toEqual(['All done.']);
      expect(ss(st).isThinking).toBe(false);
    }
  });

  it('marks it too when the new message was typed first, leaves finished replies alone, and ignores a Stop before the next reply', () => {
    let st = live(feed(reopened(cutOff), send(NEW, 5000)), [hiddenContinue, placeholder, newPrompt]);
    expect(firstReply(st).stopReason).toBe('interrupted');
    expect(users(st)).toHaveLength(2);
    expect(users(st).every((e) => !e.pending)).toBe(true);
    expect(ss(st).isThinking).toBe(true);
    expect(firstReply(live(reopened(finished), [hiddenContinue, placeholder])).stopReason).toBe('end_turn');
    st = feed(live(reopened(cutOff), [newPrompt]), act('TRANSCRIPT_INTERRUPT', { uuid: 'esc', timestamp: 6000, kind: 'plain' }));
    expect(firstReply(st).stopReason).toBeNull();
  });
});

describe('what a history page carries beyond the messages', () => {
  const TURN_USAGE = { inputTokens: 60_000, outputTokens: 900, cacheReadTokens: 0, cacheCreationTokens: 0, contextLength: 100_000, contextUsedTokens: 80_000 };
  const usage = (n: number, cost: number) => ({ inputTokens: n, outputTokens: 20, cacheReadTokens: 0, cacheCreationTokens: 0, costUsd: cost });
  const pe = <T extends TranscriptEventType>(type: T, data: DataOf<T>, uuid = 'u') => mkEv(type, data, { sessionId: S, uuid, timestamp: 1 });

  it('replays a specialist\'s spend, a compaction (spend and boundary) and an interrupted turn\'s usage', () => {
    let st = feed(start(), ...pageEventToActions(pe('subagent-usage', { usage: usage(5000, 0.02), parentAgentToolUseId: 'tool-9', agentId: 'agent-3', model: 'm' }, 'sa-1')));
    expect(ss(st).totals).toMatchObject({ specialistRuns: 1, inputTokens: 5000 });
    expect(pageEventToActions(pe('compact-summary', { summary: 'they discussed X', contextUsedAfter: 12_000, usage: usage(40_000, 0.1) }, 'cs-1')).map((a) => a.type)).toEqual(['NATIVE_HISTORY_REWRITTEN', 'COMPACTION_COMPLETE']);
    expect(pageEventToActions(pe('compact-summary', { summary: 'cc summary' }, 'cs-2'))).toEqual([]);   // a Claude Code summary has no bookkeeping
    const interrupt = pageEventToActions(pe('user-interrupt', { usage: usage(300_000, 1.02) }, 'int-1'))[0];
    expect(interrupt.type).toBe('TRANSCRIPT_INTERRUPT');
    st = feed(start(), interrupt);
    expect(ss(st).totals.inputTokens).toBe(300_000);
    expect(ss(st).totals.costUsd).toBeCloseTo(1.02, 10);
    expect(ss(feed(st, interrupt)).totals.inputTokens).toBe(300_000);           // replayed over the live stream: counted once
    const marker = eventToAction(pe('compact-summary', { autoCompaction: true }, 'cs-9'), { live: true }).find((a) => a.type === 'COMPACTION_COMPLETE');
    expect(marker).toMatchObject({ markerId: 'compact-done-cs-9' });              // the transcript id lets the reducer dedupe a replay
    expect(eventToAction(pe('compact-summary', { autoCompaction: true }, 'cs-9'), { live: true }).find((a) => a.type === 'COMPACTION_COMPLETE')).toEqual(marker);
  });

  it('an older page cannot roll the live context gauge backwards, but still adds its specialist spend', () => {
    let st = from(act('NATIVE_HISTORY_REWRITTEN', { uuid: 'old-compact', contextUsedTokens: 12_000 }), act('TRANSCRIPT_TURN_COMPLETE', { uuid: 'turn-live', timestamp: 3, stopReason: 'end_turn', model: 'm', anthropicRequestId: null, usage: TURN_USAGE }));
    expect(ss(st).contextUsedOverride).toBeNull();
    st = feed(st, page([
      { type: 'compact-summary', sessionId: S, uuid: 'older-compact', timestamp: 1, data: { summary: 's', contextUsedAfter: 4_000 } },
      { type: 'subagent-usage', sessionId: S, uuid: 'older-spec', timestamp: 2, data: { usage: usage(700, 0.01), parentAgentToolUseId: 't', agentId: 'a' } }] as unknown as TranscriptEvent[]));
    expect(ss(st).contextUsedOverride).toBeNull();
    expect(ss(st).totals).toMatchObject({ inputTokens: 60_700, specialistRuns: 1 });
  });

  it.each(['main window', 'buddy window'])('%s forwards stallWarning, stalled, and dropPart ahead of the heartbeat; a history page drops the live-only heartbeat', (name) => {
    const opts = { live: true, compactionPending: false, fallbackContextTokens: name === 'main window' ? 5 : null };
    const beatEv = (data: DataOf<'assistant-thinking'>) => mkEv('assistant-thinking', data, { sessionId: 's', uuid: 'u', timestamp: 1 });
    const stallWarning = { retryInMs: 5, willRetry: true };
    expect(eventToAction(beatEv({ stallWarning }), opts)).toContainEqual(expect.objectContaining({ type: 'TRANSCRIPT_THINKING_HEARTBEAT', stallWarning }));
    expect(eventToAction(beatEv({ stalled: true }), opts)).toContainEqual(expect.objectContaining({ type: 'TRANSCRIPT_THINKING_HEARTBEAT', stalled: true }));
    expect(eventToAction(beatEv({ dropPart: { partIds: ['p'] } }), opts).map((a) => a.type)).toEqual(['NATIVE_PARTS_DROPPED', 'TRANSCRIPT_THINKING_HEARTBEAT']);
    expect(eventToAction(beatEv({ dropPart: { partIds: ['p'] } }), { live: false }).map((a) => a.type)).toEqual(['NATIVE_PARTS_DROPPED']);
  });
});
