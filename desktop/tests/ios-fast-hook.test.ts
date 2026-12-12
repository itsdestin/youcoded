// The iPhone box's quick stand-in for `node` (ios/runtime/box/page/host-worker.mjs, FAST_NODE) does the job of
// desktop/hook-scripts/relay.js in shell. This pins that it sends what relay.js would send.
import { describe, it, expect, beforeAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';

const worker = path.join(__dirname, '../../ios/runtime/box/page/host-worker.mjs');
let dir: string; let script: string; let sent: string;

function run(input: string, env: Record<string, string>): string {
  fs.rmSync(sent, { force: true });
  const r = spawnSync('sh', [script, '/any/where/relay.js'], {
    input, env: { PATH: `${path.join(dir, 'bin')}:${process.env.PATH}`, ...env }, encoding: 'utf8',
  });
  expect(r.status).toBe(0);
  expect(r.stdout).toBe('');
  return fs.existsSync(sent) ? fs.readFileSync(sent, 'utf8') : '(nothing sent)';
}

describe.skipIf(process.platform === 'win32')('iPhone box: the quick hook relay', () => {
  beforeAll(() => {
    const src = fs.readFileSync(worker, 'utf8');
    const m = /const FAST_NODE = `([\s\S]*?)`;/.exec(src);
    expect(m).toBeTruthy();
    // The template's one placeholder is the port; its escapes are undone the way JavaScript would.
    const text = new Function('HOOK_TCP_PORT', 'return `' + m![1] + '`;')(5150) as string;
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-fast-hook-'));
    script = path.join(dir, 'node.sh'); sent = path.join(dir, 'sent.txt');
    fs.writeFileSync(script, text);
    fs.mkdirSync(path.join(dir, 'bin'));
    // A stand-in for `nc` that keeps what it was given.
    fs.writeFileSync(path.join(dir, 'bin', 'nc'), `#!/bin/sh\ncat > "${sent}"\n`, { mode: 0o755 });
  });

  const ids = { CLAUDE_DESKTOP_PIPE: '/tmp/x.sock', CLAUDE_DESKTOP_SESSION_ID: 'abc-123', CLAUDE_PID: '4242' };

  it('adds the session and process ids, as relay.js does, and ends with one newline', () => {
    const out = run('{"hook_event_name":"Stop","text":"a/b&c {d}"}', ids);
    expect(out.endsWith('\n') && !out.endsWith('\n\n')).toBe(true);
    expect(JSON.parse(out)).toEqual({ _desktop_session_id: 'abc-123', _claude_pid: '4242', hook_event_name: 'Stop', text: 'a/b&c {d}' });
  });
  it('keeps an empty message valid', () => {
    expect(JSON.parse(run('{}', ids))).toEqual({ _desktop_session_id: 'abc-123', _claude_pid: '4242' });
  });
  it('leaves out the process id when Claude Code gives none', () => {
    expect(JSON.parse(run('{"a":1}', { CLAUDE_DESKTOP_PIPE: 'x', CLAUDE_DESKTOP_SESSION_ID: 'abc-123' }))).toEqual({ _desktop_session_id: 'abc-123', a: 1 });
  });
  it('sends the message untouched without a session id, and what is not JSON as it is', () => {
    expect(run('{"a":1}', { CLAUDE_DESKTOP_PIPE: 'x' })).toBe('{"a":1}\n');
    expect(run('not json', ids)).toBe('not json\n');
  });
  it('does nothing when the app gave no socket, like relay.js', () => {
    expect(run('{"a":1}', {})).toBe('(nothing sent)');
  });
});
