import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import { EventEmitter } from 'events';
import os from 'os';
import path from 'path';
import {
  parseTranscriptLine,
  emptyTurnUsageTally,
  TranscriptWatcher,
} from '../src/main/transcript-watcher';
import { ccProjectSlug } from '../src/main/slug-encoding';
import { looseData, type TranscriptEvent } from '../src/shared/types';

/** ~15 s poll ceilings as try counts at each loop's interval; they wait on a real condition. */
const POLL_TRIES_100MS = 150;


// Fixed sleep, ONLY valid before a NEGATIVE assertion or as a settle that lets a wrong extra
// event land. Before a positive one use vi.waitFor.
const wait = (ms: number) => new Promise<void>(r => setTimeout(r, ms));

// Generous ceilings — they only bound the FAILURE case; a passing assertion
// returns the moment it holds, so raising them costs nothing on green runs.
const SETTLE_MS = 5_000;   // in-process: watcher read + emit
const WATCH_MS = 15_000;   // fs.watch/stat-poll delivery of an external write

// Also raise testTimeout: the default 5 s would kill a test before a longer vi.waitFor.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

// ---------------------------------------------------------------------------
// parseTranscriptLine
// ---------------------------------------------------------------------------
describe('parseTranscriptLine', () => {
  it('passes Claude Code\'s own error label through on a reply it wrote itself (the sign-in card reads it)', () => {
    const line = (extra: object) => JSON.stringify({ type: 'assistant', uuid: 'e1', timestamp: '2026-08-23T18:34:28.811Z',
      message: { model: '<synthetic>', role: 'assistant', stop_reason: 'stop_sequence', content: [{ type: 'text', text: 'Login expired · Please run /login' }] }, ...extra });
    const flagged = parseTranscriptLine(line({ error: 'authentication_failed', isApiErrorMessage: true }), sessionId);
    expect(flagged.find((e) => e.type === 'assistant-text')?.data).toMatchObject({ apiError: 'authentication_failed' });
    // Without CC's own marker the field is absent, whatever the words say.
    const plain = parseTranscriptLine(line({}), sessionId);
    expect((plain.find((e) => e.type === 'assistant-text')?.data as any).apiError).toBeUndefined();
  });

  const sessionId = 'desktop-session-1';

  it('recognizes an app mod command envelope even without promptId', () => {
    const events = parseTranscriptLine(JSON.stringify({ type: 'user', uuid: 'mod-model', origin: { kind: 'plugin', name: 'youcoded-control-bridge' }, message: { role: 'user', content: '<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args>sonnet</command-args>' } }), sessionId);
    // A /model command line draws nothing itself; the "Set model to" reply after it draws the divider.
    expect(events).toEqual([]);
  });

  it('drops only the bridge command\'s extra compact row, not actual user text or other plugins', () => {
    const row = { type: 'user', uuid: 'extra', promptId: 'p', origin: { kind: 'plugin', name: 'youcoded-control-bridge' }, message: { role: 'user', content: '/compact preserve details' } };
    expect(parseTranscriptLine(JSON.stringify(row), sessionId)).toEqual([]);
    expect(parseTranscriptLine(JSON.stringify({ ...row, origin: { ...row.origin, asUser: true } }), sessionId)).toMatchObject([{ type: 'user-message', data: { text: '/compact preserve details' } }]);
    expect(parseTranscriptLine(JSON.stringify({ ...row, origin: { kind: 'plugin', name: 'someone-else' } }), sessionId)).toMatchObject([{ type: 'user-message', data: { text: '/compact preserve details' } }]);
    expect(parseTranscriptLine(JSON.stringify({ type: 'user', uuid: 'hidden', message: { role: 'user', content: 'still not a user prompt' } }), sessionId)).toEqual([]);
  });

  it('parses assistant text block → assistant-text event', () => {
    const line = JSON.stringify({
      type: 'assistant',
      uuid: 'uuid-1',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'Hello, world!' }],
        stop_reason: null,
      },
    });

    const events = parseTranscriptLine(line, sessionId);
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe('assistant-text');
    expect(events[0].sessionId).toBe(sessionId);
    expect(events[0].uuid).toBe('uuid-1');
    expect(looseData(events[0]).text).toBe('Hello, world!');
  });

  it('parses tool_use block → tool-use event with id, name, input', () => {
    const line = JSON.stringify({
      type: 'assistant',
      uuid: 'uuid-2',
      message: {
        role: 'assistant',
        content: [
          {
            type: 'tool_use',
            id: 'toolu_abc',
            name: 'Read',
            input: { file_path: '/tmp/test.ts' },
          },
        ],
        stop_reason: null,
      },
    });

    const events = parseTranscriptLine(line, sessionId);
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe('tool-use');
    expect(looseData(events[0]).toolUseId).toBe('toolu_abc');
    expect(looseData(events[0]).toolName).toBe('Read');
    expect(looseData(events[0]).toolInput).toEqual({ file_path: '/tmp/test.ts' });
  });

  it('parses tool_result from user message → tool-result event', () => {
    const line = JSON.stringify({
      type: 'user',
      uuid: 'uuid-3',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_abc',
            content: 'file contents here',
            is_error: false,
          },
        ],
      },
    });

    const events = parseTranscriptLine(line, sessionId);
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe('tool-result');
    expect(looseData(events[0]).toolUseId).toBe('toolu_abc');
    expect(looseData(events[0]).toolResult).toBe('file contents here');
    expect(looseData(events[0]).isError).toBe(false);
  });

  it('parses user prompt (has promptId) → user-message event', () => {
    const line = JSON.stringify({
      type: 'user',
      uuid: 'uuid-4',
      promptId: 'prompt-xyz',
      message: {
        role: 'user',
        content: 'Fix the bug in main.ts',
      },
    });

    const events = parseTranscriptLine(line, sessionId);
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe('user-message');
    expect(looseData(events[0]).text).toBe('Fix the bug in main.ts');
  });

  it('emits turn-complete for end_turn stop reason (in addition to content events)', () => {
    const line = JSON.stringify({
      type: 'assistant',
      uuid: 'uuid-5',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'Done.' }],
        stop_reason: 'end_turn',
      },
    });

    const events = parseTranscriptLine(line, sessionId);
    expect(events).toHaveLength(2);
    expect(events[0].type).toBe('assistant-text');
    expect(looseData(events[0]).text).toBe('Done.');
    expect(events[1].type).toBe('turn-complete');
    expect(looseData(events[1]).stopReason).toBe('end_turn');
  });

  it('returns [] for file-history-snapshot lines', () => {
    const line = JSON.stringify({
      type: 'file-history-snapshot',
      uuid: 'uuid-6',
      files: ['/tmp/test.ts'],
    });

    const events = parseTranscriptLine(line, sessionId);
    expect(events).toEqual([]);
  });

  it('returns [] for invalid JSON', () => {
    const events = parseTranscriptLine('not json at all{{{', sessionId);
    expect(events).toEqual([]);
  });

  it('handles mixed content blocks (text + tool_use) → multiple events', () => {
    const line = JSON.stringify({
      type: 'assistant',
      uuid: 'uuid-7',
      message: {
        role: 'assistant',
        content: [
          { type: 'text', text: 'Let me read that file.' },
          {
            type: 'tool_use',
            id: 'toolu_def',
            name: 'Read',
            input: { file_path: '/tmp/foo.ts' },
          },
        ],
        stop_reason: null,
      },
    });

    const events = parseTranscriptLine(line, sessionId);
    expect(events).toHaveLength(2);
    expect(events[0].type).toBe('assistant-text');
    expect(looseData(events[0]).text).toBe('Let me read that file.');
    expect(events[1].type).toBe('tool-use');
    expect(looseData(events[1]).toolName).toBe('Read');
  });

  it('emits assistant-thinking heartbeat alongside text for reasoning blocks', () => {
    const line = JSON.stringify({
      type: 'assistant',
      uuid: 'uuid-8',
      message: {
        role: 'assistant',
        content: [
          { type: 'thinking', thinking: 'Let me think about this...' },
          { type: 'text', text: 'Here is my answer.' },
        ],
        stop_reason: null,
      },
    });

    const events = parseTranscriptLine(line, sessionId);
    // Thinking blocks now surface as a lightweight heartbeat so the
    // attention classifier doesn't misread extended-thinking pauses as 'stuck'.
    expect(events).toHaveLength(2);
    expect(events[0].type).toBe('assistant-thinking');
    expect(events[1].type).toBe('assistant-text');
    expect(looseData(events[1]).text).toBe('Here is my answer.');
  });

  it('skips user messages without promptId (tool result wrappers)', () => {
    const line = JSON.stringify({
      type: 'user',
      uuid: 'uuid-9',
      message: {
        role: 'user',
        content: 'some automatic content',
      },
    });

    const events = parseTranscriptLine(line, sessionId);
    expect(events).toEqual([]);
  });

  it('handles tool_result with array content (extracts text blocks, joins with \\n)', () => {
    const line = JSON.stringify({
      type: 'user',
      uuid: 'uuid-10',
      message: {
        role: 'user',
        content: [
          {
            type: 'tool_result',
            tool_use_id: 'toolu_arr',
            content: [
              { type: 'text', text: 'line one' },
              { type: 'text', text: 'line two' },
            ],
            is_error: false,
          },
        ],
      },
    });

    const events = parseTranscriptLine(line, sessionId);
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe('tool-result');
    expect(looseData(events[0]).toolResult).toBe('line one\nline two');
  });

  it('returns [] for lines missing message field', () => {
    const line = JSON.stringify({
      type: 'user',
      uuid: 'uuid-11',
    });

    const events = parseTranscriptLine(line, sessionId);
    expect(events).toEqual([]);
  });

  it('emits stopReason on turn-complete for max_tokens stops', () => {
    const line = JSON.stringify({
      type: 'assistant',
      sessionId: 's1',
      uuid: 'u1',
      timestamp: '2026-04-17T00:00:00.000Z',
      requestId: 'req_abc',
      message: {
        model: 'claude-opus-4-7',
        role: 'assistant',
        content: [{ type: 'text', text: 'truncated...' }],
        stop_reason: 'max_tokens',
        usage: { input_tokens: 10, output_tokens: 4096, cache_read_input_tokens: 5, cache_creation_input_tokens: 2 },
      },
    });
    const events = parseTranscriptLine(line, 's1');
    const turnComplete = events.find((e) => e.type === 'turn-complete');
    expect(turnComplete).toBeDefined();
    expect(turnComplete!.data).toEqual({
      stopReason: 'max_tokens',
      model: 'claude-opus-4-7',
      anthropicRequestId: 'req_abc',
      // inputTokens is the WHOLE prompt now (10 raw + 5 read + 2 created = 17),
      // matching what the native runtime and the Claude Code statusline both
      // mean by it. See the TurnUsageTally comment in transcript-watcher.ts.
      usage: { inputTokens: 17, outputTokens: 4096, cacheReadTokens: 5, cacheCreationTokens: 2 },
    });
  });
});

