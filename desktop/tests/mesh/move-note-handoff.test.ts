// The one-time move note reaches each assistant beside its conversation, never as words the person typed, and the move's mark sits after the right message.
import fs from 'node:fs';
import { execFile } from 'node:child_process';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { withMoveMarks } from '../../src/main/move-marks-page';
import { HarnessSession } from '../../src/main/harness/harness-session';
import type { TranscriptEvent } from '../../src/shared/types';
import { makeOpts } from '../helpers/harness-fakes';
import { textChunks, finishChunk, stream, scriptedModel } from '../helpers/scripted-model';

const relay = path.resolve(__dirname, '../../hook-scripts/relay.js');
function start(source: string, file: string): Promise<string> {
  const pipe = process.platform === 'win32' ? `\\\\.\\pipe\\yc-note-${process.pid}` : path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'yc-pipe-')), 's');
  const server = net.createServer((c) => c.resume());
  return new Promise((resolve, reject) => server.listen(pipe, () => {
    const child = execFile(process.execPath, [relay], { env: { ...process.env, CLAUDE_DESKTOP_PIPE: pipe, YOUCODED_START_NOTE: file } },
      (err: Error | null, out: string) => { server.close(); if (err) reject(err); else resolve(out); });
    child.stdin!.end(JSON.stringify({ hook_event_name: 'SessionStart', source }));
  }));
}

describe('the move note at a Claude Code start', () => {
  it('is added on a resume, once: the file is gone for the next start and for programs the chat runs', async () => {
    const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'yc-note-')), 'note');
    fs.writeFileSync(file, 'This chat has moved to Laptop.');
    expect(await start('startup', file)).toBe('');
    expect(JSON.parse(await start('resume', file))).toEqual({ hookSpecificOutput: { hookEventName: 'SessionStart', additionalContext: 'This chat has moved to Laptop.' } });
    expect(fs.existsSync(path.dirname(file))).toBe(false);
    expect(await start('resume', file)).toBe('');
  }, 30_000);
});

describe('the mark in the history', () => {
  const ev = (uuid: string, type = 'assistant-text'): TranscriptEvent => ({ type, sessionId: 's', uuid, timestamp: 1, data: {} }) as TranscriptEvent;
  it('follows the whole message it names, and two moves at one place keep their order', () => {
    const got = withMoveMarks([ev('a'), ev('b'), ev('b', 'tool-use'), ev('c')], [{ id: 'm1', timestamp: 2, afterUuid: 'b', words: 'one' }, { id: 'm2', timestamp: 3, afterUuid: 'b', words: 'two' }], 's');
    expect(got.map((e) => e.uuid)).toEqual(['a', 'b', 'b', 'm1', 'm2', 'c']);
  });
  it('is left out of a page that does not hold its message', () => {
    expect(withMoveMarks([ev('a')], [{ id: 'm1', timestamp: 2, afterUuid: 'z', words: 'one' }], 's')).toHaveLength(1);
  });
});

describe('the move note with a built-in chat', () => {
  it('reaches the model before the first message only, and is never an event a screen draws', async () => {
    const reply = () => stream(...textChunks('a', 'ok'), finishChunk('stop', 1, 1));
    const model = scriptedModel([reply(), reply()]);
    const session = new HarnessSession(makeOpts({}), async () => model as any);
    const events: TranscriptEvent[] = []; session.on('transcript-event', (e: TranscriptEvent) => events.push(e));
    session.noteForNextMessage('This chat has moved to Laptop.');
    await session.send('one'); await session.send('two');
    const asked = JSON.stringify((model as any).doStreamCalls.at(-1).prompt);
    expect(asked.match(/This chat has moved/g)).toHaveLength(1);
    expect(asked.indexOf('This chat has moved')).toBeLessThan(asked.indexOf('one'));
    expect(JSON.stringify(events)).not.toContain('This chat has moved');
  });
});
