// The chat-log watcher: reads Claude Code's saved chat log (a .jsonl file that only ever grows) line by line and turns
// each line into the events the chat draws. Two halves, both through the real code:
//  - parseTranscriptLine: what one line of the log means (pure; tables of line -> events).
//  - TranscriptWatcher: following a log as it grows on a real temp folder (live tailing, split lines, rewrites,
//    big bursts, helper-agent logs, and when the safety-net poll runs).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import { EventEmitter } from 'events';
import os from 'os';
import path from 'path';
import { parseTranscriptLine, emptyTurnUsageTally, TranscriptWatcher } from '../src/main/transcript-watcher';
import { ccProjectSlug } from '../src/main/slug-encoding';
import { looseData, type TranscriptEvent } from '../src/shared/types';

// WHY: a file with no setConfig inherits the 5s default test timeout, which would cut every 15s waitFor short.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const SID = 'desktop-1';
const json = (o: object) => JSON.stringify(o);

// --- line builders (what Claude Code writes) --------------------------------------------------------------------
const assistant = (content: unknown, extra: Record<string, unknown> = {}, msg: Record<string, unknown> = {}) =>
  ({ type: 'assistant', uuid: 'a1', message: { role: 'assistant', content, stop_reason: null, ...msg }, ...extra });
const user = (content: unknown, extra: Record<string, unknown> = {}) =>
  ({ type: 'user', uuid: 'u1', message: { role: 'user', content }, ...extra });
const prompted = (content: unknown, extra: Record<string, unknown> = {}) => user(content, { promptId: 'p1', ...extra });
const text = (t: string) => [{ type: 'text', text: t }];
const toolResult = (content: unknown, extra: Record<string, unknown> = {}) =>
  user([{ type: 'tool_result', tool_use_id: 'toolu_1', content }], extra);
const cmd = (name: string, args = '') =>
  `<command-name>${name}</command-name>\n  <command-message>x</command-message>\n  <command-args>${args}</command-args>`;
const stdout = (s: string) => `<local-command-stdout>${s}</local-command-stdout>`;
const ESC = String.fromCharCode(27);
const bridge = { kind: 'plugin', name: 'youcoded-control-bridge' };
const queued = (prompt: string, commandMode: string, origin?: unknown) => ({
  type: 'attachment', uuid: 'q1',
  attachment: { type: 'queued_command', prompt, commandMode, ...(origin === undefined ? {} : { origin }) },
});
const parse = (line: object | string, sid = SID) => parseTranscriptLine(typeof line === 'string' ? line : json(line), sid);

