#!/usr/bin/env node
// Does Windows ConPTY pass bracketed-paste markers through to the child's input? When Claude Code is
// busy, body and \r arrive together and \r becomes a newline; markers would prevent that.
//   node test-conpty/harness.mjs

import pty from 'node-pty';
import path from 'node:path';
import fs from 'node:fs';
import url from 'node:url';

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));
const CHILD = path.join(__dirname, 'child.mjs');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function runScenario(name, opts) {
  const logFile = path.join(__dirname, `log-${name}.txt`);
  fs.writeFileSync(logFile, '');

  const child = pty.spawn(process.execPath, [CHILD], {
    name: 'xterm-256color',
    cols: 120,
    rows: 30,
    cwd: __dirname,
    env: { ...process.env, LOG_FILE: logFile, SLOW: opts.slow ? '1' : '0' },
  });

  // Drain child stdout so ConPTY doesn't block — not logged, we only care
  // about what the child READ.
  child.onData(() => {});

  // Let the child attach and enter raw mode; wait longer in SLOW mode so writes land while it is busy.
  await sleep(100);

  await opts.write(child);

  // Wait long enough for a SLOW child to unblock (2s) plus drain margin.
  await sleep(opts.slow ? 3500 : 1500);

  try { child.kill(); } catch {}
  await sleep(100);

  const log = fs.readFileSync(logFile, 'utf8');
  console.log(`\n=== ${name}${opts.slow ? ' [SLOW child]' : ''} ===`);
  console.log(log);
  return log;
}

async function main() {
  console.log(`node-pty harness — platform=${process.platform} node=${process.version}`);

  // A: Atomic write to idle child. Baseline — should trivially succeed.
  await runScenario('A-atomic-idle', {
    write: (c) => c.write('\x1b[200~hello\x1b[201~\r'),
  });

  // B: one write, busy child.
  await runScenario('B-atomic-busy', {
    slow: true,
    write: (c) => c.write('\x1b[200~hello\x1b[201~\r'),
  });

  // C: split writes, busy child.
  await runScenario('C-split-busy', {
    slow: true,
    write: async (c) => {
      c.write('\x1b[200~');
      await sleep(50);
      c.write('hello world this is a longer body to force chunking-like pacing');
      await sleep(50);
      c.write('\x1b[201~');
      await sleep(50);
      c.write('\r');
    },
  });

  // D: the failure itself: no markers, 600ms gap, busy child.
  await runScenario('D-body-cr-busy', {
    slow: true,
    write: async (c) => {
      c.write('hello');
      await sleep(600);
      c.write('\r');
    },
  });

  // E: a 300-character body with markers: truncation could lose the end marker.
  const longBody = 'x'.repeat(300);
  await runScenario('E-atomic-long-busy', {
    slow: true,
    write: (c) => c.write('\x1b[200~' + longBody + '\x1b[201~\r'),
  });

  // F: Long body with markers but body is chunked (matches planned worker
  // logic exactly — markers as single writes, body in 64-byte chunks).
  await runScenario('F-split-long-busy', {
    slow: true,
    write: async (c) => {
      c.write('\x1b[200~');
      await sleep(50);
      const CHUNK = 64;
      for (let i = 0; i < longBody.length; i += CHUNK) {
        c.write(longBody.slice(i, i + CHUNK));
        await sleep(50);
      }
      c.write('\x1b[201~');
      await sleep(50);
      c.write('\r');
    },
  });

  console.log('\n=== INTERPRETATION ===');
  console.log('Look at each scenario\'s READ lines:');
  console.log('  - "1b 5b 32 30 30 7e" = \\x1b[200~ (paste start marker)');
  console.log('  - "1b 5b 32 30 31 7e" = \\x1b[201~ (paste end marker)');
  console.log('  - "0d" = \\r (submit)');
  console.log('If markers appear intact in READs, bracketed paste is viable.');
  console.log('If they\'re split into per-char keystrokes or rewritten, it isn\'t.');
}

main().catch((e) => { console.error(e); process.exit(1); });
