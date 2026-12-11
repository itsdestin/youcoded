// Reopening a saved conversation: history pages merged into the chat timeline, and what a page must
// carry (interrupted tools, usage, compaction, discarded retries) so it reads like the live chat did.
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { NativeHome } from '../src/main/native-home';
import { SessionStore, type NativeSessionHeader } from '../src/main/harness/session-store';
import { readTranscriptPage } from '../src/main/transcript-page';
import { parseTranscriptLine } from '../src/main/transcript-watcher';
import { chatReducer } from '../src/renderer/state/chat-reducer';
import { createSessionChatState, serializeChatState, deserializeChatState } from '../src/renderer/state/chat-types';
import type { ChatState, ChatAction } from '../src/renderer/state/chat-types';
import { eventToAction } from '../src/renderer/state/transcript-event-actions';
import { pageEventToActions } from '../src/renderer/state/transcript-page-actions';
import type { TranscriptEvent, TranscriptEventType, DataOf } from '../src/shared/types';
import { ev as mkEv } from './helpers/transcript-events';
import { S, start, feed, from, act_ as act, send, heard, say, toolUse, ss, tool, users, userTexts, kinds, turns, texts } from './helpers/chat-timeline';

// Pages arrive as parsed TranscriptEvents, exactly as the main handler returns them.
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
    // a failed request keeps the cursor so it can be retried
    st = feed(st, act('HISTORY_PAGE_REQUESTED', {}), act('HISTORY_PAGE_FAILED', {}));
    expect(ss(st).history).toMatchObject({ loading: false, cursor: cursor(50) });
    // the older page goes in front and its ids do not collide with what is already on screen
    st = feed(st, page([said('u1', 'older'), replied('a1', 'reply older')]));
    expect(userTexts(st)).toEqual(['older', 'newer']);
    expect(ss(st).history).toMatchObject({ hasMore: false, cursor: null });
    const turnIds = ss(st).timeline.filter((e) => e.kind === 'assistant-turn').map((e: any) => e.turnId);
    expect(new Set(turnIds).size).toBe(2);
    for (const id of turnIds) expect(ss(st).assistantTurns.has(id)).toBe(true);
    // the snapshot a phone receives keeps the paging state; an older host's snapshot has none
    const round = deserializeChatState(serializeChatState(st));
    expect(ss(round).history).toEqual(ss(st).history);
    const legacy = serializeChatState(st);
    delete (legacy.sessions[0][1] as any).history;
    expect(ss(deserializeChatState(legacy)).history).toEqual({ cursor: null, hasMore: false, loading: false });
    // a request for another session changes nothing
    expect(chatReducer(st, { type: 'HISTORY_PAGE_REQUESTED', sessionId: 'nope' })).toBe(st);
  });

  it('a page that overlaps what the live stream already delivered adds nothing twice', () => {
    let st = from(heard('u1', 'run it', 1), say('a1', 'a reply', 2), toolUse('t1', 'Bash', { command: 'sleep 10' }, { uuid: 'use-1' }));
    st = feed(st, page([said('u0', 'earlier'), replied('a0', 'done'), said('u1', 'run it'), replied('a1', 'a reply'), ev('tool-use', 'use-1', { toolUseId: 't1', toolName: 'Bash', toolInput: { command: 'sleep 10' } }, 3)]));
    expect(userTexts(st)).toEqual(['earlier', 'run it']);
    expect(ss(st).timeline.filter((e) => e.kind === 'assistant-turn')).toHaveLength(2);   // the old reply and the live one
    expect([...ss(st).toolGroups.values()].filter((g) => g.toolIds.includes('t1'))).toHaveLength(1);   // tool cards dedup by tool id, not line id
    expect(tool(st, 't1').status).toBe('running');
  });

  it('folds each page\'s usage into the session total, adding older pages to it', () => {
    const turn = (uuid: string, out: number) => ended(uuid, { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: out, cacheReadTokens: 0, cacheCreationTokens: 0 } });
    let st = from(page([said('u1', 'hi'), replied('a1', 'yo'), turn('t1', 40)], { cursor: cursor(5, 9), hasMore: true }));
    expect(ss(st).totals.outputTokens).toBe(40);
    st = feed(st, page([said('u0', 'older'), replied('a0', 'older reply'), turn('t0', 25)]));
    expect(ss(st).totals.outputTokens).toBe(65);
  });

  it('keeps a page that arrives before its chat exists, and leaves other chats alone', () => {
    const early = chatReducer(new Map(), { type: 'HISTORY_PAGE_LOADED', sessionId: S, events: [said('p1', 'hi'), replied('p2', 'Hi! What can I help with?')], cursor: null, hasMore: false } as ChatAction);
    expect(userTexts(early)).toEqual(['hi']);
    expect(users(feed(early, act('SESSION_INIT', {})))).toHaveLength(1);   // the init that follows keeps the loaded history
    const other: ChatState = new Map([['other', createSessionChatState()]]);
    const out = chatReducer(other, { type: 'HISTORY_PAGE_LOADED', sessionId: 'early', events: [], cursor: null, hasMore: false } as ChatAction);
    expect(out.has('early')).toBe(true);
    expect(out.get('other')).toBe(other.get('other'));
  });

  it('drops the bare /compact echo from replayed history, keeping the answer around it', () => {
    const st = from(page([said('h1', 'first question'), said('h2', '/compact'), replied('h3', 'an answer'), said('h4', 'second question')]));
    expect(userTexts(st)).toEqual(['first question', 'second question']);
    expect(ss(st).timeline.filter((e) => e.kind === 'assistant-turn')).toHaveLength(1);
  });
});