// ---------------------------------------------------------------------------
// TranscriptWatcher
// ---------------------------------------------------------------------------
describe('TranscriptWatcher', () => {
  let watcher: TranscriptWatcher;
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-test-'));
    // Short poll interval so the "falls back to polling" test still passes
    // within ~1s. Production default is 2000ms.
    watcher = new TranscriptWatcher(tmpDir, 500);
  });

  afterEach(() => {
    watcher.stopAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('emits transcript-event when lines are appended to the file', async () => {
    const desktopSessionId = 'desktop-1';
    const claudeSessionId = 'claude-session-abc';
    const cwd = 'C:\\Users\\alice';

    // Create the project directory and JSONL file
    const projectDir = path.join(tmpDir, 'proj');
    fs.mkdirSync(projectDir, { recursive: true });
    const jsonlPath = path.join(projectDir, `${claudeSessionId}.jsonl`);
    fs.writeFileSync(jsonlPath, '');

    const events: TranscriptEvent[] = [];
    watcher.on('transcript-event', (ev: TranscriptEvent) => events.push(ev));

    watcher.startWatching(desktopSessionId, claudeSessionId, cwd, jsonlPath);

    // Append a line
    const line = JSON.stringify({
      type: 'assistant',
      uuid: 'uuid-watch-1',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'Hello from watcher' }],
        stop_reason: null,
      },
    });
    fs.appendFileSync(jsonlPath, line + '\n');

    // Wait for fs.watch or polling to pick up the change.
    // readNewLinesForSession triggers an async read, so retry
    // until events arrive or timeout.
    for (let i = 0; i < POLL_TRIES_100MS; i++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
      watcher.readNewLinesForSession(desktopSessionId);
      await new Promise((resolve) => setTimeout(resolve, 50));
      if (events.length > 0) break;
    }

    expect(events.length).toBeGreaterThanOrEqual(1);
    expect(events[0].type).toBe('assistant-text');
    expect(looseData(events[0]).text).toBe('Hello from watcher');
  });

  it('startWatching on an existing file starts at EOF and emits nothing for old content', async () => {
    // History is the page reader's job (transcript-page.ts); the tailer must not start at byte 0
    // and re-emit the whole file.
    const desktopSessionId = 'desktop-eof';
    const claudeSessionId = 'claude-session-eof';
    const cwd = 'C:\\Users\\alice';
    const projectDir = path.join(tmpDir, 'proj-eof');
    fs.mkdirSync(projectDir, { recursive: true });
    const jsonlPath = path.join(projectDir, `${claudeSessionId}.jsonl`);

    const makeLine = (uuid: string, text: string) => JSON.stringify({
      type: 'assistant', uuid,
      message: { role: 'assistant', content: [{ type: 'text', text }], stop_reason: null },
    });
    fs.writeFileSync(jsonlPath, makeLine('old-1', 'old one') + '\n' + makeLine('old-2', 'old two') + '\n');
    const startSize = fs.statSync(jsonlPath).size;

    const events: TranscriptEvent[] = [];
    watcher.on('transcript-event', (ev: TranscriptEvent) => events.push(ev));
    watcher.startWatching(desktopSessionId, claudeSessionId, cwd, jsonlPath);

    // Negative assertion. A small fixed count, NOT a poll ceiling: there is no break, so every
    // iteration is paid on every run.
    for (let i = 0; i < 5; i++) {
      await new Promise((r) => setTimeout(r, 50));
      watcher.readNewLinesForSession(desktopSessionId);
    }
    await new Promise((r) => setTimeout(r, 100));
    expect(events).toHaveLength(0);
    expect(watcher.getStartOffset(desktopSessionId)).toBe(startSize);

    // A genuinely NEW append still streams live.
    fs.appendFileSync(jsonlPath, makeLine('new-1', 'brand new') + '\n');
    for (let i = 0; i < POLL_TRIES_100MS; i++) {
      await new Promise((r) => setTimeout(r, 100));
      watcher.readNewLinesForSession(desktopSessionId);
      await new Promise((r) => setTimeout(r, 50));
      if (events.length > 0) break;
    }
    expect(events.map((e) => looseData(e).text)).toContain('brand new');
    expect(events.map((e) => looseData(e).text)).not.toContain('old one');
  });

  it('deduplicates events by uuid', async () => {
    const desktopSessionId = 'desktop-2';
    const claudeSessionId = 'claude-session-dedup';
    const cwd = '/home/user/project';

    const projectDir = path.join(tmpDir, 'proj');
    fs.mkdirSync(projectDir, { recursive: true });
    const jsonlPath = path.join(projectDir, `${claudeSessionId}.jsonl`);

    // Write two lines with the same uuid (simulates Claude's incremental writes)
    const makeLine = (text: string) =>
      JSON.stringify({
        type: 'assistant',
        uuid: 'uuid-dup',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text }],
          stop_reason: null,
        },
      });

    fs.writeFileSync(jsonlPath, '');

    const events: TranscriptEvent[] = [];
    watcher.on('transcript-event', (ev: TranscriptEvent) => events.push(ev));

    watcher.startWatching(desktopSessionId, claudeSessionId, cwd, jsonlPath);
    // Perf cycle 2: the tailer starts at EOF, so content must be appended AFTER
    // startWatching to stream. Pre-existing content is the page reader's job.
    fs.appendFileSync(jsonlPath, makeLine('first') + '\n' + makeLine('second') + '\n');
    watcher.readNewLinesForSession(desktopSessionId);
    // readNewLines is async — poll for the initial read rather than betting on a
    // fixed 100ms, which lost under vitest's parallel pool.
    await vi.waitFor(() => expect(events.length).toBeGreaterThanOrEqual(1), { timeout: SETTLE_MS });
    // Settle first: waiting for length 1 would pass at the instant before a duplicate is emitted.
    // settle (negative assertion): the duplicate must not be emitted.
    await wait(50);

    // Only the first occurrence should be emitted (second uuid-dup is deduplicated)
    expect(events).toHaveLength(1);
    expect(looseData(events[0]).text).toBe('first');
  });

  it('stopWatching cleans up the session', () => {
    const desktopSessionId = 'desktop-3';
    const claudeSessionId = 'claude-session-stop';
    const cwd = 'C:\\Users\\alice';

    const projectDir = path.join(tmpDir, 'proj');
    fs.mkdirSync(projectDir, { recursive: true });
    const jsonlPath = path.join(projectDir, `${claudeSessionId}.jsonl`);
    fs.writeFileSync(jsonlPath, '');

    watcher.startWatching(desktopSessionId, claudeSessionId, cwd, jsonlPath);
    watcher.stopWatching(desktopSessionId);

    // Should not throw when stopping a non-existent session
    watcher.stopWatching(desktopSessionId);
  });

  it('handles partial lines across reads', async () => {
    const desktopSessionId = 'desktop-4';
    const claudeSessionId = 'claude-session-partial';
    const cwd = '/home/user/project';

    const projectDir = path.join(tmpDir, 'proj');
    fs.mkdirSync(projectDir, { recursive: true });
    const jsonlPath = path.join(projectDir, `${claudeSessionId}.jsonl`);

    const fullLine = JSON.stringify({
      type: 'assistant',
      uuid: 'uuid-partial',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'partial test' }],
        stop_reason: null,
      },
    });

    fs.writeFileSync(jsonlPath, '');

    const events: TranscriptEvent[] = [];
    watcher.on('transcript-event', (ev: TranscriptEvent) => events.push(ev));

    watcher.startWatching(desktopSessionId, claudeSessionId, cwd, jsonlPath);
    // Perf cycle 2: the tailer starts at EOF, so content must be appended AFTER
    // startWatching to stream. Pre-existing content is the page reader's job.
    // Append a partial line (no newline) — should not emit events
    fs.appendFileSync(jsonlPath, fullLine.substring(0, 50));
    watcher.readNewLinesForSession(desktopSessionId);
    await wait(200); // negative assertion below — a fixed settle is correct here
    expect(events).toHaveLength(0); // Incomplete line, no events

    // Append the rest with newline — now the full line is parseable
    fs.appendFileSync(jsonlPath, fullLine.substring(50) + '\n');
    // fs.watch/poll delivery — poll for it instead of betting 2500ms.
    await vi.waitFor(() => expect(events).toHaveLength(1), { timeout: WATCH_MS });
    expect(looseData(events[0]).text).toBe('partial test');
  });

  it('emits all events from a single line (dedup is per-line, not per-event)', async () => {
    const desktopSessionId = 'desktop-6';
    const claudeSessionId = 'claude-session-multi';
    const cwd = '/home/user/project';

    const projectDir = path.join(tmpDir, 'proj');
    fs.mkdirSync(projectDir, { recursive: true });
    const jsonlPath = path.join(projectDir, `${claudeSessionId}.jsonl`);

    // A line with text + end_turn should emit both assistant-text and turn-complete
    const line = JSON.stringify({
      type: 'assistant',
      uuid: 'uuid-multi-event',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'Done.' }],
        stop_reason: 'end_turn',
      },
    });
    fs.writeFileSync(jsonlPath, '');

    const events: TranscriptEvent[] = [];
    watcher.on('transcript-event', (ev: TranscriptEvent) => events.push(ev));

    watcher.startWatching(desktopSessionId, claudeSessionId, cwd, jsonlPath);
    // Perf cycle 2: the tailer starts at EOF, so content must be appended AFTER
    // startWatching to stream. Pre-existing content is the page reader's job.
    fs.appendFileSync(jsonlPath, line + '\n');
    watcher.readNewLinesForSession(desktopSessionId);
    // readNewLines is async — poll for the initial read, don't bet on 100ms.
    await vi.waitFor(() => expect(events).toHaveLength(2), { timeout: SETTLE_MS });

    expect(events[0].type).toBe('assistant-text');
    expect(events[1].type).toBe('turn-complete');
  });

  it('falls back to polling if file does not exist yet', async () => {
    const desktopSessionId = 'desktop-5';
    const claudeSessionId = 'claude-session-poll';
    const cwd = 'C:\\Users\\alice\\newproject';

    const events: TranscriptEvent[] = [];
    watcher.on('transcript-event', (ev: TranscriptEvent) => events.push(ev));

    // Path is known up front (this is what the hook would hand us) even
    // though the file itself doesn't exist yet.
    const projectDir = path.join(tmpDir, 'proj');
    const jsonlPath = path.join(projectDir, `${claudeSessionId}.jsonl`);

    // Start watching before the file exists — should not throw
    watcher.startWatching(desktopSessionId, claudeSessionId, cwd, jsonlPath);

    // Now create the file
    fs.mkdirSync(projectDir, { recursive: true });
    const line = JSON.stringify({
      type: 'assistant',
      uuid: 'uuid-poll',
      message: {
        role: 'assistant',
        content: [{ type: 'text', text: 'From polling' }],
        stop_reason: null,
      },
    });
    fs.writeFileSync(jsonlPath, line + '\n');

    // Poll until the watcher's own poll interval picks the file up — a fixed
    // 1500ms is under the interval's worst case on a loaded machine.
    await vi.waitFor(() => expect(events.length).toBeGreaterThanOrEqual(1), { timeout: WATCH_MS });

    expect(looseData(events[0]).text).toBe('From polling');
  });

  // A listener that throws must not abort the batch: the offset has already advanced, so the
  // remaining events would be lost.
  it('continues emitting remaining events when a listener throws on one', async () => {
    const desktopSessionId = 'desktop-throw';
    const claudeSessionId = 'claude-session-throw';
    const cwd = '/home/user/project';

    const projectDir = path.join(tmpDir, 'proj');
    fs.mkdirSync(projectDir, { recursive: true });
    const jsonlPath = path.join(projectDir, `${claudeSessionId}.jsonl`);

    const makeLine = (uuid: string, text: string) =>
      JSON.stringify({
        type: 'assistant',
        uuid,
        message: {
          role: 'assistant',
          content: [{ type: 'text', text }],
          stop_reason: null,
        },
      });

    fs.writeFileSync(jsonlPath, '');

    const received: string[] = [];
    // Listener throws on B; with the fix, A and C still reach this listener.
    watcher.on('transcript-event', (ev: TranscriptEvent) => {
      if (ev.type !== 'assistant-text') return;
      if (ev.data.text === 'msg B') throw new Error('boom');
      received.push(ev.data.text as string);
    });

    watcher.startWatching(desktopSessionId, claudeSessionId, cwd, jsonlPath);
    // Perf cycle 2: the tailer starts at EOF, so content must be appended AFTER
    // startWatching to stream. Pre-existing content is the page reader's job.
    fs.appendFileSync(
      jsonlPath,
      [
        makeLine('uuid-a', 'msg A'),
        makeLine('uuid-b', 'msg B'),
        makeLine('uuid-c', 'msg C'),
      ].join('\n') + '\n',
    );
    watcher.readNewLinesForSession(desktopSessionId);
    await vi.waitFor(() => {
      expect(received).toContain('msg A');
      expect(received).toContain('msg C');
    }, { timeout: SETTLE_MS });
  });

  // The live correlation: a parent Agent tool_use binds the helper file, whose events come out
  // stamped.
  it('records Agent tool_use in SubagentIndex for correlation', async () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-agent-'));
    const slug = 'C--tmp-project';
    const projectDir = path.join(tmpRoot, slug);
    fs.mkdirSync(projectDir, { recursive: true });
    const sessionId = 'sess-abc';
    const parentJsonl = path.join(projectDir, `${sessionId}.jsonl`);
    const subagentsDir = path.join(projectDir, sessionId, 'subagents');
    fs.mkdirSync(subagentsDir, { recursive: true });
    fs.writeFileSync(parentJsonl, '');

    fs.writeFileSync(
      path.join(subagentsDir, 'agent-abc.meta.json'),
      JSON.stringify({ description: 'Find bug', agentType: 'Explore' }),
    );
    // Empty at start: existing helper files are not replayed, so the line arrives afterwards.
    const subagentJsonl = path.join(subagentsDir, 'agent-abc.jsonl');
    fs.writeFileSync(subagentJsonl, '');
    const subagentLine = JSON.stringify({
        type: 'assistant', uuid: 'uuid-s1', isSidechain: true,
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'toolu_S1', name: 'Read', input: { file_path: '/a' } }],
          stop_reason: null,
        },
      }) + '\n';

    const tw = new TranscriptWatcher(tmpRoot);
    const events: TranscriptEvent[] = [];
    tw.on('transcript-event', (ev: TranscriptEvent) => events.push(ev));
    tw.startWatching('desktop-sess-1', sessionId, 'C:/tmp/project');
    try {
      fs.appendFileSync(parentJsonl, agentToolUseLine('uuid-1', 'toolu_P1') + '\n');
      // Wait until the helper file is tracked (its start point fixed) before it gets its line.
      await vi.waitFor(() => expect((tw as any).sessions.get('desktop-sess-1').subagentWatcher.perFile.has('abc')).toBe(true), { timeout: WATCH_MS });
      fs.appendFileSync(subagentJsonl, subagentLine);
      tw.readNewLinesForSession('desktop-sess-1');
      await vi.waitFor(() => {
        expect(events.map(e => e.type + ':' + (looseData(e).toolName ?? ''))).toContain('tool-use:Read');
      }, { timeout: WATCH_MS });
    } finally {
      tw.stopWatching('desktop-sess-1');
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }

    const parentToolUse = events.find(e => e.type === 'tool-use' && e.data.toolName === 'Agent');
    const subagentToolUse = events.find(e => e.type === 'tool-use' && e.data.toolName === 'Read');
    expect(parentToolUse).toBeDefined();
    expect(looseData(parentToolUse!).parentAgentToolUseId).toBeUndefined();
    expect(looseData(subagentToolUse!).parentAgentToolUseId).toBe('toolu_P1');
    expect(looseData(subagentToolUse!).agentId).toBe('abc');
  });
});