describe('reading one line of the chat log', () => {
  it('turns each kind of line into the events the chat shows, and hides what the chat must not show', () => {
    const ts = '2026-08-25T10:00:00.000Z';
    const summary = 'Summary:\n1. Primary Request: do the thing';
    const placeholder = (content: unknown = text('No response requested.'), extra: Record<string, unknown> = {}, model = '<synthetic>') =>
      assistant(content, { uuid: 'ph', ...extra }, { model, stop_reason: null });
    const modelTagged = (content: unknown) =>
      assistant(content, { uuid: 'mt' }, { model: 'claude-opus-5-5', stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 7 } });
    // [what the line is, the line, the events it must give (data compared exactly where given)]
    const rows: Array<[string, object | string, object[]]> = [
      ['assistant text', assistant(text('Hello')), [{ type: 'assistant-text', sessionId: SID, uuid: 'a1', data: { text: 'Hello' } }]],
      ['assistant text names its model', assistant(text('Hi'), {}, { model: 'claude-opus-5' }), [{ type: 'assistant-text', data: { text: 'Hi', model: 'claude-opus-5' } }]],
      ['assistant plain-string content', assistant('plain words'), [{ type: 'assistant-text', data: { text: 'plain words' } }]],
      ['assistant text that is only system tags', assistant(text('<system-reminder>x</system-reminder>')), []],
      ['tool call', assistant([{ type: 'tool_use', id: 'toolu_abc', name: 'Read', input: { file_path: '/a' } }]),
        [{ type: 'tool-use', data: { toolUseId: 'toolu_abc', toolName: 'Read', toolInput: { file_path: '/a' } } }]],
      ['thinking heartbeat, then text', assistant([{ type: 'thinking', thinking: 'hmm' }, ...text('Answer')]),
        [{ type: 'assistant-thinking' }, { type: 'assistant-text', data: { text: 'Answer' } }]],
      ['text then end_turn', assistant(text('Done.'), {}, { stop_reason: 'end_turn' }),
        [{ type: 'assistant-text' }, { type: 'turn-complete', data: { stopReason: 'end_turn' } }]],
      ['a tool_use stop is not the end of the turn', assistant(text('x'), {}, { stop_reason: 'tool_use' }), [{ type: 'assistant-text' }]],
      ['turn end carries model, request id and the whole-prompt usage', assistant(text('cut'), { requestId: 'req_abc' },
        { model: 'claude-opus-4-7', stop_reason: 'max_tokens', usage: { input_tokens: 10, output_tokens: 4096, cache_read_input_tokens: 5, cache_creation_input_tokens: 2 } }),
        [{ type: 'assistant-text' }, { type: 'turn-complete', data: {
          stopReason: 'max_tokens', model: 'claude-opus-4-7', anthropicRequestId: 'req_abc',
          usage: { inputTokens: 17, outputTokens: 4096, cacheReadTokens: 5, cacheCreationTokens: 2 } } }]],
      ['tool result with no timestamp is never "fresh"', toolResult('file contents'),
        [{ type: 'tool-result', data: { toolUseId: 'toolu_1', toolResult: 'file contents', isError: false, recordedAt: 0 } }]],
      ['tool result carries its own recorded time', toolResult('ok', { timestamp: ts }), [{ type: 'tool-result', data: { recordedAt: Date.parse(ts) } }]],
      ['tool result error flag', user([{ type: 'tool_result', tool_use_id: 't', content: 'bad', is_error: true }]), [{ type: 'tool-result', data: { isError: true } }]],
      ['tool result text blocks are joined by a newline', toolResult([{ type: 'text', text: 'one' }, { type: 'text', text: 'two' }]), [{ type: 'tool-result', data: { toolResult: 'one\ntwo' } }]],
      ['a typed prompt', prompted('Fix the bug'), [{ type: 'user-message', sessionId: SID, data: { text: 'Fix the bug' } }]],
      ['"interrupted" notice', prompted([{ type: 'text', text: '[Request interrupted by user]' }]), [{ type: 'user-interrupt', sessionId: SID, data: { kind: 'plain' } }]],
      ['"interrupted for tool use" notice', prompted([{ type: 'text', text: '[Request interrupted by user for tool use]' }]), [{ type: 'user-interrupt', data: { kind: 'tool-use' } }]],
      ['interrupt words inside a longer prompt are just a prompt', prompted('hey, [Request interrupted by user] btw'), [{ type: 'user-message' }]],
      ['a compact summary', user(summary, { isCompactSummary: true, timestamp: ts }),
        [{ type: 'compact-summary', sessionId: SID, timestamp: Date.parse(ts), data: { summary, sourceTimestamp: Date.parse(ts) } }]],
      ['an empty compact summary has no summary field', user('', { isCompactSummary: true }), [{ type: 'compact-summary', data: { sourceTimestamp: 0 } }]],
      ['the dimmed echo of a command stays hidden', prompted(stdout(`${ESC}[2mCompacted (ctrl+o to see full summary)${ESC}[22m`)), []],
      ['command error output stays hidden', prompted('<local-command-stderr>boom</local-command-stderr>'), []],
      ['injected meta content stays hidden', prompted('CLAUDE.md contents', { isMeta: true }), []],
      ['a user line with no promptId is not a prompt', user('automatic content'), []],
      ['a line with no message', { type: 'user', uuid: 'u' }, []],
      ['a file-history snapshot', { type: 'file-history-snapshot', uuid: 'u', files: ['/a'] }, []],
      ['text that is not JSON', 'not json at all{{{', []],
      // Claude Code's own error replies carry a label the sign-in card reads; the words are never matched.
      ['an error reply keeps its label', assistant(text('Login expired'), { error: 'authentication_failed', isApiErrorMessage: true }, { model: '<synthetic>' }),
        [{ type: 'assistant-text', data: { text: 'Login expired', model: '<synthetic>', apiError: 'authentication_failed' } }]],
      ['the same reply without the marker has no label', assistant(text('Login expired'), { error: 'authentication_failed' }, { model: '<synthetic>' }),
        [{ type: 'assistant-text', data: { text: 'Login expired', model: '<synthetic>' } }]],
      // The resume placeholder: nobody wrote it, so it reads as "the last turn was cut off".
      ['resume placeholder is an interrupt', placeholder(), [{ type: 'user-interrupt', uuid: 'ph', data: { kind: 'plain' } }]],
      ['resume placeholder as a plain string', placeholder('No response requested.'), [{ type: 'user-interrupt' }]],
      ['placeholder words plus more stay visible', placeholder(text('No response requested. More to say.')), [{ type: 'assistant-text' }]],
      ['another synthetic reply stays visible', placeholder(text('Rebooting now')), [{ type: 'assistant-text' }]],
      ['an API error with the placeholder words stays visible', placeholder(text('No response requested.'), { isApiErrorMessage: true, error: 'server_error' }), [{ type: 'assistant-text' }]],
      // WHY: after a background helper reports back, Claude Code writes the same words tagged with the REAL model. Its
      // terminal shows nothing, so the chat shows nothing too, but the turn must still end and count its tokens
      // (and nothing was cut off, so no interrupt). One extra word, or a tool call, keeps the reply visible.
      ['a real model saying only the placeholder words is hidden, yet still ends the turn with its usage', modelTagged(text('No response requested.')),
        [{ type: 'turn-complete', data: { stopReason: 'end_turn', usage: { outputTokens: 7 } } }]],
      ['a real model saying more than the placeholder words stays visible', modelTagged(text('No response requested. But the build failed.')),
        [{ type: 'assistant-text' }, { type: 'turn-complete' }]],
      ['a real model saying the placeholder words and calling a tool stays visible',
        modelTagged([...text('No response requested.'), { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }]),
        [{ type: 'assistant-text' }, { type: 'tool-use' }, { type: 'turn-complete' }]],
      // The app's own control bridge types commands for the person; only its extra rows are hidden.
      ['bridge /model command draws nothing', prompted(cmd('/model', 'sonnet'), { origin: bridge, promptId: undefined }), []],
      ['bridge extra /compact row is hidden', prompted('/compact keep details', { origin: bridge }), []],
      ['bridge /compact typed as the user is kept', prompted('/compact keep details', { origin: { ...bridge, asUser: true } }), [{ type: 'user-message', data: { text: '/compact keep details' } }]],
      ['another plugin /compact row is kept', prompted('/compact keep details', { origin: { kind: 'plugin', name: 'someone-else' } }), [{ type: 'user-message' }]],
    ];
    for (const [what, line, expected] of rows) {
      const events = parse(line);
      expect(events.map((e) => e.type), what).toEqual(expected.map((e: any) => e.type));
      expected.forEach((e, i) => expect(events[i], what).toMatchObject(e));
    }
    // Fields that must be ABSENT (toMatchObject cannot say so): no label without the marker, no summary when empty.
    expect(looseData(parse(assistant(text('x'), { error: 'e' }, { model: '<synthetic>' }))[0])).not.toHaveProperty('apiError');
    expect(parse(user('', { isCompactSummary: true }))[0].data).toEqual({ sourceTimestamp: 0 });
  });

  it('shows what a person typed or ran as a message, and quietly handles queued, command and model-switch lines', () => {
    const wire = 'Read this entire file: "/p/notes.md"\nUse Read before answering; read large text in chunks if needed. If a file is unavailable or cannot be read, say so. Do not assume the file contents were supplied automatically.\n\nCompare "/p/notes.md"\n\nAttached: "/q/shot.png"';
    const typed = (t: string, extra?: object) => [{ type: 'user-message', uuid: 'u1', data: { text: t, ...extra } }];
    const slash = (t: string) => typed(t, { slashCommand: true });
    const switchTo = (model: string) => [{ type: 'model-switch', uuid: 'u1', data: { model } }];
    const rows: Array<[string, object, object[]]> = [
      ['a message typed while Claude works', queued('second', 'prompt', { kind: 'human' }), [{ type: 'user-message', uuid: 'q1', data: { text: 'second' } }]],
      ['a queued message with no origin is read as typed', queued('second', 'prompt'), [{ type: 'user-message', data: { text: 'second' } }]],
      ['a queue send shows what was typed, files as chips, no read instruction', queued(wire, 'prompt', { kind: 'human' }),
        [{ type: 'user-message', data: { text: 'Compare "/p/notes.md"', attachedFiles: ['/q/shot.png'] } }]],
      ['an ordinary prompt shows its attached files too', prompted('what is this\n\nAttached: "/q/shot.png"'), typed('what is this', { attachedFiles: ['/q/shot.png'] })],
      ['a queued background-task notice stays hidden', queued('<task-notification><task-id>b1</task-id></task-notification>', 'task-notification'), []],
      ['a message another Claude session sent in is not the person\'s', queued('Heads-up', 'prompt', { kind: 'peer', from: 'uds:/run/x.sock' }), []],
      ['a slash command', prompted(cmd('/reload-plugins')), slash('/reload-plugins')],
      ['a slash command keeps its arguments', prompted(cmd('/compact', 'prepare the plan.')), slash('/compact prepare the plan.')],
      ['/model naming a known model draws nothing', prompted(cmd('/model', 'opus[1m]')), []],
      ['/model naming a full model id draws nothing', prompted(cmd('/model', 'claude-haiku-5-5')), []],
      ['/model with no argument draws nothing', prompted(cmd('/model')), []],
      ['/model naming an unknown model stays the plain command', prompted(cmd('/model', 'gpt-weird')), slash('/model gpt-weird')],
      ['a declined switch draws nothing', prompted(stdout('Kept model as `Opus 5.5 (1M context)`')), []],
      ['switch reply (bold, long form)', prompted(stdout(`Set model to ${ESC}[1mOpus 5 (1M context)${ESC}[22m and saved as your default for new sessions`)), switchTo('opus[1m]')],
      ['switch reply (backticks)', prompted(stdout('Set model to `Sonnet 5.5` and saved as your default for new sessions')), switchTo('sonnet')],
      ['switch reply (short)', prompted(stdout(`Set model to ${ESC}[1mHaiku 4.5${ESC}[22m`)), switchTo('haiku')],
      ['switch reply (trailing note)', prompted(stdout('Set model to Fable 5 and saved as your default for new sessions · Draws from usage')), switchTo('fable')],
      ['switch reply naming an unknown model keeps its name', prompted(stdout('Set model to Mystery 9')), switchTo('Mystery 9')],
      ['unknown model name stops at "and saved"', prompted(stdout('Set model to Mystery 9 and saved as your default')), switchTo('Mystery 9')],
      ['unknown model name stops at the trailing note', prompted(stdout('Set model to Mystery 9 · Draws from usage')), switchTo('Mystery 9')],
      ['unknown model name loses bold codes', prompted(stdout(`Set model to ${ESC}[1mMystery 9${ESC}[22m`)), switchTo('Mystery 9')],
      ['unknown model name loses backticks', prompted(stdout('Set model to `Mystery 9`')), switchTo('Mystery 9')],
    ];
    for (const [what, line, expected] of rows) {
      const events = parse(line);
      expect(events.map((e) => e.type), what).toEqual(expected.map((e: any) => e.type));
      expected.forEach((e, i) => expect(events[i], what).toMatchObject(e));
    }
    expect(parse(queued('second', 'prompt'))[0].data).toEqual({ text: 'second' }); // no empty file list
  });

  it('adds up a whole turn\'s requests, restarts for the next turn, and skips a prompt Claude Code wrote twice', () => {
    const line = (uuid: string, stop: string, usage: object | null) =>
      json(assistant(text('working'), { uuid }, { model: 'claude-opus-5', stop_reason: stop, ...(usage ? { usage } : {}) }));
    const req = (input: number, output: number, read = 0, create = 0) =>
      ({ input_tokens: input, output_tokens: output, cache_read_input_tokens: read, cache_creation_input_tokens: create });
    const usageOf = (events: ReturnType<typeof parseTranscriptLine>) => events.find((e) => e.type === 'turn-complete')?.data.usage;
    const tally = emptyTurnUsageTally();
    parseTranscriptLine(line('a1', 'tool_use', req(10, 100, 1_000, 50)), 's', tally);
    parseTranscriptLine(line('a2', 'tool_use', req(10, 200, 2_000)), 's', tally);
    // Each request's WHOLE prompt (raw + read + created) is added; output is the whole turn's, not the last request's.
    expect(usageOf(parseTranscriptLine(line('a3', 'end_turn', req(10, 300, 3_000)), 's', tally))).toEqual(
      { inputTokens: 6_080, outputTokens: 600, cacheReadTokens: 6_000, cacheCreationTokens: 50 });
    // The next turn starts from zero.
    expect(usageOf(parseTranscriptLine(line('b1', 'end_turn', req(0, 7, 70)), 's', tally))).toEqual(
      { inputTokens: 70, outputTokens: 7, cacheReadTokens: 70, cacheCreationTokens: 0 });
    // A closing line with no usage still reports the earlier measured requests...
    parseTranscriptLine(line('c1', 'tool_use', req(0, 500, 9_000)), 's', tally);
    expect(usageOf(parseTranscriptLine(line('c2', 'end_turn', null), 's', tally))).toEqual(
      { inputTokens: 9_000, outputTokens: 500, cacheReadTokens: 9_000, cacheCreationTokens: 0 });
    // ...and a turn that measured nothing has no usage at all.
    expect(usageOf(parseTranscriptLine(line('d1', 'end_turn', null), 's', tally))).toBeUndefined();

    // Claude Code once wrote the same typed prompt twice (same parent, same words): one bubble. The same words typed
    // again later follow a different entry and stay.
    const typed = (uuid: string, parent: string) => json({ ...prompted('wyd', { uuid, parentUuid: parent }) });
    const shown = (lines: string[]) => {
      const t = emptyTurnUsageTally();
      return lines.flatMap((l) => parseTranscriptLine(l, 'desk', t)).filter((e) => e.type === 'user-message').length;
    };
    expect(shown([typed('a', 'root'), typed('b', 'root')])).toBe(1);
    expect(shown([typed('a', 'root'), typed('b', 'a')])).toBe(2);
  });

  // WHY: Claude Code precomputes a compaction summary in the background, so the summary line carries a time minutes
  // BEFORE the compaction. The boundary line written just ahead of it holds the real time; without it the summary looked
  // older than the /compact itself and the app later reported a compaction that "may have failed".
  it('dates a compaction summary by the boundary line before it when that is later, and uses each boundary only once', () => {
    const at = (iso: string) => Date.parse(iso);
    const boundary = (iso: string) => json({ type: 'system', subtype: 'compact_boundary', uuid: 'b', timestamp: iso });
    const summary = (uuid: string, iso: string) => json(user('S', { isCompactSummary: true, uuid, timestamp: iso }));
    const tally = emptyTurnUsageTally();
    expect(parseTranscriptLine(boundary('2026-12-11T10:12:54.000Z'), SID, tally)).toEqual([]); // the boundary itself draws nothing
    const [first] = parseTranscriptLine(summary('s1', '2026-12-11T10:06:32.000Z'), SID, tally);
    expect(first).toMatchObject({ timestamp: at('2026-12-11T10:12:54.000Z'), data: { sourceTimestamp: at('2026-12-11T10:12:54.000Z') } });
    // The boundary belonged to one summary: a later one with no boundary of its own keeps its own time.
    const [second] = parseTranscriptLine(summary('s2', '2026-12-11T09:00:00.000Z'), SID, tally);
    expect(second).toMatchObject({ data: { sourceTimestamp: at('2026-12-11T09:00:00.000Z') } });
    // A summary written after its boundary keeps its own (later) time.
    const t2 = emptyTurnUsageTally();
    parseTranscriptLine(boundary('2026-12-11T10:00:00.000Z'), SID, t2);
    const [late] = parseTranscriptLine(summary('s3', '2026-12-11T10:01:30.000Z'), SID, t2);
    expect(late).toMatchObject({ data: { sourceTimestamp: at('2026-12-11T10:01:30.000Z') } });
  });

  describe('a reply written as several lines', () => {
    const req = (input: number, output: number, read = 0, create = 0) =>
      ({ input_tokens: input, output_tokens: output, cache_read_input_tokens: read, cache_creation_input_tokens: create });
    const BLOCKS: Record<string, object> = {
      text: { type: 'text', text: 'hi' }, thinking: { type: 'thinking', thinking: 'hm' },
      redacted_thinking: { type: 'redacted_thinking', data: 'x' }, tool_use: { type: 'tool_use', id: 't', name: 'Bash', input: {} },
    };
    const block = (uuid: string, id: string, kind: string, stop: string, usage = req(10, 100, 1_000)) =>
      json(assistant([BLOCKS[kind]], { uuid }, { id, model: 'claude-opus-5', stop_reason: stop, usage }));
    const usageOf = (events: ReturnType<typeof parseTranscriptLine>) => events.find((e) => e.type === 'turn-complete')?.data.usage;

    it('counts a request once however many lines it spans', () => {
      const tally = emptyTurnUsageTally();
      parseTranscriptLine(block('f1', 'msg_1', 'thinking', 'tool_use'), SID, tally);
      parseTranscriptLine(block('f2', 'msg_1', 'text', 'tool_use'), SID, tally);
      parseTranscriptLine(block('f3', 'msg_1', 'tool_use', 'tool_use'), SID, tally);
      const events = parseTranscriptLine(block('f4', 'msg_2', 'text', 'end_turn', req(1, 2, 30, 4)), SID, tally);
      expect(usageOf(events)).toEqual({ inputTokens: 1_045, outputTokens: 102, cacheReadTokens: 1_030, cacheCreationTokens: 4 });
    });

    it.each(['thinking', 'redacted_thinking'])('a reply whose %s line ends the turn is finished once, by its text line', (kind) => {
      const tally = emptyTurnUsageTally();
      const first = parseTranscriptLine(block('g1', 'msg_1', kind, 'end_turn'), SID, tally);
      const second = parseTranscriptLine(block('g2', 'msg_1', 'text', 'end_turn'), SID, tally);
      expect(first.filter((e) => e.type === 'turn-complete')).toEqual([]);
      expect(second.filter((e) => e.type === 'turn-complete').map((e) => [e.uuid, e.data.usage!.outputTokens])).toEqual([['g2', 100]]);
    });

    it('a thinking-only reply closed by the placeholder is a finished turn, not an interrupted one', () => {
      const tally = emptyTurnUsageTally();
      parseTranscriptLine(block('i1', 'msg_1', 'thinking', 'end_turn', req(10, 50, 0)), SID, tally);
      const placeholder = json(assistant(text('No response requested.'), { uuid: 'i2', isSidechain: false }, { id: 'synth', model: '<synthetic>', stop_reason: 'stop_sequence' }));
      const events = parseTranscriptLine(placeholder, SID, tally);
      expect(events.map((e) => e.type)).toEqual(['turn-complete']);
      expect(events[0].data).toMatchObject({ stopReason: 'end_turn', model: 'claude-opus-5', usage: { inputTokens: 10, outputTokens: 50 } });
      expect(tally.outputTokens).toBe(0);
      expect(parseTranscriptLine(placeholder, SID, tally).map((e) => e.type)).toEqual(['user-interrupt']);
    });

    it.each(['refusal', 'max_tokens'])('a thinking-only line that stopped on %s still finishes the turn', (stop) => {
      const events = parseTranscriptLine(block('h1', 'msg_1', 'thinking', stop), SID, emptyTurnUsageTally());
      expect(events.map((e) => e.type)).toContain('turn-complete');
    });
  });
});

