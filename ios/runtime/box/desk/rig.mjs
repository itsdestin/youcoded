// desk/rig.mjs — tests the box bridge on a computer, with Chromium standing in for the phone's hidden page.
// Run through the desk's stand-in for the app (it serves the page files and carries the box's internet):
//   RIG=ios/runtime/box/desk/rig.mjs PAGE=host.html BOX_HOME=<an empty folder outside /tmp> \
//     node ios/runtime/box/desk/server.mjs <unkernel dist folder> <alpine image>
// It builds bridge.ts and pty-thread.ts the way the iPhone build does (the terminal library swapped for the box),
// starts the bridge, and once the box is ready checks: one-off commands, then a shell session driven by the
// backend's real terminal worker (short send, long send, resize, end), then Claude Code's first screen.
import path from 'node:path'; import os from 'node:os'; import fs from 'node:fs';
import { Worker } from 'node:worker_threads'; import { createRequire } from 'node:module';
const here = path.dirname(new URL(import.meta.url).pathname);
const require = createRequire(path.join(here, '../../'));
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'box-rig-'));
const home = process.env.BOX_HOME;
let bridge; let tunnelled = ''; let openedUrl = '';

export async function before() {
  if (!home) throw new Error('BOX_HOME is required');
  const { build } = require('esbuild');
  const common = { bundle: true, platform: 'node', target: 'node18', format: 'cjs', nodePaths: [path.join(here, '../../../../desktop/node_modules')], logLevel: 'warning' };
  await build({ ...common, entryPoints: [path.join(here, '../bridge.ts')], outfile: path.join(out, 'bridge.cjs') });
  await build({ ...common, entryPoints: [path.join(here, '../pty-thread.ts')], outfile: path.join(out, 'pty-thread.cjs'), alias: { 'node-pty': path.join(here, '../node-pty-box.ts') } });
  bridge = await require(path.join(out, 'bridge.cjs')).startBoxBridge({
    home, log: (l) => console.log(l),
    // Stands in for the app's hook relay: notes what arrives, and answers a line that asks (a permission prompt does).
    onTunnel: (name, c) => { c.setEncoding('utf8'); if (name === 'open') { c.on('data', (d) => { openedUrl += d; }); return; } c.on('data', (d) => { tunnelled += d; if (d.includes('"ask"')) { c.write('{"answer":42}\n'); c.end(); } }); },
  });
  return `bridge=${bridge.port}&btoken=${bridge.token}&home=${encodeURIComponent(home)}&mem=${process.env.MEM || 1024}${process.env.CPUS ? '&cpus=' + process.env.CPUS : ''}`;
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
function session(id) {
  const w = new Worker(path.join(out, 'pty-thread.cjs'), {
    workerData: { port: bridge.port, token: bridge.token, id, home },
    // An empty PATH, as on the phone: the worker then passes program names through instead of finding this computer's.
    env: { ...process.env, PATH: '' },
  });
  const s = { w, text: '', msgs: [], exit: null };
  w.on('message', (m) => { if (m.type === 'data') { s.text += m.data; w.postMessage({ type: 'ack', chars: m.data.length }); } else { s.msgs.push(m); } });
  w.on('error', (e) => console.log(`[${id}] thread error`, e.message));
  w.on('exit', (c) => { s.exit = c; });
  s.until = async (test, ms = 60000) => { const end = Date.now() + ms; while (Date.now() < end) { if (test()) return true; await wait(200); } return false; };
  return s;
}
const check = (name, ok, extra = '') => console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
// eslint-disable-next-line no-control-regex
const plain = (s) => s.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*\x07|\x1b[=>]/g, '');

