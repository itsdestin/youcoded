import { describe, expect, it } from 'vitest';
import { AcpRpcError, AgyProcessError } from '../src/main/agy/acp-types';
import fs from 'node:fs';
import path from 'node:path';
import { selectCacheReuse } from '../src/renderer/state/cache-reuse';
import { AcpTranslator, toolShape } from '../src/main/agy/acp-translator';
import type { TranscriptUsage } from '../src/shared/transcript-event-types';
import type { AcpSessionNotification } from '../src/main/agy/acp-types';
import { recordedUpdates } from './helpers/agy-acp-harness';

const make = () => { let n = 0; return new AcpTranslator({ sessionId: 'yc', now: () => 5, newUuid: () => `u${++n}`, model: 'gemini-4-hydrogen' }); };
const note = (update: Record<string, unknown>): AcpSessionNotification => ({ sessionId: 's', update: update as never });

describe('AcpTranslator', () => {
  it('merges streamed chunks of one agy step into one part and keeps different steps apart', () => {
    const tr = make();
    const events = recordedUpdates('s4').flatMap((u) => tr.update(u).events);
    const text = events.filter((e) => e.type === 'assistant-text');
    expect(text.map((e) => (e.data as { partId: string }).partId)).toEqual(['step-14', 'step-14']);
    expect(text.map((e) => (e.data as { text: string }).text).join('')).toContain('sleep 12 && echo first-done');
  });

  it('draws thoughts as thinking with their own part id, apart from the reply of the same step', () => {
    const tr = make();
    const thought = tr.update(note({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'hmm' }, messageId: 'step-2' })).events[0];
    const reply = tr.update(note({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' }, messageId: 'step-2' })).events[0];
    expect(thought).toMatchObject({ type: 'assistant-thinking', data: { text: 'hmm', partId: 'thought:step-2' } });
    expect((reply.data as { partId: string }).partId).toBe('step-2');
  });

  it('names an edit tool an Edit card from announce time and gives its result a before/after patch', () => {
    const tr = make();
    const out = [
      tr.update(note({ sessionUpdate: 'tool_call', toolCallId: 'c1', name: 'edit_file', kind: 'edit', status: 'in_progress', title: 'File a.txt', rawInput: { Path: '/p/a.txt', Target: 'two', Replacement: 'TWO' } })),
      tr.update(note({ sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed', kind: 'edit', content: [{ type: 'diff', path: '/p/a.txt', oldText: 'one\ntwo\n', newText: 'one\nTWO\n' }] })),
    ].flatMap((t) => t.events);
    expect(out[0]).toMatchObject({ type: 'tool-use', data: { toolName: 'Edit', toolInput: { file_path: '/p/a.txt' } } });
    expect(out[1].data).toMatchObject({ toolName: 'Edit', isError: false, structuredPatch: [{ oldLines: 2, newLines: 2, lines: [' one', '-two', '+TWO'] }] });
  });

  it('maps tool kinds to the tool names our cards already draw, and keeps unknown tools labelled', () => {
    expect(toolShape({ toolCallId: 'a', kind: 'execute', rawInput: { CommandLine: 'ls', toolSummary: 'List' } })).toMatchObject({ toolName: 'Bash', toolInput: { command: 'ls', description: 'List' } });
    expect(toolShape({ toolCallId: 'a', kind: 'read', rawInput: { Path: '/x' } })).toMatchObject({ toolName: 'Read', toolInput: { file_path: '/x' } });
    expect(toolShape({ toolCallId: 'a', kind: 'fetch', rawInput: { Url: 'https://e.test' } })).toMatchObject({ toolName: 'WebFetch', toolInput: { url: 'https://e.test' } });
    expect(toolShape({ toolCallId: 'a', kind: 'search', rawInput: { Query: 'q' } })).toMatchObject({ toolName: 'WebSearch' });
    expect(toolShape({ toolCallId: 'a', kind: 'other', name: 'brand_new_tool', title: 'Run brand_new_tool', rawInput: { a: 1 } })).toEqual({ toolName: 'brand_new_tool', toolInput: { a: 1 } });
    expect(toolShape({ toolCallId: 'a' }).toolName).toBe('Tool');
  });

  it('never takes a Bash command or a file path from the title: no real input means no command card', () => {
    // WHY not a Bash card with an empty command: the approval would show nothing to decide on.
    expect(toolShape({ toolCallId: 'a', kind: 'execute', name: 'run_command', title: 'Run rm -rf /' })).toEqual({ toolName: 'run_command', toolInput: { title: 'Run rm -rf /' } });
    expect(toolShape({ toolCallId: 'a', kind: 'edit', name: 'write_file', title: 'Write /etc/passwd' })).toEqual({ toolName: 'write_file', toolInput: { title: 'Write /etc/passwd' } });
  });

  it('the permission ask keeps agy\'s rawInput beside the shaped input, like the tool card does', () => {
    const tr = make();
    const rawInput = { CommandLine: 'ls -la', Cwd: '/p' };
    const ask = tr.permissionRequest(7, { sessionId: 'S', toolCall: { toolCallId: 'c', kind: 'execute', rawInput }, options: [] }).side.find((s) => s.kind === 'permission');
    expect(ask).toMatchObject({ ask: { toolInput: { command: 'ls -la', rawInput } } });
  });

  it('a failed tool is an error result; an update for a tool never announced adds a card and a result once', () => {
    const tr = make();
    const events = tr.update(note({ sessionUpdate: 'tool_call_update', toolCallId: 'late', kind: 'execute', status: 'failed', rawOutput: { output: 'boom' } })).events;
    expect(events.map((e) => e.type)).toEqual(['tool-use', 'tool-result']);
    expect(events[1].data).toMatchObject({ isError: true, toolResult: 'boom' });
    expect(tr.update(note({ sessionUpdate: 'tool_call_update', toolCallId: 'late', kind: 'execute', status: 'failed' })).events).toEqual([]);
  });

  it('keeps non-transcript updates out of the timeline and in the typed side output', () => {
    const tr = make();
    const all = recordedUpdates('s1').map((u) => tr.update(u));
    const kinds = all.flatMap((t) => t.side.map((s) => s.kind));
    expect(kinds).toEqual(expect.arrayContaining(['commands', 'usage', 'title']));
    expect(all.flatMap((t) => t.side).find((s) => s.kind === 'title')).toEqual({ kind: 'title', title: 'Replying With The Word Pong' });
    expect(all.flatMap((t) => t.events).map((e) => e.type)).toEqual(['assistant-text']);
    expect(tr.update(note({ sessionUpdate: 'current_mode_update', currentModeId: 'plan' })).side).toEqual([{ kind: 'mode', currentModeId: 'plan' }]);
    expect(tr.update(note({ sessionUpdate: 'plan', entries: [{ content: 'a' }] })).side).toEqual([{ kind: 'plan', entries: [{ content: 'a' }] }]);
    expect(tr.update(note({ sessionUpdate: 'agent_message_chunk', content: { type: 'image', data: '', mimeType: 'image/png' } })).events).toEqual([]);
  });

  it('maps every stop reason: cancelled interrupts, the rest complete the turn', () => {
    for (const reason of ['end_turn', 'max_tokens', 'max_turn_requests', 'refusal']) {
      const tr = make(); tr.beginPrompt();
      expect(tr.endPrompt({ stopReason: reason }).events[0]).toMatchObject({ type: 'turn-complete', data: { stopReason: reason, model: 'gemini-4-hydrogen' } });
    }
    const tr = make(); tr.beginPrompt();
    expect(tr.endPrompt({ stopReason: 'cancelled' }).events.map((e) => e.type)).toEqual(['user-interrupt']);
  });

  it('turns a failed prompt into a session-error that states what agy said, and the sign-in code into a plain line', () => {
    const tr = make(); tr.beginPrompt();
    expect(tr.promptFailed(new AcpRpcError(-32000, 'Authentication required')).events.at(-1)).toMatchObject({ type: 'session-error', data: { text: 'Antigravity says you are not signed in.' } });
    tr.beginPrompt();
    expect(tr.promptFailed(new AcpRpcError(-32603, 'internal')).events.at(-1)).toMatchObject({ type: 'session-error', data: { text: expect.stringContaining('internal') } });
  });

  it('a -32000 answer: the longer sign-in wording offers the sign-in too, and no link, code or command reaches the chat', () => {
    const failed = (message: string) => { const tr = make(); tr.beginPrompt(); return tr.promptFailed(new AcpRpcError(-32000, message)).events.at(-1)!.data as { text: string; errorCode?: string }; };
    const long = failed('Authentication required. Please visit the URL to log in: https://accounts.google.com/o/oauth2?code=abc');
    expect(long.errorCode).toBe('antigravity-signin-required');
    expect(long.text).toBe('Antigravity says you are not signed in.');
    for (const held of ['Go to https://example.com/x to continue', 'Run `agy login` in a terminal', 'Open accounts.google.com/o/oauth2?code=abc']) {
      const card = failed(held);
      expect(card.errorCode).toBeUndefined();
      expect(card.text).toBe('Antigravity reported an error: Its answer is not shown here because it has a link, a code or a command in it.');
    }
    const other = failed('This account is not eligible for Antigravity.');
    expect(other.errorCode).toBeUndefined();
    expect(other.text).toContain('This account is not eligible for Antigravity.');
    expect(failed('Authentication requirements changed').errorCode).toBeUndefined();
  });
});

describe('AcpTranslator endings the host must tell apart', () => {
  it('keeps agy\'s reason on a turn that ended early (refusal, max_tokens ...): the screen words it from there', () => {
    for (const reason of ['refusal', 'max_tokens', 'max_turn_requests', 'something_new']) {
      const tr = make(); tr.beginPrompt();
      expect(tr.endPrompt({ stopReason: reason })).toMatchObject({ events: [{ type: 'turn-complete', data: { stopReason: reason } }], side: [] });
    }
  });

  it('shows one session-error when a crash both rejects the prompt and reports the exit, in either order', () => {
    const died = new AgyProcessError('agy ACP exited (137)', 'exited');
    for (const order of ['prompt-first', 'exit-first'] as const) {
      const tr = make(); tr.beginPrompt();
      const calls = order === 'prompt-first'
        ? [() => tr.promptFailed(died), () => tr.processExited({ code: 137, signal: null })]
        : [() => tr.processExited({ code: 137, signal: null }), () => tr.promptFailed(died)];
      const errors = calls.flatMap((c) => c().events).filter((e) => e.type === 'session-error');
      expect(errors).toHaveLength(1);
    }
    // A protocol-level error the agent ANSWERED with is still reported by promptFailed.
    const tr = make(); tr.beginPrompt();
    expect(tr.promptFailed(new AcpRpcError(-32603, 'internal')).events.filter((e) => e.type === 'session-error')).toHaveLength(1);
  });

  // Only Antigravity's own report on a step it asked about says nobody answered; a command's own output that happens to quote it ran.
  it('says "no answer came in time" only for a step it asked about, from Antigravity\'s own report, never from a command\'s output', () => {
    const words = "permission check failed for unsandboxed \"x\": Permission prompt for action 'command' on target 'x' timed out waiting for user response after 60s";
    const finished = (tr: AcpTranslator, id: string, rawOutput: unknown, content: string) => tr.update(note({ sessionUpdate: 'tool_call_update', toolCallId: id, status: 'failed', kind: 'execute', rawOutput, content: [{ type: 'content', content: { type: 'text', text: content } }] })).events.find((e) => e.type === 'tool-result')!.data as { toolResult: string };
    const start = (tr: AcpTranslator, id: string) => tr.update(note({ sessionUpdate: 'tool_call', toolCallId: id, name: 'run_command', kind: 'execute', status: 'in_progress', rawInput: { CommandLine: 'x' } }));
    const ran = make(); start(ran, 'c1');
    expect(finished(ran, 'c1', `exit 1\n${words}`, `exit 1\n${words}`).toolResult).not.toBe('Not run: no answer came in time.');
    const asked = (id: string) => { const tr = make(); start(tr, id); tr.permissionRequest(1, { sessionId: 's', toolCall: { toolCallId: id, name: 'run_command', kind: 'execute', rawInput: { CommandLine: 'x' } }, options: [] } as never); return tr; };
    expect(finished(asked('c2'), 'c2', `output: ${words}`, words).toolResult).not.toBe('Not run: no answer came in time.');
    expect(finished(asked('c3'), 'c3', words, words).toolResult).toBe('Not run: no answer came in time.');
  });

  it('says a crash in plain words: never a signal\'s name, and what to do next', () => {
    const told = (info: { code: number | null; signal: NodeJS.Signals | null }) => make().processExited(info).events.map((e) => (e.data as { text: string }).text);
    expect(told({ code: null, signal: 'SIGKILL' })).toEqual(['Antigravity stopped unexpectedly. Send again to continue this chat.']);
    expect(told({ code: 137, signal: null })).toEqual(['Antigravity stopped unexpectedly (exit code 137). Send again to continue this chat.']);
    // WHY: 0 says nothing went wrong, so a number there only reads as a contradiction.
    expect(told({ code: 0, signal: null })).toEqual(['Antigravity stopped unexpectedly. Send again to continue this chat.']);
  });
});

describe('token counts', () => {
  // Recorded turns: agy's total is always input + output + cached reads, so its input leaves the cached part out. The app's `inputTokens`
  // is the whole prompt; without adding the two, the usage card read "100% reused" after every turn.
  it.each(['web.jsonl', 'code.jsonl', 'daemon.jsonl'])('%s: the share reused is of the whole prompt', (name) => {
    const answers = fs.readFileSync(path.join(__dirname, 'fixtures/agy', name), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).msg)
      .filter((m) => m?.result?.usage?.cachedReadTokens > 0).map((m) => m.result);
    expect(answers.length).toBeGreaterThan(0);
    for (const answer of answers) {
      const { totalTokens, outputTokens, cachedReadTokens } = answer.usage;
      const tr = make();
      tr.beginPrompt();
      const usage = (tr.endPrompt(answer).events[0].data as { usage: TranscriptUsage }).usage;
      expect(usage).toEqual({ inputTokens: totalTokens - outputTokens, outputTokens, cacheReadTokens: cachedReadTokens, cacheCreationTokens: 0 });
      expect(selectCacheReuse(usage, null).ratio).toBeLessThan(0.9);
    }
  });
});