// ---------------------------------------------------------------------------------------------------------------
// Following a log as it grows
// ---------------------------------------------------------------------------------------------------------------
describe('following a chat log as it grows', () => {
  let dir: string;
  const watchers: TranscriptWatcher[] = [];
  const realPlatform = process.platform;
  const setPlatform = (p: string) => Object.defineProperty(process, 'platform', { value: p, configurable: true });

  beforeEach(() => { dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'chat-log-'))); });
  afterEach(() => {
    setPlatform(realPlatform);
    vi.restoreAllMocks();
    for (const w of watchers.splice(0)) w.stopAll();
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });

  /** A watcher (long poll by default, so only the reads a test triggers happen) plus the events it emits. */
  function rig(pollMs = 60_000) {
    const w = new TranscriptWatcher(dir, pollMs);
    watchers.push(w);
    const events: TranscriptEvent[] = [];
    w.on('transcript-event', (ev: TranscriptEvent) => events.push(ev));
    return { w, events };
  }
  /** Makes a log (null = not created yet) and starts watching it as SID. */
  function open(w: TranscriptWatcher, initial: string | null = '', name = 'log') {
    const file = path.join(dir, 'proj', `${name}.jsonl`);
    if (initial !== null) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, initial); }
    w.startWatching(SID, name, '/home/user/project', file);
    return file;
  }
  /** Appends, asks for a read, and waits until the watcher has consumed every byte (the signal that the read is done). */
  async function append(w: TranscriptWatcher, file: string, data: string | Buffer) {
    fs.appendFileSync(file, data);
    const size = fs.statSync(file).size;
    w.readNewLinesForSession(SID);
    await vi.waitFor(() => expect((w as any).sessions.get(SID).offset).toBe(size));
  }
  const textLine = (uuid: string, t: string, stop: string | null = null) => json(assistant(text(t), { uuid }, { stop_reason: stop })) + '\n';
  const promptLine = (uuid: string, t: string) => json(prompted(t, { uuid, promptId: `p-${uuid}` })) + '\n';
  const texts = (events: TranscriptEvent[]) => events.filter((e) => e.type === 'assistant-text').map((e) => looseData(e).text);
  // settle: a fixed wait is only for proving that nothing MORE arrives.
  const settle = (ms = 150) => new Promise<void>((r) => setTimeout(r, ms));

  it('starts at the end of an existing log, then delivers new lines once, in order, even if a listener throws', async () => {
    const { w, events } = rig();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const file = open(w, textLine('old-1', 'old one') + textLine('old-2', 'old two'));
    const size = fs.statSync(file).size;
    w.readNewLinesForSession(SID);
    // settle: history is the page reader's job; the tailer must not re-emit what was already there.
    await settle();
    expect(events).toHaveLength(0);
    expect(w.getStartOffset(SID)).toBe(size);

    w.on('transcript-event', (ev: TranscriptEvent) => { if (looseData(ev).text === 'boom') throw new Error('listener failed'); });
    // The same uuid written twice (Claude grows one message): its text shows once, but its end-of-turn still arrives.
    await append(w, file, textLine('new-1', 'live') + textLine('dup', 'first') + textLine('dup', 'second', 'end_turn')
      + textLine('b', 'boom') + textLine('c', 'after boom'));
    expect(texts(events)).toEqual(['live', 'first', 'boom', 'after boom']);
    expect(events.filter((e) => e.type === 'turn-complete')).toHaveLength(1);
  });

  it('waits for a half-written line, keeps a split emoji intact, and never reads one byte range twice', async () => {
    const { w, events } = rig();
    const file = open(w);
    const full = textLine('half', 'partial test');
    await append(w, file, full.slice(0, 50));
    expect(events).toHaveLength(0);
    await append(w, file, full.slice(50));
    await vi.waitFor(() => expect(texts(events)).toEqual(['partial test']));

    // A line that is complete JSON but not yet ended by a newline is still unfinished: nothing until the newline lands.
    const noNewline = textLine('nl', 'wait for newline');
    await append(w, file, textLine('nl0', 'before') + noNewline.slice(0, -1));
    expect(texts(events)).toContain('before');
    expect(texts(events)).not.toContain('wait for newline');
    await append(w, file, '\n');
    await vi.waitFor(() => expect(texts(events).filter((t) => t === 'wait for newline')).toHaveLength(1));

    const emoji = Buffer.from(promptLine('emoji', 'emoji 😀 intact'), 'utf8');
    const cut = emoji.indexOf(Buffer.from('😀')) + 2; // inside the 4-byte character
    await append(w, file, emoji.subarray(0, cut));
    await append(w, file, emoji.subarray(cut));
    const msg = events.find((e) => e.type === 'user-message')!;
    expect(msg.data.text).toBe('emoji 😀 intact');

    // Two reads asked at once must not both emit it (a user message is deliberately re-emitted on a repeated uuid,
    // so only the per-session serialization stops the double).
    fs.appendFileSync(file, promptLine('race', 'hello once'));
    w.readNewLinesForSession(SID);
    w.readNewLinesForSession(SID);
    await vi.waitFor(() => expect(events.filter((e) => looseData(e).text === 'hello once').length).toBeGreaterThanOrEqual(1));
    // settle: a racing second emit would land here.
    await settle(200);
    expect(events.filter((e) => looseData(e).text === 'hello once')).toHaveLength(1);
  });

  it('starts over when the log is rewritten shorter (/clear, /compact), and goes quiet after stopping', async () => {
    const { w, events } = rig();
    const file = open(w);
    await append(w, file, textLine('long', 'x'.repeat(300)));
    const fresh = textLine('short', 'after rewrite');
    fs.writeFileSync(file, fresh);
    w.readNewLinesForSession(SID);
    await vi.waitFor(() => expect(texts(events)).toContain('after rewrite'));

    // Watching the same session again replaces the old watch and starts from the end of the log as it now is.
    w.startWatching(SID, 'log', '/p', file);
    expect(w.getStartOffset(SID)).toBe(fs.statSync(file).size);
    // Let the new watch's own first read finish, so only the stop is what keeps the next line out.
    await vi.waitFor(() => expect((w as any).sessions.get(SID).reading).toBe(false));
    w.stopWatching(SID);
    w.stopWatching(SID); // a session that is gone is not an error
    expect(w.isPolling()).toBe(false);
    const before = events.length;
    fs.appendFileSync(file, textLine('late', 'ignored'));
    w.readNewLinesForSession(SID);
    // settle: nothing may be delivered for a stopped session.
    await settle();
    expect(events).toHaveLength(before);
  });

  it('still delivers the last lines of a read in flight when the chat ends', async () => {
    const { w, events } = rig();
    const file = open(w);
    await vi.waitFor(() => expect((w as any).sessions.get(SID).reading).toBe(false));
    fs.appendFileSync(file, textLine('last', 'last words'));
    w.readNewLinesForSession(SID);
    w.stopWatching(SID);
    await vi.waitFor(() => expect(texts(events)).toEqual(['last words']));
  });

  it('emits nothing from an old read once a new conversation is watched under the same chat', async () => {
    const { w, events } = rig();
    const file = open(w);
    await vi.waitFor(() => expect((w as any).sessions.get(SID).reading).toBe(false));
    fs.appendFileSync(file, textLine('old', 'from the old conversation'));
    w.readNewLinesForSession(SID);
    open(w, '', 'after-clear');
    // settle: the old read's lines would land here.
    await settle(200);
    expect(events).toEqual([]);
  });

  describe('a big burst', () => {
    // 300 lines of ~10 KB in ONE write (a /compact rewrite, a huge pasted result, or a log that grew while asleep).
    const big = (i: number) => json(assistant(text(`${i}:` + 'x'.repeat(10_000)), { uuid: `u${i}` })) + '\n';
    const burst = (n: number) => Array.from({ length: n }, (_, i) => big(i)).join('');

    it('is delivered completely and in order from one trigger, reading no more than the cap at a time', async () => {
      const { w, events } = rig();
      const file = open(w, null); // no file yet, so no fs.watch: only the read this test triggers can do the draining
      const sizes: number[] = [];
      const orig = Buffer.alloc.bind(Buffer);
      // Only buffers big enough to be a tail read; other code allocates small buffers all the time.
      vi.spyOn(Buffer, 'alloc').mockImplementation(((n: number, ...rest: any[]) => { if (n >= 64 * 1024) sizes.push(n); return (orig as any)(n, ...rest); }) as any);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, burst(300));
      w.readNewLinesForSession(SID);
      await vi.waitFor(() => expect(texts(events)).toHaveLength(300));
      expect(texts(events).map((t) => String(t).split(':')[0])).toEqual(Array.from({ length: 300 }, (_, i) => String(i)));
      expect(sizes.length).toBeGreaterThan(1);
      expect(Math.max(...sizes)).toBeLessThanOrEqual(1024 * 1024);
    });

    it('does not spin retrying when opening the log keeps failing', async () => {
      const { w } = rig();
      const file = open(w, null);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, burst(150)); // more than one read cap, so a wrong "rerun at once" would have a reason to
      const openSpy = vi.spyOn(fs.promises, 'open').mockRejectedValue(Object.assign(new Error('EMFILE'), { code: 'EMFILE' }));
      w.readNewLinesForSession(SID);
      await vi.waitFor(() => expect(openSpy).toHaveBeenCalled());
      // settle: a retry loop would make hundreds of opens in this time; a failed open waits for the next trigger.
      await settle(300);
      expect(openSpy.mock.calls.length).toBeLessThanOrEqual(2);
    });
  });

  it('finds a log that does not exist yet by polling, then hands over to the watch', async () => {
    setPlatform('linux');
    const { w, events } = rig(100);
    const file = open(w, null); // must not throw
    expect(w.isPolling()).toBe(true);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, textLine('poll-1', 'from polling'));
    await vi.waitFor(() => expect(texts(events)).toEqual(['from polling']));
    await vi.waitFor(() => expect(w.isPolling()).toBe(false));
  });

  it('keeps the safety-net poll only where the watch cannot be trusted, and recovers when a watch breaks', async () => {
    const fake = () => Object.assign(new EventEmitter(), { close: vi.fn() });
    const log = (name: string) => { const f = path.join(dir, `${name}.jsonl`); fs.writeFileSync(f, ''); return f; };

    // [name, platform, a watch that fails to attach?, poll expected]
    const rows: Array<[string, string, boolean, boolean]> = [
      ['linux with a working watch', 'linux', false, false], ['windows keeps the poll beside the watch', 'win32', false, true], ['no watch can be attached', 'linux', true, true],
    ];
    for (const [what, platform, failWatch, polling] of rows) {
      setPlatform(platform);
      const { w, events } = rig();
      if (failWatch) vi.spyOn(fs, 'watch').mockImplementation(() => { throw new Error('EMFILE'); });
      const file = log(what.replace(/\W/g, ''));
      w.startWatching(what, 'c', '/p', file);
      expect(w.isPolling(), what).toBe(polling);
      if (!failWatch && platform === 'linux') {
        // The watch alone delivers appended lines (after the read done at attach time has finished, or it would find the line).
        await vi.waitFor(() => expect((w as any).sessions.get(what).reading).toBe(false));
        fs.appendFileSync(file, textLine(`u-${what}`, 'via fs.watch'));
        await vi.waitFor(() => expect(texts(events)).toEqual(['via fs.watch']));
        expect(w.isPolling()).toBe(false);
      }
      // Stopping must also stop the timer (a leaked timer keeps polling forever).
      w.stopAll();
      expect(w.isPolling(), what).toBe(false);
      vi.restoreAllMocks();
    }

    // A watcher that errors is closed and the poll comes back.
    setPlatform('linux');
    const errored = fake();
    vi.spyOn(fs, 'watch').mockReturnValue(errored as any);
    const a = rig().w;
    a.startWatching('err', 'c', '/p', log('err'));
    expect(a.isPolling()).toBe(false);
    errored.emit('error', new Error('watch dropped'));
    expect(errored.close).toHaveBeenCalled();
    expect(a.isPolling()).toBe(true);
    a.stopAll();
    vi.restoreAllMocks();

    // A 'rename' (the file was replaced under the watch) re-watches by path; if that fails the poll covers the gap.
    const fakes: Array<ReturnType<typeof fake>> = [];
    const watch = vi.spyOn(fs, 'watch').mockImplementation(((_p: string, cb: (ev: string) => void) => {
      const f = fake(); f.on('change', (ev: string) => cb(ev)); fakes.push(f); return f as any;
    }) as any);
    const b = rig().w;
    b.startWatching('ren', 'c', '/p', log('ren'));
    fakes[0].emit('change', 'rename');
    expect(fakes[0].close).toHaveBeenCalled();
    expect(watch).toHaveBeenCalledTimes(2);
    expect(b.isPolling()).toBe(false);
    watch.mockImplementation(() => { throw new Error('ENOENT'); });
    fakes[1].emit('change', 'rename');
    expect(b.isPolling()).toBe(true);
  });

  describe('helper agents and where the log lives', () => {
    // [what decides the folder, claude session id, working folder the slug would come from, pass the log's own path?]
    const layouts: Array<[string, string, string, boolean]> = [
      ['the hook-supplied path wins over the working folder', 'sess-hook', 'C:/tmp/project', true],
      ['without a path the folder comes from the working folder', 'sess-slug', '/home/user/My Project, With & Punct', false],
    ];
    it.each(layouts)('a helper agent started from the log is tagged with its parent, and %s', async (_what, claudeId, cwd, withPath) => {
      const { w, events } = rig(1_000);
      const logDir = withPath ? path.join(dir, 'not a slug CC would ever produce') : path.join(dir, ccProjectSlug(cwd));
      const subDir = path.join(logDir, claudeId, 'subagents');
      fs.mkdirSync(subDir, { recursive: true });
      const parentLog = path.join(logDir, `${claudeId}.jsonl`);
      fs.writeFileSync(parentLog, '');
      fs.writeFileSync(path.join(subDir, 'agent-abc.meta.json'), json({ description: 'Find bug', agentType: 'Explore' }));
      const helperLog = path.join(subDir, 'agent-abc.jsonl');
      fs.writeFileSync(helperLog, ''); // existing helper logs are not replayed; its line arrives after, as it does live

      w.startWatching('desk-1', claudeId, cwd, withPath ? parentLog : undefined);
      fs.appendFileSync(parentLog, json(assistant([{ type: 'tool_use', id: 'toolu_P1', name: 'Agent', input: { description: 'Find bug', subagent_type: 'Explore', prompt: 'go' } }], { uuid: 'p-1' })) + '\n');
      // The helper's log is tracked (its start point fixed) before it gets its line.
      await vi.waitFor(() => expect((w as any).sessions.get('desk-1').subagentWatcher.perFile.has('abc')).toBe(true));
      fs.appendFileSync(helperLog, json(assistant([{ type: 'tool_use', id: 'toolu_S1', name: 'Read', input: { file_path: '/a' } }], { uuid: 's-1', isSidechain: true })) + '\n');
      w.readNewLinesForSession('desk-1');
      await vi.waitFor(() => expect(events.some((e) => e.type === 'tool-use' && looseData(e).toolName === 'Read')).toBe(true));

      const parent = events.find((e) => e.type === 'tool-use' && looseData(e).toolName === 'Agent')!;
      const child = events.find((e) => e.type === 'tool-use' && looseData(e).toolName === 'Read')!;
      expect(looseData(parent).parentAgentToolUseId).toBeUndefined();
      expect(looseData(child)).toMatchObject({ parentAgentToolUseId: 'toolu_P1', agentId: 'abc' });
    });
  });
});