export async function after() {
  const r = await bridge.ready.catch((e) => ({ failed: e.message }));
  check('box ready', !r.failed, JSON.stringify(r));
  // RIG_CMD="<shell command>": run just that in the box (in the shared home), print what it says, and stop.
  // For asking the box a question from the desk without running the whole list.
  if (process.env.RIG_CMD) {
    const r2 = await bridge.exec('sh', ['-c', process.env.RIG_CMD], { cwd: home, timeoutMs: Number(process.env.RIG_CMD_MIN || 5) * 60000 }).catch((e) => ({ code: -1, stdout: '', stderr: e.message }));
    console.log(`RIG_CMD exit ${r2.code}\n${r2.stdout}\n${r2.stderr}`);
    bridge.close(); return;
  }
  if (r.failed) return;
  const v = await bridge.exec('claude', ['--version']);
  check('claude --version', v.code === 0 && /Claude Code/.test(v.stdout), v.stdout.trim());
  const a = await bridge.exec('claude', ['auth', 'status']).catch((e) => ({ stdout: '', stderr: e.message, code: -1 }));
  check('claude auth status answers', /loggedIn/.test(a.stdout), `${a.stdout.trim().replace(/\s+/g, ' ').slice(0, 120)} (exit ${a.code})`);
  fs.writeFileSync(path.join(home, 'from-host.txt'), 'seen by the box\n');
  const c = await bridge.exec('cat', [path.join(home, 'from-host.txt')]);
  check('box reads a file the app wrote', c.stdout.trim() === 'seen by the box');

  const tun = await bridge.tunnel('/tmp/youcoded-hooks.sock', 'hooks', 5100).then(() => bridge.tunnel('/tmp/youcoded-open.sock', 'open', 5101)).then(() => 'ok', (e) => e.message);
  check('the box opens the hook socket', tun === 'ok', tun);
  const dial = (line, wait) => `const net=require('net');const c=net.createConnection('/tmp/youcoded-hooks.sock',()=>{${wait ? `c.write(${JSON.stringify(line + '\n')});c.on('data',d=>process.stdout.write(d));c.on('end',()=>process.exit(0))` : `c.end(${JSON.stringify(line + '\n')},()=>process.exit(0))`}});c.on('error',e=>{console.log('ERR',e.message);process.exit(1)})`;
  await bridge.exec('node', ['-e', dial('{"event":"fire-and-forget"}', false)]);
  await wait(1500);
  check('a hook script\'s message reaches the app', tunnelled.includes('fire-and-forget'), tunnelled.trim().slice(0, 80));
  const asked = await bridge.exec('node', ['-e', dial('{"ask":true}', true)], { timeoutMs: 20000 }).catch((e) => ({ stdout: '', stderr: e.message }));
  check('a hook script that waits gets the app\'s answer', asked.stdout.includes('"answer":42'), (asked.stdout || asked.stderr).trim() + ' | app saw: ' + tunnelled.trim().slice(-60));

  // Sign-in: Claude Code must hand its automatic sign-in page to the app, and the port it waits on must be
  // reachable from outside the box (the phone's browser comes back to it).
  const lg = session('desk-login');
  lg.w.postMessage({ type: 'spawn', command: 'claude', args: ['auth', 'login'], cwd: home, cols: 120, rows: 30 });
  check('sign-in hands its page to the app', await lg.until(() => /redirect_uri=http%3A%2F%2Flocalhost%3A\d+/.test(openedUrl), 60000), openedUrl.slice(0, 60));
  const port = Number(/localhost%3A(\d+)/.exec(openedUrl)?.[1] || 0);
  const answer = await bridge.dial(port).then((c) => new Promise((ok) => { let got = ''; c.on('data', (d) => { got += d; }); c.on('close', () => ok(got)); c.write('GET /callback?code=desk&state=wrong HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n'); setTimeout(() => ok(got), 8000); }), (e) => 'dial failed: ' + e.message);
  check('the port sign-in waits on answers from outside the box', /^HTTP\/1\.1 \d+/.test(answer), answer.split('\r\n')[0]);
  lg.w.postMessage({ type: 'kill' });

  const sh = session('desk-shell');
  sh.w.postMessage({ type: 'spawn', command: 'bash', args: ['--norc'], cwd: home, cols: 100, rows: 30 });
  check('shell spawned with a process number', await sh.until(() => sh.msgs.some((m) => m.type === 'spawned' && m.pid > 0)), JSON.stringify(sh.msgs.find((m) => m.type === 'spawned')));
  sh.w.postMessage({ type: 'input', data: 'echo short-$((40+2)); pwd\r' });
  check('short send runs', await sh.until(() => /short-42/.test(sh.text)));
  check('session starts in the asked folder', plain(sh.text).includes('\n' + home) || plain(sh.text).includes(home + '\r'));
  const long = 'echo ' + 'abcdefghij'.repeat(12) + '-$((1000+234))';
  sh.w.postMessage({ type: 'input', data: long + '\r' });
  check('long send (echo-driven) runs', await sh.until(() => /abcdefghij-1234/.test(sh.text), 20000));
  sh.w.postMessage({ type: 'resize', cols: 72, rows: 20 });
  sh.w.postMessage({ type: 'input', data: 'stty size\r' });
  check('resize reaches the box', await sh.until(() => /20 72/.test(sh.text)));
  // Leaving the app: iOS cuts every connection of the page while the box is only paused. Nothing may end: the
  // session carries on, a file it holds open stays open, and a command that was running still answers.
  sh.w.postMessage({ type: 'input', data: 'exec 9>held.txt; echo before >&9\r' });
  const slow = bridge.exec('sh', ['-c', 'sleep 4; echo slept-ok'], { timeoutMs: 40000 }).then((r) => r.stdout.trim(), (e) => 'failed: ' + e.message);
  await wait(1000);
  bridge.cutPageConnections();
  await wait(300);
  const during = await bridge.exec('sh', ['-c', 'echo asked-while-cut'], { timeoutMs: 30000 }).then((r) => r.stdout.trim(), (e) => 'failed: ' + e.message);
  check('a command asked while the line is cut runs once it is back', during === 'asked-while-cut', during);
  check('a command that was running through the cut still answers', (await slow) === 'slept-ok', await slow);
  sh.w.postMessage({ type: 'input', data: 'echo after >&9; echo back-$((50+5)); cat held.txt | tr "\\n" "+"\r' });
  check('a session carries on after the cut', await sh.until(() => /back-55/.test(sh.text), 20000), plain(sh.text).trim().slice(-80));
  check('a file held open through the cut is still written', await sh.until(() => /before\+after\+/.test(sh.text), 10000) && fs.readFileSync(path.join(home, 'held.txt'), 'utf8') === 'before\nafter\n');
  check('the session did not end', !sh.msgs.some((m) => m.type === 'exit') && sh.exit === null);
  // The third cut takes the thread's end of the session too (whether iOS does is not known).
  bridge.cutPageConnections(); await wait(1500); bridge.cutPageConnections(true);
  sh.w.postMessage({ type: 'input', data: 'echo twice-$((60+6))\r' });
  check('and again after two more cuts', await sh.until(() => /twice-66/.test(sh.text), 20000));
  sh.w.postMessage({ type: 'input', data: 'exec 9>&-; rm -f held.txt\r' });
  sh.w.postMessage({ type: 'input', data: 'exit 7\r' });
  check('exit code comes back', await sh.until(() => sh.msgs.some((m) => m.type === 'exit')), JSON.stringify(sh.msgs.find((m) => m.type === 'exit')));
  check('thread ends with the session', await sh.until(() => sh.exit !== null, 5000), `thread exit ${sh.exit}`);

  // A session whose folder is NOT under home (on the phone: a chat with no folder lives in the app's private data,
  // at a path with spaces). Build 21 ended such sessions at once; the folder must be shared first.
  const outside = path.join(path.dirname(home), 'Application Support', 'No folder ' + process.pid);
  fs.mkdirSync(outside, { recursive: true });
  const un = session('desk-unshared');
  un.w.postMessage({ type: 'spawn', command: 'bash', args: ['--norc'], cwd: outside, cols: 100, rows: 30 });
  await un.until(() => un.msgs.some((m) => m.type === 'exit') || /\$ $/.test(plain(un.text)), 15000);
  console.log('note: unshared folder -> ' + JSON.stringify(un.msgs.filter((m) => m.type !== 'data').slice(-2)) + ' ' + plain(un.text).trim().slice(0, 120));
  un.w.postMessage({ type: 'kill' });
  const shared = await bridge.share(outside).then(() => 'ok', (e) => e.message);
  check('a folder outside home can be shared with the box', shared === 'ok', shared);
  const os2 = session('desk-outside');
  os2.w.postMessage({ type: 'spawn', command: 'bash', args: ['--norc'], cwd: outside, cols: 100, rows: 30 });
  os2.w.postMessage({ type: 'input', data: 'pwd; echo made > from-box.txt; echo wrote-$?\r' });
  check('a session starts in the shared outside folder', await os2.until(() => /wrote-0/.test(os2.text), 20000) && plain(os2.text).includes(outside), plain(os2.text).trim().slice(-120));
  check('what it writes there lands on the real disk', fs.existsSync(path.join(outside, 'from-box.txt')));
  os2.w.postMessage({ type: 'kill' });
  fs.rmSync(outside, { recursive: true, force: true });

  const cc = session('desk-claude');
  cc.w.postMessage({ type: 'spawn', command: 'claude', args: [], cwd: home, cols: 100, rows: 30, sessionId: 'desk-claude', pipeName: '' });
  const drawn = await cc.until(() => /Claude Code|Choose the text style|Select login method|Welcome/i.test(plain(cc.text)), 90000);
  check('Claude Code draws its first screen', drawn, plain(cc.text).replace(/\s+/g, ' ').trim().slice(0, 160));
  cc.w.postMessage({ type: 'kill' });
  check('kill ends the Claude Code session', await cc.until(() => cc.exit !== null, 10000), `thread exit ${cc.exit}`);
  bridge.close();
}
