#!/usr/bin/env node
// Stands in for `agy` on PATH and passes everything through to the real one, writing down the ACP conversation.
// WHY a separate program and not a hook inside the app: the app must run exactly the code it ships; it cannot tell this from `agy`.
// Started by the small `agy` script run.mjs writes: record.mjs <real agy> <recordings folder> <agy arguments…>
// Each `agy acp` gets one file, in the shape of tests/fixtures/agy/*.jsonl: {t, dir: in|out|err|exit, msg}. `in` = agy said it.
// The name starts with the time, so `ls` lists them in the order they started; `<name>.pid` holds the REAL agy's pid (the kill test).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const [real, folder, ...args] = process.argv.slice(2);
const t0 = Date.now();
if (args[0] !== 'acp') {
  // plugin, usage, --version: noted by name, not recorded.
  fs.appendFileSync(path.join(folder, 'commands.log'), `${new Date().toISOString()} ${args.slice(0, 3).join(' ')}\n`);
  const p = spawn(real, args, { stdio: 'inherit' });
  p.on('exit', (code, signal) => { if (signal) process.kill(process.pid, signal); else process.exit(code ?? 1); });
} else {
  const base = path.join(folder, `${t0}-${process.pid}`);
  const file = fs.openSync(`${base}.jsonl`, 'a');
  // WHY here too and not only when a recording is saved: a credential must never reach the disk in the first place.
  const write = (dir, msg) => fs.writeSync(file, `${JSON.stringify({ t: Date.now() - t0, dir, msg }).replace(/("(?:access|refresh|id)_?token"\s*:\s*")[^"]+/gi, '$1<removed>')}\n`);
  const lines = (dir) => {
    let buffer = '';
    return (chunk) => {
      buffer += chunk;
      for (let i; (i = buffer.indexOf('\n')) >= 0; buffer = buffer.slice(i + 1)) {
        const line = buffer.slice(0, i);
        if (!line.trim()) continue;
        try { write(dir, JSON.parse(line)); } catch { write('err', `not JSON (${dir}): ${line.slice(0, 300)}`); }
      }
    };
  };
  const p = spawn(real, args, { stdio: ['pipe', 'pipe', 'pipe'] }); // same process group as this one, so the app's group kill reaches both
  fs.writeFileSync(`${base}.pid`, String(p.pid));
  const out = lines('out'), into = lines('in');
  process.stdin.setEncoding('utf8'); p.stdout.setEncoding('utf8'); p.stderr.setEncoding('utf8');
  process.stdin.on('data', (d) => { out(d); p.stdin.write(d); });
  process.stdin.on('end', () => p.stdin.end());
  p.stdin.on('error', () => { /* benign: it has gone; its exit below says so */ });
  p.stdout.on('data', (d) => { into(d); process.stdout.write(d); });
  p.stderr.on('data', (d) => { write('err', d.slice(0, 800)); process.stderr.write(d); });
  p.on('close', (code, signal) => {
    write('exit', { code, signal });
    if (signal) process.kill(process.pid, signal); else process.exit(code ?? 1);
  });
}
