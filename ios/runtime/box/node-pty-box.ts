// node-pty-box.ts — stands in for the terminal library (node-pty) inside the backend's terminal worker when the
// program runs in the box (bridge.ts has the design). The iPhone build points the worker's `require('node-pty')`
// here, so pty-worker.js — the submit protocol, output braking, the queue lease — runs unchanged.
//
// Wire, over one WebSocket per session (bridge.ts joins it to the page's end):
//   to the box:    text JSON { t:'spawn', file, args, cwd, env, cols, rows } | { t:'resize', cols, rows }
//                  | { t:'kill', signal } | { t:'pause' } | { t:'resume' };   binary = what is typed
//   from the box:  text JSON { t:'spawned', pid } | { t:'exit', code, signal } | { t:'error', message };
//                  binary = what the program prints
import WebSocket from 'ws';
import { StringDecoder } from 'string_decoder';
import { workerData } from 'worker_threads';
import { BOX_HOOK_SOCKET, BOX_OPENER } from './node-pty-box-names';

interface Where { port: number; token: string; id: string; home: string }
type Listener<T> = (v: T) => void;

let spawnedOk!: (pid: number) => void;
/** Settles with the program's process number in the box. The thread holds the worker's "spawned" message for it,
 *  because node-pty knows the number at once and the worker reports it at once; here it arrives a moment later. */
export const whenSpawned = new Promise<number>((ok) => { spawnedOk = ok; });

// WHY only these: the worker hands over the BACKEND's whole environment, which on an iPhone describes the phone
// (its folders, its Node), not the box's Linux. Only what Claude Code and the app's hook scripts read is carried in.
const CARRIED = /^(CLAUDE_|YOUCODED_|ANTHROPIC_|DISABLE_|MCP_|ENABLE_|MAX_|BASH_)/;

export function spawn(file: string, args: string[], o: { cols?: number; rows?: number; cwd?: string; env?: Record<string, string | undefined> }) {
  const at = workerData as Where;
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(o.env ?? {})) if (typeof v === 'string' && CARRIED.test(k)) env[k] = v;
  // The box's own Claude Code lives on the box's disk (/home/user/.local/bin), while HOME is the shared folder.
  Object.assign(env, {
    // BROWSER: how a page Claude Code wants opened (its sign-in) reaches the phone's browser (register.ts).
    HOME: at.home, SHELL: '/bin/bash', BROWSER: BOX_OPENER, COLORTERM: 'truecolor', LANG: 'C.UTF-8', DISABLE_AUTOUPDATER: '1',
    PATH: '/home/user/.local/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin:/usr/lib/kw/bin',
  });
  // WHY: the app's hook scripts (permission prompts, session start) dial the socket named here. The phone's own
  // socket is out of the box's reach, so a Claude Code session is pointed at the box-side one that tunnels to the
  // app (bridge.ts `tunnel`). Only sessions get it, as elsewhere: a plain shell must not report as a session.
  if (env.CLAUDE_DESKTOP_SESSION_ID) env.CLAUDE_DESKTOP_PIPE = BOX_HOOK_SOCKET; else delete env.CLAUDE_DESKTOP_PIPE;
  const ws = new WebSocket(`ws://127.0.0.1:${at.port}/pty-host?token=${at.token}&id=${encodeURIComponent(at.id)}`);
  const data: Listener<string>[] = []; const exit: Listener<{ exitCode: number; signal?: number }>[] = [];
  const decoder = new StringDecoder('utf8');
  const early: (string | Buffer)[] = [];
  let open = false; let ended = false; let pid = 0;
  let cols = o.cols ?? 80; let rows = o.rows ?? 24;
  const send = (m: string | Buffer) => { if (open && ws.readyState === 1) ws.send(m); else if (!ended) early.push(m); };
  const end = (exitCode: number, signal?: number) => {
    if (ended) return; ended = true;
    const rest = decoder.end(); if (rest) for (const cb of data) cb(rest);
    for (const cb of exit) cb({ exitCode, signal });
  };
  send(JSON.stringify({ t: 'spawn', file, args, cwd: o.cwd, env, cols, rows }));
  ws.on('open', () => { open = true; for (const m of early) ws.send(m); early.length = 0; });
  ws.on('message', (raw: Buffer, binary: boolean) => {
    if (binary) { const s = decoder.write(raw); if (s) for (const cb of data) cb(s); return; }
    let m: any; try { m = JSON.parse(raw.toString()); } catch { return; }
    if (m.t === 'spawned') { pid = m.pid; spawnedOk(pid); }
    else if (m.t === 'exit') end(typeof m.code === 'number' ? m.code : 1, m.signal || undefined);
    else if (m.t === 'error') { console.error(`[box] ${m.message}`); for (const cb of data) cb(`\r\n${m.message}\r\n`); end(1); }
  });
  // The box went away with the program still running (page closed or ended by iOS): report it as a failed exit, so
  // the session shows as ended rather than hanging.
  ws.on('close', () => end(1));
  ws.on('error', () => end(1));
  return {
    get pid() { return pid; }, get cols() { return cols; }, get rows() { return rows; },
    write: (s: string) => send(Buffer.from(s, 'utf8')),
    resize: (c: number, r: number) => { cols = c; rows = r; send(JSON.stringify({ t: 'resize', cols: c, rows: r })); },
    kill: (signal?: string) => send(JSON.stringify({ t: 'kill', signal })),
    pause: () => send(JSON.stringify({ t: 'pause' })),
    resume: () => send(JSON.stringify({ t: 'resume' })),
    onData: (cb: Listener<string>) => { data.push(cb); return { dispose: () => { const i = data.indexOf(cb); if (i >= 0) data.splice(i, 1); } }; },
    onExit: (cb: Listener<{ exitCode: number; signal?: number }>) => { exit.push(cb); return { dispose: () => { const i = exit.indexOf(cb); if (i >= 0) exit.splice(i, 1); } }; },
  };
}
