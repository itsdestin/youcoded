// A chat that was just resumed and sent nothing is not replying, however its file ends: a move would otherwise be
// refused with "a reply is running". Claude Code sometimes leaves out its "turn took" line, or is killed mid-reply.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionRecords } from '../src/main/session-record';
import { TranscriptWatcher } from '../src/main/transcript-watcher';

const S = 's1';
const line = (o: Record<string, unknown>): string => `${JSON.stringify({ sessionId: 'c1', timestamp: new Date().toISOString(), ...o })}\n`;
const asked = (n: number): string => line({ type: 'user', uuid: `u${n}`, promptId: `p${n}`, message: { role: 'user', content: 'hi' } });
const said = (n: number, stop: string | null): string => line({ type: 'assistant', uuid: `a${n}`, message: { id: `m${n}`, role: 'assistant', model: 'synthetic-model-1', stop_reason: stop, content: [{ type: 'text', text: 'ok' }] } });
const took = line({ type: 'system', subtype: 'turn_duration', uuid: 'td', durationMs: 5 });

describe('a resumed chat with nothing sent', () => {
  const made: Array<() => void> = [];
  afterEach(() => { while (made.length) made.pop()!(); });

  it.each([
    ['without the "turn took" line', asked(1) + said(1, 'end_turn')],
    ['cut off half way through a reply', asked(1) + said(1, 'end_turn') + took + asked(2) + said(2, null)],
    ['cut off while a tool ran', asked(1) + said(1, 'tool_use')],
  ])('is not replying when its file ends %s', async (_how, text) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'busy-resume-'));
    const file = path.join(dir, 'c1.jsonl');
    fs.writeFileSync(file, text);
    const records = new SessionRecords(); records.begin(S);
    const watcher = new TranscriptWatcher(dir, 20);
    let seen = 0;
    watcher.on('transcript-event', (e) => { seen++; records.note(S, 'transcript:event', e); });
    made.push(() => { watcher.stopWatching(S); fs.rmSync(dir, { recursive: true, force: true }); });
    watcher.startWatching(S, 'c1', dir, file);
    expect(records.busy(S).reply).toBe(false);
    // (what the resumed program writes afterwards is read; nothing of the history is)
    fs.appendFileSync(file, line({ type: 'system', subtype: 'info', uuid: 'later' }) + said(9, 'end_turn'));
    await vi.waitFor(() => expect(seen).toBeGreaterThan(0));
    expect(records.facts(S)?.working).toBe(false);
    expect(records.busy(S)).toEqual({ reply: false, waiting: false });
  });
});