describe('tools left running by a chat that was closed mid-turn', () => {
  it('fail on reopen without ending a newer live turn, leaving the chat idle', () => {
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
    // only the named pre-resume tools fail when new calls share the page; an inherited live tool is not touched
    const mixed = from(page([ranTool('old'), ranTool('new')], { reconcileInterruptedToolIds: ['old'] }));
    expect([tool(mixed, 'old').status, tool(mixed, 'new').status]).toEqual(['failed', 'running']);
    expect(tool(from(page([ranTool('live')])), 'live').status).toBe('running');
  });
});

describe('a retry that discarded part of a reply, when the chat is reopened', () => {
  const drop = (uuid: string, partIds: string[]) => ev('assistant-thinking', uuid, { dropPart: { partIds } }, 3);
  const load = (events: TranscriptEvent[], base: ChatState = start()) => feed(base, page(events));
  const shown = (st: ChatState) => turns(st).flatMap((t) => t.segments.map((g) => (g.type === 'text' ? g.content : `<${g.type}>`)));

  it('removes the half-answer the same page already drew, only the trailing run, and tolerates a marker whose target is on an older page', () => {
    expect(shown(load([said('u1', 'hi'), replied('a1', 'HALF-ANSWER', 'text-0'), drop('d1', ['text-0']), replied('a2', 'REPLACEMENT', 'text-0'), ended('t1')]))).toEqual(['REPLACEMENT']);
    // an earlier finished step that reused the part id survives
    expect(shown(load([said('u1', 'hi'), replied('a1', 'FINISHED', 'text-0'), ranTool('t'), replied('a2', 'HALF-ANSWER', 'text-0'), drop('d1', ['text-0']), replied('a3', 'REPLACEMENT', 'text-0'), ended('t1')]))).toEqual(['FINISHED', '<tool-group>', 'REPLACEMENT']);
    // a page cut mid-turn: the marker finds nothing to drop and must not throw or erase anything
    expect(shown(load([drop('d1', ['text-0']), replied('a2', 'REPLACEMENT', 'text-0'), ended('t1')]))).toEqual(['REPLACEMENT']);
  });

  it('is idempotent on replay and leaves a live open turn alone', () => {
    const events = [said('u1', 'hi'), replied('a1', 'HALF-ANSWER', 'text-0'), drop('d1', ['text-0']), replied('a2', 'REPLACEMENT', 'text-0'), ended('t1')];
    const once = load(events);
    const twice = feed(load(events, once), act('NATIVE_PARTS_DROPPED', { partIds: ['text-0'] }));
    expect(shown(once)).toEqual(['REPLACEMENT']);
    expect(shown(twice)).toContain('REPLACEMENT');
    expect(shown(twice)).not.toContain('HALF-ANSWER');
    const live = from(heard('lu', 'now', 9), say('la', 'LIVE-PARTIAL', 9, { partId: 'text-0' }));
    const merged = load(events, live);
    expect(shown(merged)).toContain('LIVE-PARTIAL');
    expect(shown(merged)).toContain('REPLACEMENT');
    expect(shown(merged)).not.toContain('HALF-ANSWER');
  });

  describe('end to end from the saved file', () => {
    let root = '';
    afterEach(() => { if (root) fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }); });
    it('a reopened conversation does not show the discarded half-answer', async () => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-dropdisk-'));
      const store = new SessionStore(new NativeHome(root));
      const header: NativeSessionHeader = { v: 1, sessionId: S, harnessId: 'chat', binding: { providerId: 'openrouter', modelId: 'm' }, cwd: root, createdAt: 1 };
      await store.create(header);
      // a reasoning part forces the half-answer onto disk before the marker arrives
      for (const e of [said('u1', 'hi'), replied('a1', 'HALF-ANSWER-TO-BE-DISCARDED', 'text-0'), ev('assistant-thinking', 'r1', { text: 'hmm', partId: 'reasoning-0' }, 2),
        drop('d1', ['text-0', 'reasoning-0']), replied('a2', 'REPLACEMENT', 'text-0'), ended('t1')]) await store.append(root, e);
      const saved = await readTranscriptPage({ jsonlPath: store.transcriptPath(S, root), sessionId: S, endOffset: null, format: 'native' });
      expect(shown(load(saved.events))).toEqual(['REPLACEMENT']);
    });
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

  it('marks it too when the new message was typed first, leaves finished replies alone, and ignores a Stop before the next reply', () => {
    let st = feed(reopened(cutOff), send(NEW, 5000));
    st = live(st, [hiddenContinue, placeholder, newPrompt]);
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
    const compact = pageEventToActions(pe('compact-summary', { summary: 'they discussed X', contextUsedAfter: 12_000, usage: usage(40_000, 0.1) }, 'cs-1'));
    expect(compact.map((a) => a.type)).toEqual(['NATIVE_HISTORY_REWRITTEN', 'COMPACTION_COMPLETE']);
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
    st = feed(st, act('HISTORY_PAGE_LOADED', { cursor: null, hasMore: false, events: [
      { type: 'compact-summary', sessionId: S, uuid: 'older-compact', timestamp: 1, data: { summary: 's', contextUsedAfter: 4_000 } },
      { type: 'subagent-usage', sessionId: S, uuid: 'older-spec', timestamp: 2, data: { usage: usage(700, 0.01), parentAgentToolUseId: 't', agentId: 'a' } }] }));
    expect(ss(st).contextUsedOverride).toBeNull();
    expect(ss(st).totals).toMatchObject({ inputTokens: 60_700, specialistRuns: 1 });
  });
});