/** A parent-transcript line carrying one Agent tool_use ('Find bug' / Explore). */
function agentToolUseLine(uuid: string, toolUseId: string): string {
  return JSON.stringify({
    type: 'assistant',
    uuid,
    message: {
      role: 'assistant',
      content: [{
        type: 'tool_use', id: toolUseId, name: 'Agent',
        input: { description: 'Find bug', subagent_type: 'Explore', prompt: 'go' },
      }],
      stop_reason: null,
    },
  });
}

// ---------------------------------------------------------------------------
// Read serialization, UTF-8 boundary safety, replay dedup
// ---------------------------------------------------------------------------
describe('TranscriptWatcher read integrity', () => {
  let watcher: TranscriptWatcher;
  let tmpDir: string;

  function setupSession(desktopId: string, claudeId: string) {
    const cwd = '/home/user/integrity';
    const projectDir = path.join(tmpDir, 'proj');
    fs.mkdirSync(projectDir, { recursive: true });
    const jsonlPath = path.join(projectDir, `${claudeId}.jsonl`);
    fs.writeFileSync(jsonlPath, '');
    watcher.startWatching(desktopId, claudeId, cwd, jsonlPath);
    return jsonlPath;
  }

  const userLine = (uuid: string, text: string) =>
    JSON.stringify({
      type: 'user',
      uuid,
      promptId: `prompt-${uuid}`,
      message: { role: 'user', content: text },
    });

  beforeEach(() => {
    // Long poll interval so the global poll can't interfere with the
    // deterministic manual triggers these tests rely on.
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-integrity-'));
    watcher = new TranscriptWatcher(tmpDir, 60_000);
  });

  afterEach(() => {
    watcher.stopAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('still delivers the last lines of a read in flight when the chat ends', async () => {
    const jsonlPath = setupSession('desktop-exit', 'claude-exit');
    await new Promise((r) => setTimeout(r, 200)); // the initial read of the empty file
    const events: TranscriptEvent[] = [];
    watcher.on('transcript-event', (ev: TranscriptEvent) => events.push(ev));
    fs.appendFileSync(jsonlPath, userLine('uuid-last', 'last words') + '\n');
    watcher.readNewLinesForSession('desktop-exit');
    watcher.stopWatching('desktop-exit');
    await vi.waitFor(() => expect(events).toHaveLength(1), { timeout: SETTLE_MS });
  });

  it('emits nothing from an old read once a new conversation is watched under the same chat', async () => {
    const jsonlPath = setupSession('desktop-stop', 'claude-stop');
    await new Promise((r) => setTimeout(r, 200)); // the initial read of the empty file
    const events: TranscriptEvent[] = [];
    watcher.on('transcript-event', (ev: TranscriptEvent) => events.push(ev));
    fs.appendFileSync(jsonlPath, userLine('uuid-old', 'from the old conversation') + '\n');
    watcher.readNewLinesForSession('desktop-stop');
    setupSession('desktop-stop', 'claude-after-clear');
    await wait(200); // settle (negative assertion)
    expect(events).toEqual([]);
  });

  it('does not double-emit when two reads are triggered concurrently', async () => {
    const jsonlPath = setupSession('desktop-race', 'claude-race');
    // Let the startWatching initial read settle on the empty file.
    await new Promise((r) => setTimeout(r, 200));

    const events: TranscriptEvent[] = [];
    watcher.on('transcript-event', (ev: TranscriptEvent) => events.push(ev));

    fs.appendFileSync(jsonlPath, userLine('uuid-race-1', 'hello once') + '\n');

    // Two synchronous triggers: unserialized, both read the same byte range (user-message is
    // re-emitted on repeated uuids, so dedup would not mask it).
    watcher.readNewLinesForSession('desktop-race');
    watcher.readNewLinesForSession('desktop-race');

    // Poll for the first emit (the read is async — a fixed 500ms raced it under
    // load), THEN settle so a second, racing emit would have landed before we
    // assert it didn't. The old single sleep was doing both jobs at once.
    await vi.waitFor(
      () => expect(events.filter((e) => e.type === 'user-message').length).toBeGreaterThanOrEqual(1),
      { timeout: SETTLE_MS },
    );
    // settle (negative assertion): a second, racing emit would land here.
    await wait(200);

    const userMessages = events.filter((e) => e.type === 'user-message');
    expect(userMessages.length).toBe(1);
  });

  it('preserves a multi-byte UTF-8 character split across two reads', async () => {
    const jsonlPath = setupSession('desktop-utf8', 'claude-utf8');
    await new Promise((r) => setTimeout(r, 200));

    const events: TranscriptEvent[] = [];
    watcher.on('transcript-event', (ev: TranscriptEvent) => events.push(ev));

    const full = Buffer.from(userLine('uuid-utf8-1', 'emoji 😀 intact') + '\n', 'utf8');
    // Split inside the emoji's 4-byte sequence. The emoji is the only 4-byte
    // char, so cutting 2 bytes after its first byte is guaranteed mid-sequence.
    const emojiStart = full.indexOf(Buffer.from('😀', 'utf8'));
    const splitAt = emojiStart + 2;

    fs.appendFileSync(jsonlPath, full.subarray(0, splitAt));
    watcher.readNewLinesForSession('desktop-utf8');
    await new Promise((r) => setTimeout(r, 300));

    fs.appendFileSync(jsonlPath, full.subarray(splitAt));
    await vi.waitFor(() => { watcher.readNewLinesForSession('desktop-utf8'); expect(events.length).toBeGreaterThan(0); }, { interval: 100 });

    const msg = events.find((e) => e.type === 'user-message');
    expect(msg).toBeDefined();
    expect(msg!.data.text).toContain('😀');
    expect(msg!.data.text).not.toContain('�');
  });

  // ~3 MB in ONE write (/compact rewrite, huge paste): every line must arrive whatever the
  // per-read cap.
  const bigBurstLine = (i: number) =>
    JSON.stringify({
      uuid: `u${i}`,
      type: 'assistant',
      message: { role: 'assistant', content: [{ type: 'text', text: `${i}:` + 'x'.repeat(10_000) }] },
      timestamp: new Date().toISOString(),
    }) + '\n';

  // No fs.watch (the file is created after startWatching) and a long poll, so the test's one
  // trigger is the only read and the watcher must drain the burst itself.
  function setupUnwatchedSession(desktopId: string, claudeId: string) {
    const projectDir = path.join(tmpDir, 'proj');
    fs.mkdirSync(projectDir, { recursive: true });
    const jsonlPath = path.join(projectDir, `${claudeId}.jsonl`);
    watcher.startWatching(desktopId, claudeId, '/home/user/integrity', jsonlPath);
    return jsonlPath;
  }

  it('delivers every line of a burst larger than one read cap, in order', async () => {
    const jsonlPath = setupUnwatchedSession('desktop-burst', 'claude-burst');

    const events: TranscriptEvent[] = [];
    watcher.on('transcript-event', (ev: TranscriptEvent) => events.push(ev));

    fs.writeFileSync(jsonlPath, Array.from({ length: 300 }, (_, i) => bigBurstLine(i)).join(''));

    // ONE trigger, no retry loop: ~3 MB against a 1 MiB cap needs at least three
    // passes, and only readNewLines' own rerun request can chain them.
    watcher.readNewLinesForSession('desktop-burst');
    await vi.waitFor(
      () => expect(events.filter((e) => e.type === 'assistant-text')).toHaveLength(300),
      { timeout: SETTLE_MS },
    );

    const texts = events.filter((e) => e.type === 'assistant-text').map((e) => e.data.text!.split(':')[0]);
    expect(texts).toEqual(Array.from({ length: 300 }, (_, i) => String(i)));
  });

  it('never allocates more than the read cap per pass', async () => {
    const jsonlPath = setupUnwatchedSession('desktop-cap', 'claude-cap');

    const events: TranscriptEvent[] = [];
    watcher.on('transcript-event', (ev: TranscriptEvent) => events.push(ev));

    const sizes: number[] = [];
    const orig = Buffer.alloc.bind(Buffer);
    // Only >= 64 KiB allocations: unrelated Buffer.alloc calls would make the spy flaky.
    const spy = vi.spyOn(Buffer, 'alloc').mockImplementation((n: number, ...rest: any[]) => {
      if (n >= 64 * 1024) sizes.push(n);
      return orig(n, ...rest);
    });
    try {
      fs.writeFileSync(jsonlPath, Array.from({ length: 300 }, (_, i) => bigBurstLine(i)).join(''));

      // One trigger, same reason as the burst test above.
      watcher.readNewLinesForSession('desktop-cap');
      await vi.waitFor(
        () => expect(events.filter((e) => e.type === 'assistant-text')).toHaveLength(300),
        { timeout: SETTLE_MS },
      );

      expect(sizes.length).toBeGreaterThan(0);
      expect(Math.max(...sizes)).toBeLessThanOrEqual(1024 * 1024);
    } finally {
      spy.mockRestore();
    }
  });

  it('does not spin retrying when opening the transcript keeps failing', async () => {
    // A failed open makes no progress, so it waits for the next event or poll tick: an immediate
    // rerun would loop and starve libuv's pool (EMFILE, antivirus lock).
    const jsonlPath = setupUnwatchedSession('desktop-open-fail', 'claude-open-fail');
    // Larger than one read cap, so a pass that asked for a rerun before opening
    // (the regression) would have a reason to ask.
    fs.writeFileSync(jsonlPath, Array.from({ length: 150 }, (_, i) => bigBurstLine(i)).join(''));

    const openSpy = vi.spyOn(fs.promises, 'open').mockRejectedValue(
      Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' }),
    );
    try {
      watcher.readNewLinesForSession('desktop-open-fail');
      await vi.waitFor(() => expect(openSpy).toHaveBeenCalled(), { timeout: SETTLE_MS });
      // Fixed settle before a NEGATIVE assertion (see `wait` above): it gives a
      // retry loop time to show itself. No watch is attached and the poll is 60s,
      // so exactly one open is correct; a tight loop makes hundreds in 300ms.
      await wait(300);
      expect(openSpy.mock.calls.length).toBeLessThanOrEqual(2);
    } finally {
      openSpy.mockRestore();
    }
  });
});

// ---------------------------------------------------------------------------
// startWatching path source: the hook's transcript_path wins, slug derivation is fallback.
// ---------------------------------------------------------------------------
describe('startWatching path source', () => {
  let watcher: TranscriptWatcher;
  let tmpDir: string;

  beforeEach(() => {
    // Canonicalize: macOS FSEvents reports the resolved path.
    tmpDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'tw-pathsource-')));
    watcher = new TranscriptWatcher(tmpDir);
  });

  afterEach(() => {
    watcher.stopAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('uses the hook-supplied transcript_path verbatim when present', async () => {
    const dir = path.join(tmpDir, 'anything CC chose — no slug involved');
    fs.mkdirSync(dir, { recursive: true });
    const jsonlPath = path.join(dir, 'claude-x.jsonl');
    fs.writeFileSync(jsonlPath, '');
    const events: TranscriptEvent[] = [];
    watcher.on('transcript-event', (ev: TranscriptEvent) => events.push(ev));
    watcher.startWatching('desktop-x', 'claude-x', '/some/cwd/that/would/derive/elsewhere', jsonlPath);
    fs.appendFileSync(jsonlPath, JSON.stringify({ type: 'user', uuid: 'u1', promptId: 'prompt-u1', message: { role: 'user', content: 'hi' } }) + '\n');
    // Poll instead of a fixed sleep — see the file header: a fixed budget loses
    // on a busy runner (this is exactly the macOS-CI flake shape).
    await vi.waitFor(() => expect(events.length).toBeGreaterThan(0), { timeout: WATCH_MS });
  });

  it('falls back to ccProjectSlug derivation when transcript_path is absent', async () => {
    const cwd = '/home/user/My Project, With & Punct';
    const projectDir = path.join(tmpDir, ccProjectSlug(cwd));
    fs.mkdirSync(projectDir, { recursive: true });
    const jsonlPath = path.join(projectDir, 'claude-y.jsonl');
    fs.writeFileSync(jsonlPath, '');
    const events: TranscriptEvent[] = [];
    watcher.on('transcript-event', (ev: TranscriptEvent) => events.push(ev));
    watcher.startWatching('desktop-y', 'claude-y', cwd);
    fs.appendFileSync(jsonlPath, JSON.stringify({ type: 'user', uuid: 'u2', promptId: 'prompt-u2', message: { role: 'user', content: 'hi' } }) + '\n');
    // Poll instead of a fixed sleep — see the file header: a fixed budget loses
    // on a busy runner (this is exactly the macOS-CI flake shape).
    await vi.waitFor(() => expect(events.length).toBeGreaterThan(0), { timeout: WATCH_MS });
  });

  // The only case where dirname(jsonlPath) and slug(cwd) differ, so only it catches
  // subagentsDir reverting to slug derivation.
  it('subagentsDir follows the hook-supplied transcript path, not slug(cwd)', async () => {
    const cwd = 'C:/tmp/project'; // slug(cwd) === 'C--tmp-project' — must NOT appear below
    const divergentDir = path.join(tmpDir, 'not a slug CC would ever produce');
    fs.mkdirSync(divergentDir, { recursive: true });
    const sessionId = 'sess-hook';
    const parentJsonl = path.join(divergentDir, `${sessionId}.jsonl`);
    const subagentsDir = path.join(divergentDir, sessionId, 'subagents');
    fs.mkdirSync(subagentsDir, { recursive: true });

    fs.writeFileSync(parentJsonl, '');

    fs.writeFileSync(
      path.join(subagentsDir, 'agent-hook.meta.json'),
      JSON.stringify({ description: 'Find bug', agentType: 'Explore' }),
    );
    // Empty at start: existing helper files are not replayed.
    const hookSubagentJsonl = path.join(subagentsDir, 'agent-hook.jsonl');
    fs.writeFileSync(hookSubagentJsonl, '');
    const hookSubagentLine = JSON.stringify({
        type: 'assistant', uuid: 'uuid-hook-s1', isSidechain: true,
        message: {
          role: 'assistant',
          content: [{ type: 'tool_use', id: 'toolu_HS1', name: 'Read', input: { file_path: '/a' } }],
          stop_reason: null,
        },
      }) + '\n';

    // transcriptPath wins over the cwd slug; the slug-derived directory is never created.
    const history: TranscriptEvent[] = [];
    watcher.on('transcript-event', (ev: TranscriptEvent) => history.push(ev));
    watcher.startWatching('desktop-hook-1', sessionId, cwd, parentJsonl);
    // Live path (getHistory was removed in B1): the parent's Agent tool_use is
    // appended after watching starts, which binds the helper file.
    fs.appendFileSync(parentJsonl, agentToolUseLine('uuid-hook-1', 'toolu_HP1') + '\n');
    await vi.waitFor(() => expect((watcher as any).sessions.get('desktop-hook-1').subagentWatcher.perFile.has('hook')).toBe(true), { timeout: WATCH_MS });
    fs.appendFileSync(hookSubagentJsonl, hookSubagentLine);
    watcher.readNewLinesForSession('desktop-hook-1');
    await vi.waitFor(() => {
      expect(history.some(e => e.type === 'tool-use' && e.data.toolName === 'Read')).toBe(true);
    }, { timeout: WATCH_MS });

    const parentToolUse = history.find(e => e.type === 'tool-use' && e.data.toolName === 'Agent');
    const subagentToolUse = history.find(e => e.type === 'tool-use' && e.data.toolName === 'Read');
    expect(parentToolUse).toBeDefined();
    expect(subagentToolUse).toBeDefined();
    expect(looseData(subagentToolUse!).parentAgentToolUseId).toBe('toolu_HP1');
    expect(looseData(subagentToolUse!).agentId).toBe('hook');
  });
});

describe('parseTranscriptLine — recordedAt on tool results', () => {
  const line = (extra: Record<string, unknown>) => JSON.stringify({
    type: 'user', uuid: 'u-1', ...extra,
    message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_1', content: 'Sent 1 file to the user.' }] },
  });

  it("carries the line's own timestamp so the renderer can tell replayed history from a live result", () => {
    const events = parseTranscriptLine(line({ timestamp: '2026-08-25T10:00:00.000Z' }), 'sess');
    const result = events.find((e) => e.type === 'tool-result');
    expect(result?.data.recordedAt).toBe(Date.parse('2026-08-25T10:00:00.000Z'));
  });

  it('fails CLOSED when the line has no usable timestamp (recordedAt 0 = never fresh)', () => {
    const events = parseTranscriptLine(line({}), 'sess');
    expect(events.find((e) => e.type === 'tool-result')?.data.recordedAt).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// A turn is MANY requests (one assistant line each, only the last with a non-`tool_use`
// stop_reason): usage must be summed, or most of it is lost.
// ---------------------------------------------------------------------------
describe('parseTranscriptLine — a turn is summed across all its requests', () => {
  const assistantLine = (
    uuid: string,
    stopReason: string,
    usage: Record<string, number> | null,
  ) => JSON.stringify({
    type: 'assistant',
    uuid,
    timestamp: '2026-09-03T00:00:00.000Z',
    message: {
      role: 'assistant',
      model: 'claude-opus-5',
      content: [{ type: 'text', text: 'working' }],
      stop_reason: stopReason,
      ...(usage ? { usage } : {}),
    },
  });

  const req = (input: number, output: number, read = 0, create = 0) => ({
    input_tokens: input,
    output_tokens: output,
    cache_read_input_tokens: read,
    cache_creation_input_tokens: create,
  });

  const usageOf = (events: ReturnType<typeof parseTranscriptLine>) =>
    events.find((e) => e.type === 'turn-complete')?.data.usage;

  it('adds up every request of a turn, not just the one that ended it', () => {
    const tally = emptyTurnUsageTally();
    // Three tool-loop requests, then the reply that ends the turn.
    parseTranscriptLine(assistantLine('a1', 'tool_use', req(10, 100, 1_000, 50)), 's1', tally);
    parseTranscriptLine(assistantLine('a2', 'tool_use', req(10, 200, 2_000, 0)), 's1', tally);
    parseTranscriptLine(assistantLine('a3', 'tool_use', req(10, 300, 3_000, 0)), 's1', tally);
    const events = parseTranscriptLine(assistantLine('a4', 'end_turn', req(10, 400, 4_000, 0)), 's1', tally);

    // Output is the whole turn's: 100 + 200 + 300 + 400. Before the fix this
    // was 400 — the last request alone.
    expect(usageOf(events)).toEqual({
      inputTokens: 10_090,      // each request's WHOLE prompt (raw + read + create)
      outputTokens: 1_000,
      cacheReadTokens: 10_000,
      cacheCreationTokens: 50,
    });
    expect(usageOf(events)!.outputTokens).not.toBe(400);
  });

  it('resets between turns so the second turn is not the running total', () => {
    const tally = emptyTurnUsageTally();
    parseTranscriptLine(assistantLine('b1', 'tool_use', req(0, 100, 1_000)), 's1', tally);
    parseTranscriptLine(assistantLine('b2', 'end_turn', req(0, 100, 1_000)), 's1', tally);
    const second = parseTranscriptLine(assistantLine('b3', 'end_turn', req(0, 7, 70)), 's1', tally);
    expect(usageOf(second)).toEqual({
      inputTokens: 70, outputTokens: 7, cacheReadTokens: 70, cacheCreationTokens: 0,
    });
  });

  it('still closes the turn when only the intermediate requests were measured', () => {
    // A final line with no usage block must not throw away the requests that
    // came before it — that is the original bug wearing a different hat.
    const tally = emptyTurnUsageTally();
    parseTranscriptLine(assistantLine('c1', 'tool_use', req(0, 500, 9_000)), 's1', tally);
    const events = parseTranscriptLine(assistantLine('c2', 'end_turn', null), 's1', tally);
    expect(usageOf(events)).toEqual({
      inputTokens: 9_000, outputTokens: 500, cacheReadTokens: 9_000, cacheCreationTokens: 0,
    });
  });

  it('omits usage entirely when a turn measured nothing', () => {
    const tally = emptyTurnUsageTally();
    const events = parseTranscriptLine(assistantLine('d1', 'end_turn', null), 's1', tally);
    expect(usageOf(events)).toBeUndefined();
  });

  it('stamps inputTokens as the WHOLE prompt, the way both other sources do', () => {
    // Native and statusline input tokens are the whole prompt; raw Anthropic input_tokens is the
    // uncached remainder, so it is converted here.
    const tally = emptyTurnUsageTally();
    const events = parseTranscriptLine(assistantLine('e1', 'end_turn', req(7, 1, 900, 93)), 's1', tally);
    expect(usageOf(events)!.inputTokens).toBe(1_000);
  });

  // Claude Code writes one line per content block of a reply, each repeating that request's whole usage.
  const block = (uuid: string, id: string, type: string, stopReason: string, usage = req(10, 100, 1_000)) => JSON.stringify({
    type: 'assistant', uuid, timestamp: '2026-09-03T00:00:00.000Z',
    message: { id, role: 'assistant', model: 'claude-opus-5', stop_reason: stopReason, usage,
      content: [type === 'text' ? { type, text: 'hi' } : type === 'thinking' ? { type, thinking: 'hm' } : type === 'redacted_thinking' ? { type, data: 'x' } : { type: 'tool_use', id: uuid, name: 'Bash', input: {} }] },
  });

  it('counts a request once however many lines it spans', () => {
    const tally = emptyTurnUsageTally();
    parseTranscriptLine(block('f1', 'msg_1', 'thinking', 'tool_use'), 's1', tally);
    parseTranscriptLine(block('f2', 'msg_1', 'text', 'tool_use'), 's1', tally);
    parseTranscriptLine(block('f3', 'msg_1', 'tool_use', 'tool_use'), 's1', tally);
    const events = parseTranscriptLine(block('f4', 'msg_2', 'text', 'end_turn', req(1, 2, 30, 4)), 's1', tally);
    expect(usageOf(events)).toEqual({ inputTokens: 1_045, outputTokens: 102, cacheReadTokens: 1_030, cacheCreationTokens: 4 });
  });

  it.each(['thinking', 'redacted_thinking'])('a reply whose %s line ends the turn is finished once, by its text line', (kind) => {
    const tally = emptyTurnUsageTally();
    const first = parseTranscriptLine(block('g1', 'msg_1', kind, 'end_turn'), 's1', tally);
    const second = parseTranscriptLine(block('g2', 'msg_1', 'text', 'end_turn'), 's1', tally);
    expect(first.filter((e) => e.type === 'turn-complete')).toEqual([]);
    expect(second.filter((e) => e.type === 'turn-complete').map((e) => [e.uuid, e.data.usage!.outputTokens])).toEqual([['g2', 100]]);
  });

  // With nothing to say, Claude Code follows the thinking line with its '<synthetic>' placeholder, not a text line.
  it('a thinking-only reply closed by the placeholder is a finished turn, not an interrupted one', () => {
    const tally = emptyTurnUsageTally();
    parseTranscriptLine(block('i1', 'msg_1', 'thinking', 'end_turn', req(10, 50, 0)), 's1', tally);
    const placeholder = JSON.stringify({
      type: 'assistant', uuid: 'i2', isSidechain: false,
      message: { id: 'synth', role: 'assistant', model: '<synthetic>', stop_reason: 'stop_sequence', content: [{ type: 'text', text: 'No response requested.' }] },
    });
    const events = parseTranscriptLine(placeholder, 's1', tally);
    expect(events.map((e) => e.type)).toEqual(['turn-complete']);
    expect(events[0].data).toMatchObject({ stopReason: 'end_turn', model: 'claude-opus-5', usage: { inputTokens: 10, outputTokens: 50 } });
    expect(tally.outputTokens).toBe(0);
    // Nothing is left waiting: the same words on a resume, later, still mean the turn was cut off.
    expect(parseTranscriptLine(placeholder, 's1', tally).map((e) => e.type)).toEqual(['user-interrupt']);
  });

  it.each(['refusal', 'max_tokens'])('a thinking-only line that stopped on %s still finishes the turn', (stopReason) => {
    const events = parseTranscriptLine(block('h1', 'msg_1', 'thinking', stopReason), 's1', emptyTurnUsageTally());
    expect(events.map((e) => e.type)).toContain('turn-complete');
  });
});

// Queued messages and task notices are recorded outside an ordinary user line; dropping them
// left the typing device's bubble unconfirmed and hid it everywhere else.
describe('messages recorded outside an ordinary user line', () => {
  const queued = (prompt: string, commandMode: string, origin?: unknown) => JSON.stringify({
    type: 'attachment', uuid: 'q1', timestamp: '2026-09-11T10:00:00.000Z',
    attachment: { type: 'queued_command', prompt, commandMode, ...(origin === undefined ? {} : { origin }), timestamp: '2026-09-11T10:00:00.000Z' },
  });
  const commandLine = (content: string) => JSON.stringify({
    type: 'user', uuid: 'c1', promptId: 'p1', timestamp: '2026-09-11T10:00:00.000Z', message: { role: 'user', content },
  });

  it('a message typed while Claude is working is a user message', () => {
    expect(parseTranscriptLine(queued('second', 'prompt', { kind: 'human' }), 's1')).toEqual([
      expect.objectContaining({ type: 'user-message', sessionId: 's1', uuid: 'q1', data: { text: 'second' } }),
    ]);
  });

  it('a queue send shows the words the person typed, with its attached files and without the read instruction', () => {
    const wire = 'Read this entire file: "/p/notes.md"\nUse Read before answering; read large text in chunks if needed. If a file is unavailable or cannot be read, say so. Do not assume the file contents were supplied automatically.\n\nCompare "/p/notes.md"\n\nAttached: "/q/shot.png"';
    expect(parseTranscriptLine(queued(wire, 'prompt', { kind: 'human' }), 's1')).toEqual([
      expect.objectContaining({ type: 'user-message', uuid: 'q1', data: { text: 'Compare "/p/notes.md"', attachedFiles: ['/q/shot.png'] } }),
    ]);
    expect(parseTranscriptLine(commandLine('what is this\n\nAttached: "/q/shot.png"'), 's1')).toEqual([
      expect.objectContaining({ type: 'user-message', data: { text: 'what is this', attachedFiles: ['/q/shot.png'] } }),
    ]);
  });

  it('a background task notice stays hidden', () => {
    expect(parseTranscriptLine(queued('<task-notification><task-id>b1</task-id></task-notification>', 'task-notification'), 's1')).toEqual([]);
  });

  it('a message another Claude Code session sent in is not shown as something the person typed', () => {
    expect(parseTranscriptLine(queued('Heads-up from the Plan C session', 'prompt', { kind: 'peer', from: 'uds:/run/x.sock' }), 's1')).toEqual([]);
  });

  it('a slash command is a user message, marked as a command', () => {
    const line = commandLine('<command-name>/reload-plugins</command-name>\n            <command-message>reload-plugins</command-message>\n            <command-args></command-args>');
    expect(parseTranscriptLine(line, 's1')).toEqual([
      expect.objectContaining({ type: 'user-message', uuid: 'c1', data: { text: '/reload-plugins', slashCommand: true } }),
    ]);
  });

  it('a slash command keeps its arguments', () => {
    const line = commandLine('<command-name>/compact</command-name>\n            <command-message>compact</command-message>\n            <command-args>we are going to prepare the plan.</command-args>');
    expect(parseTranscriptLine(line, 's1')).toEqual([
      expect.objectContaining({ data: { text: '/compact we are going to prepare the plan.', slashCommand: true } }),
    ]);
  });

  it('a /model command line naming a model, or none, is not a user bubble', () => {
    for (const args of ['opus[1m]', 'sonnet', 'claude-haiku-5-5', '']) {
      const line = commandLine(`<command-name>/model</command-name>\n            <command-message>model</command-message>\n            <command-args>${args}</command-args>`);
      expect(parseTranscriptLine(line, 's1')).toEqual([]);
    }
  });

  it('a /model command line naming no known model stays the plain command', () => {
    const line = commandLine('<command-name>/model</command-name>\n            <command-message>model</command-message>\n            <command-args>gpt-weird</command-args>');
    expect(parseTranscriptLine(line, 's1')).toEqual([expect.objectContaining({ type: 'user-message', data: { text: '/model gpt-weird', slashCommand: true } })]);
  });

  it("Claude Code's \"Set model to\" reply is the model switch, in every spelling it has used", () => {
    const esc = String.fromCharCode(27);
    for (const [reply, model] of [
      [`Set model to ${esc}[1mOpus 5 (1M context)${esc}[22m and saved as your default for new sessions`, 'opus[1m]'],
      ['Set model to `Sonnet 5.5` and saved as your default for new sessions', 'sonnet'],
      [`Set model to ${esc}[1mHaiku 4.5${esc}[22m`, 'haiku'],
      ['Set model to Fable 5 and saved as your default for new sessions · Draws from usage', 'fable'],
      ['Set model to Mystery 9', 'Mystery 9'],
    ] as const) {
      expect(parseTranscriptLine(commandLine(`<local-command-stdout>${reply}</local-command-stdout>`), 's1'))
        .toEqual([expect.objectContaining({ type: 'model-switch', uuid: 'c1', data: { model } })]);
    }
  });

  it('a declined switch ("Kept model as") draws nothing', () => {
    expect(parseTranscriptLine(commandLine('<local-command-stdout>Kept model as `Opus 5.5 (1M context)`</local-command-stdout>'), 's1')).toEqual([]);
  });

  it("the dimmed echo of a command's output stays hidden", () => {
    const esc = String.fromCharCode(27);
    expect(parseTranscriptLine(commandLine(`<local-command-stdout>${esc}[2mCompacted${esc}[22m</local-command-stdout>`), 's1')).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The safety-net poll: only Windows drops notifications from an armed watch, so elsewhere it
// stops once the watch is attached and returns only if a watch fails.
// ---------------------------------------------------------------------------
describe('TranscriptWatcher safety-net poll', () => {
  let watcher: TranscriptWatcher;
  let tmpDir: string;
  const realPlatform = process.platform;

  const setPlatform = (p: string) => Object.defineProperty(process, 'platform', { value: p, configurable: true });

  function existingTranscript(name: string): string {
    const jsonlPath = path.join(tmpDir, `${name}.jsonl`);
    fs.writeFileSync(jsonlPath, '');
    return jsonlPath;
  }

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tw-poll-'));
    watcher = new TranscriptWatcher(tmpDir, 500);
  });

  afterEach(() => {
    setPlatform(realPlatform);
    vi.restoreAllMocks();
    watcher.stopAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('runs no poll timer on Linux and macOS once the watch is attached, and still delivers appended lines', async () => {
    setPlatform('linux');
    const jsonlPath = existingTranscript('healthy');
    const events: TranscriptEvent[] = [];
    watcher.on('transcript-event', (ev: TranscriptEvent) => events.push(ev));
    watcher.startWatching('d-healthy', 'healthy', '/proj', jsonlPath);
    expect(watcher.isPolling()).toBe(false);

    fs.appendFileSync(jsonlPath, JSON.stringify({
      type: 'assistant', uuid: 'u-healthy',
      message: { role: 'assistant', content: [{ type: 'text', text: 'via fs.watch' }], stop_reason: null },
    }) + '\n');
    await vi.waitFor(() => expect(events.length).toBeGreaterThanOrEqual(1), { timeout: WATCH_MS });
    expect(looseData(events[0]).text).toBe('via fs.watch');
    expect(watcher.isPolling()).toBe(false);
  });

  it('keeps the poll alongside the watch on Windows', () => {
    setPlatform('win32');
    watcher.startWatching('d-win', 'win', '/proj', existingTranscript('win'));
    expect(watcher.isPolling()).toBe(true);
  });

  it('polls when fs.watch cannot be attached at all', () => {
    setPlatform('linux');
    vi.spyOn(fs, 'watch').mockImplementation(() => { throw new Error('EMFILE'); });
    watcher.startWatching('d-nowatch', 'nowatch', '/proj', existingTranscript('nowatch'));
    expect(watcher.isPolling()).toBe(true);
  });

  it('brings the poll back when an attached watcher reports an error', () => {
    setPlatform('linux');
    const fakeWatcher = Object.assign(new EventEmitter(), { close: vi.fn() });
    vi.spyOn(fs, 'watch').mockReturnValue(fakeWatcher as any);
    watcher.startWatching('d-err', 'err', '/proj', existingTranscript('err'));
    expect(watcher.isPolling()).toBe(false);

    fakeWatcher.emit('error', new Error('watch dropped'));
    expect(fakeWatcher.close).toHaveBeenCalled();
    expect(watcher.isPolling()).toBe(true);
  });

  it("re-watches the path on a 'rename' event, so a rename-replaced transcript keeps delivering", () => {
    setPlatform('linux');
    const fakes: Array<EventEmitter & { close: ReturnType<typeof vi.fn> }> = [];
    const watch = vi.spyOn(fs, 'watch').mockImplementation(((_p: string, cb: (ev: string) => void) => {
      const w = Object.assign(new EventEmitter(), { close: vi.fn() });
      w.on('change', (ev: string) => cb(ev));
      fakes.push(w);
      return w as any;
    }) as any);
    watcher.startWatching('d-ren', 'ren', '/proj', existingTranscript('ren'));
    expect(watch).toHaveBeenCalledTimes(1);

    fakes[0].emit('change', 'rename'); // the inode under the watch was replaced
    expect(fakes[0].close).toHaveBeenCalled();
    expect(watch).toHaveBeenCalledTimes(2); // re-attached by path
    expect(watcher.isPolling()).toBe(false); // healthy again, no poll needed

    watch.mockImplementation(() => { throw new Error('ENOENT'); }); // renamed away, nothing to watch yet
    fakes[1].emit('change', 'rename');
    expect(watcher.isPolling()).toBe(true); // the poll covers the gap and re-attaches later
  });

  it('polls only until the transcript file appears, then hands over to the watch', async () => {
    setPlatform('linux');
    const jsonlPath = path.join(tmpDir, 'later', 'later.jsonl');
    watcher.startWatching('d-later', 'later', '/proj', jsonlPath);
    expect(watcher.isPolling()).toBe(true); // nothing to watch yet

    fs.mkdirSync(path.dirname(jsonlPath), { recursive: true });
    fs.writeFileSync(jsonlPath, '');
    await vi.waitFor(() => expect(watcher.isPolling()).toBe(false), { timeout: WATCH_MS });
  });
});

// ---------------------------------------------------------------------------
// parseTranscriptLine — control messages CC writes as user lines
// ---------------------------------------------------------------------------

describe('parseTranscriptLine — control messages written as user lines', () => {
  function makeUserLine(
    text: string,
    promptId = 'pid-1',
    uuid = 'u-1',
    timestamp = '2026-04-21T00:00:00Z',
  ) {
    return JSON.stringify({
      type: 'user',
      promptId,
      uuid,
      timestamp,
      message: { role: 'user', content: [{ type: 'text', text }] },
    });
  }

  describe('transcript-watcher interrupt detection', () => {
    it('emits user-interrupt (kind=plain) for "[Request interrupted by user]"', () => {
      const events = parseTranscriptLine(
        makeUserLine('[Request interrupted by user]'),
        'sess-1',
      );
      expect(events).toEqual([
        expect.objectContaining({
          type: 'user-interrupt',
          sessionId: 'sess-1',
          data: { kind: 'plain' },
        }),
      ]);
    });

    it('emits user-interrupt (kind=tool-use) for "[Request interrupted by user for tool use]"', () => {
      const events = parseTranscriptLine(
        makeUserLine('[Request interrupted by user for tool use]'),
        'sess-1',
      );
      expect(events).toEqual([
        expect.objectContaining({
          type: 'user-interrupt',
          sessionId: 'sess-1',
          data: { kind: 'tool-use' },
        }),
      ]);
    });

    it('does NOT emit a user-message when emitting user-interrupt', () => {
      const events = parseTranscriptLine(
        makeUserLine('[Request interrupted by user]'),
        'sess-1',
      );
      expect(events.some((e) => e.type === 'user-message')).toBe(false);
    });

    it('emits user-message for a normal user prompt', () => {
      const events = parseTranscriptLine(makeUserLine('hello claude'), 'sess-1');
      expect(events).toEqual([
        expect.objectContaining({
          type: 'user-message',
          data: expect.objectContaining({ text: 'hello claude' }),
        }),
      ]);
    });

    // CC's "No response requested." on resume means the last turn was cut off: no bubble, read as
    // an interrupt.
    function makeResumePlaceholderLine(overrides: Record<string, unknown> = {}, text = 'No response requested.'): string {
      return JSON.stringify({
        type: 'assistant',
        uuid: 'ph-1',
        timestamp: '2026-11-23T19:44:00.000Z',
        message: {
          model: '<synthetic>', role: 'assistant', stop_reason: 'stop_sequence', stop_sequence: '',
          usage: { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
          content: [{ type: 'text', text }],
        },
        ...overrides,
      });
    }

    it("reads Claude Code's resume placeholder as an interrupt, not a reply", () => {
      const events = parseTranscriptLine(makeResumePlaceholderLine(), 'sess-1');
      expect(events).toEqual([
        expect.objectContaining({ type: 'user-interrupt', sessionId: 'sess-1', uuid: 'ph-1', data: { kind: 'plain' } }),
      ]);
    });

    it('reads the placeholder as an interrupt when its content is a plain string', () => {
      const line = JSON.parse(makeResumePlaceholderLine());
      line.message.content = 'No response requested.';
      expect(parseTranscriptLine(JSON.stringify(line), 'sess-1').map((e) => e.type)).toEqual(['user-interrupt']);
    });

    it('keeps a <synthetic> reply that only starts with the placeholder words visible', () => {
      const line = JSON.parse(makeResumePlaceholderLine());
      line.message.content.push({ type: 'text', text: ' More to say.' });
      expect(parseTranscriptLine(JSON.stringify(line), 'sess-1')[0]).toEqual(expect.objectContaining({ type: 'assistant-text' }));
    });

    it('keeps other <synthetic> replies visible (only the exact placeholder is hidden)', () => {
      const events = parseTranscriptLine(makeResumePlaceholderLine({}, 'Rebooting now — this session will drop.'), 'sess-1');
      expect(events.map((e) => e.type)).toEqual(['assistant-text', 'turn-complete']);
    });

    it('keeps a Claude Code error reply with the same words visible', () => {
      const events = parseTranscriptLine(makeResumePlaceholderLine({ isApiErrorMessage: true, error: 'server_error' }), 'sess-1');
      expect(events[0]).toEqual(expect.objectContaining({ type: 'assistant-text' }));
    });

    // The same words under the real model are hidden too, but end the turn without "Interrupted."
    function makeModelTaggedLine(text: string | object[] = 'No response requested.'): string {
      const line = JSON.parse(makeResumePlaceholderLine());
      line.message.model = 'claude-opus-5-5';
      line.message.stop_reason = 'end_turn';
      line.message.usage = { input_tokens: 10, output_tokens: 7 };
      line.message.content = typeof text === 'string' ? [{ type: 'text', text }] : text;
      return JSON.stringify(line);
    }

    it('hides a real-model reply that is only the placeholder words, and still ends the turn', () => {
      const events = parseTranscriptLine(makeModelTaggedLine(), 'sess-1');
      expect(events.map((e) => e.type)).toEqual(['turn-complete']);
      expect(events[0]).toEqual(expect.objectContaining({ data: expect.objectContaining({ stopReason: 'end_turn', usage: expect.objectContaining({ outputTokens: 7 }) }) }));
    });

    it('keeps a real-model reply visible when it says more than the placeholder words', () => {
      const events = parseTranscriptLine(makeModelTaggedLine('No response requested. But the build failed.'), 'sess-1');
      expect(events.map((e) => e.type)).toEqual(['assistant-text', 'turn-complete']);
    });

    it('keeps a real-model reply visible when it also calls a tool', () => {
      const events = parseTranscriptLine(makeModelTaggedLine([
        { type: 'text', text: 'No response requested.' },
        { type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } },
      ]), 'sess-1');
      expect(events.map((e) => e.type)).toEqual(['assistant-text', 'tool-use', 'turn-complete']);
    });

    it('treats interrupt text embedded in longer content as a normal user-message', () => {
      const events = parseTranscriptLine(
        makeUserLine('hey, [Request interrupted by user] btw'),
        'sess-1',
      );
      expect(events).toEqual([
        expect.objectContaining({ type: 'user-message' }),
      ]);
    });
  });

  // After /compact, CC's <local-command-stdout> echo must not be unwrapped: it made a fake user
  // bubble and left the chat stuck "thinking".
  describe('transcript-watcher local-command-stdout suppression', () => {
    it('emits NO events for the dimmed "Compacted (...)" stdout echo after /compact', () => {
      const line = JSON.stringify({
        type: 'user',
        promptId: 'pid-1',
        uuid: 'u-compact-stdout',
        timestamp: '2026-04-29T05:29:38.779Z',
        message: {
          role: 'user',
          // Exact shape CC v2.1.119 writes — ANSI [2m dim wrap around the inner text.
          content: '<local-command-stdout>[2mCompacted (ctrl+o to see full summary)[22m</local-command-stdout>',
        },
      });
      const events = parseTranscriptLine(line, 'sess-1');
      expect(events).toEqual([]);
    });

    it('strips <local-command-stderr> the same way', () => {
      const line = JSON.stringify({
        type: 'user',
        promptId: 'pid-1',
        uuid: 'u-stderr',
        message: { role: 'user', content: '<local-command-stderr>boom</local-command-stderr>' },
      });
      expect(parseTranscriptLine(line, 'sess-1')).toEqual([]);
    });
  });

  describe('transcript-watcher compact-summary forwarding', () => {
    it('emits compact-summary with the summary text from an isCompactSummary line', () => {
      const summary = 'Summary:\n1. Primary Request: do the thing\n2. Files: foo.ts';
      const line = JSON.stringify({
        type: 'user',
        isCompactSummary: true,
        isVisibleInTranscriptOnly: true,
        uuid: 'u-compact',
        timestamp: '2026-04-29T05:29:38.615Z',
        message: { role: 'user', content: summary },
      });
      const events = parseTranscriptLine(line, 'sess-1');
      expect(events).toEqual([
        expect.objectContaining({
          type: 'compact-summary',
          sessionId: 'sess-1',
          timestamp: Date.parse('2026-04-29T05:29:38.615Z'),
          data: { summary, sourceTimestamp: Date.parse('2026-04-29T05:29:38.615Z') },
        }),
      ]);
    });

    it('omits summary field on an isCompactSummary line with empty content', () => {
      const line = JSON.stringify({
        type: 'user',
        isCompactSummary: true,
        uuid: 'u-empty',
        message: { role: 'user', content: '' },
      });
      const events = parseTranscriptLine(line, 'sess-1');
      expect(events).toHaveLength(1);
      expect(events[0].type).toBe('compact-summary');
      expect(events[0].data).toEqual({ sourceTimestamp: 0 });
    });

    it('dates a summary written before its boundary by the boundary, once', () => {
      const tally = emptyTurnUsageTally();
      const boundary = JSON.stringify({ type: 'system', subtype: 'compact_boundary', uuid: 'b', timestamp: '2026-12-11T10:12:54.000Z' });
      const summary = (uuid: string, timestamp: string) => JSON.stringify({ type: 'user', isCompactSummary: true, uuid, timestamp, message: { role: 'user', content: 'S' } });
      expect(parseTranscriptLine(boundary, 'sess-1', tally)).toEqual([]);
      const [first] = parseTranscriptLine(summary('s1', '2026-12-11T10:06:32.000Z'), 'sess-1', tally);
      expect(first).toMatchObject({ timestamp: Date.parse('2026-12-11T10:12:54.000Z'), data: { sourceTimestamp: Date.parse('2026-12-11T10:12:54.000Z') } });
      // The boundary belongs to one summary: a later one with no boundary of its own keeps its own time.
      const [second] = parseTranscriptLine(summary('s2', '2026-12-11T09:00:00.000Z'), 'sess-1', tally);
      expect(second).toMatchObject({ data: { sourceTimestamp: Date.parse('2026-12-11T09:00:00.000Z') } });
    });

    it('keeps a summary\'s own time when it was written after its boundary', () => {
      const tally = emptyTurnUsageTally();
      parseTranscriptLine(JSON.stringify({ type: 'system', subtype: 'compact_boundary', uuid: 'b', timestamp: '2026-12-11T10:00:00.000Z' }), 'sess-1', tally);
      const [ev] = parseTranscriptLine(JSON.stringify({ type: 'user', isCompactSummary: true, uuid: 's', timestamp: '2026-12-11T10:01:30.000Z', message: { role: 'user', content: 'S' } }), 'sess-1', tally);
      expect(ev).toMatchObject({ data: { sourceTimestamp: Date.parse('2026-12-11T10:01:30.000Z') } });
    });
  });
});

// CC can write one prompt twice (after a stalled request: same parent, same text); show one.
describe('a prompt Claude Code wrote twice', () => {
  const line = (uuid: string, parentUuid: string, text: string, ts: string) => JSON.stringify({
    parentUuid, type: 'user', message: { role: 'user', content: text }, uuid, promptId: `p-${uuid}`, timestamp: ts,
    origin: { kind: 'human' }, promptSource: 'typed',
  });
  const userTexts = (lines: string[]) => {
    const tally = emptyTurnUsageTally();
    return lines.flatMap((l) => parseTranscriptLine(l, 'desk-1', tally)).filter((e) => e.type === 'user-message').map((e) => (e.data as { text: string }).text);
  };

  it('shows once when the second copy follows the same entry', () => {
    expect(userTexts([
      line('a', 'root', 'wyd', '2026-10-22T18:34:08.567Z'),
      line('b', 'root', 'wyd', '2026-10-22T18:35:06.923Z'),
    ])).toEqual(['wyd']);
  });

  it('still shows the same words typed again after the first', () => {
    expect(userTexts([
      line('a', 'root', 'wyd', '2026-10-22T18:34:08.567Z'),
      line('b', 'a', 'wyd', '2026-10-22T18:35:06.923Z'),
    ])).toEqual(['wyd', 'wyd']);
  });
});