describe('native heartbeat forwarding is shared by both windows', () => {
  const beatEv = (data: DataOf<'assistant-thinking'>) => mkEv('assistant-thinking', data, { sessionId: 's', uuid: 'u', timestamp: 1 });
  const WINDOWS = { 'main window': { live: true, compactionPending: false, fallbackContextTokens: 5 }, 'buddy window': { live: true, compactionPending: false, fallbackContextTokens: null } };
  it.each(Object.entries(WINDOWS))('%s forwards stallWarning, stalled, and dropPart ahead of the heartbeat', (_name, opts) => {
    const stallWarning = { retryInMs: 5, willRetry: true };
    expect(eventToAction(beatEv({ stallWarning }), opts)).toContainEqual(expect.objectContaining({ type: 'TRANSCRIPT_THINKING_HEARTBEAT', stallWarning }));
    expect(eventToAction(beatEv({ stalled: true }), opts)).toContainEqual(expect.objectContaining({ type: 'TRANSCRIPT_THINKING_HEARTBEAT', stalled: true }));
    expect(eventToAction(beatEv({ dropPart: { partIds: ['p'] } }), opts).map((a) => a.type)).toEqual(['NATIVE_PARTS_DROPPED', 'TRANSCRIPT_THINKING_HEARTBEAT']);
  });
  it('a history page forwards dropPart and drops the live-only heartbeat', () => {
    expect(eventToAction(beatEv({ dropPart: { partIds: ['p'] } }), { live: false }).map((a) => a.type)).toEqual(['NATIVE_PARTS_DROPPED']);
  });
});
