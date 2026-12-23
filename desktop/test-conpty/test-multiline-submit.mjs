#!/usr/bin/env node
// With "body\n" stuck in the input bar, does a bare \r submit it? useSubmitConfirmation's retry
// depends on it. A submit is detected from a transcript user entry. Negligible cost.
//   node test-conpty/test-multiline-submit.mjs

import pty from 'node-pty';
import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';
import url from 'node:url';

const __dirname = path.dirname(url.fileURLToPath(import.meta.url));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// --- helpers --------------------------------------------------------------

function resolveClaudeCommand() {
  const exts = process.platform === 'win32'
    ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').toLowerCase().split(';')
    : [''];
  const dirs = (process.env.PATH || '').split(path.delimiter);
  for (const dir of dirs) {
    for (const ext of exts) {
      const full = path.join(dir, 'claude' + ext);
      if (fs.existsSync(full)) return full;
    }
  }
  throw new Error('claude not found on PATH');
}

function projectSlug(cwd) {
  // Verified against ~/.claude/projects/: `C:\Users\<username>` → `C--Users-<username>`.
  return cwd.replace(/[\\/:]/g, '-');
}

function pretrustCwd(cwd) {
  // Pre-trust the folder so the trust dialog cannot eat the input; paths are stored with forward slashes.
  const cfgPath = path.join(os.homedir(), '.claude.json');
  if (!fs.existsSync(cfgPath)) return;
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  cfg.projects = cfg.projects || {};
  const fwd = cwd.replace(/\\/g, '/');
  cfg.projects[fwd] = { ...(cfg.projects[fwd] || {}), hasTrustDialogAccepted: true };
  fs.writeFileSync(cfgPath, JSON.stringify(cfg, null, 2));
}

function listTranscripts(projectsRoot, slug) {
  const dir = path.join(projectsRoot, slug);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((n) => n.endsWith('.jsonl'))
    .map((n) => path.join(dir, n));
}

function transcriptHasUserMessage(filePath, expectedText) {
  if (!fs.existsSync(filePath)) return null;
  const content = fs.readFileSync(filePath, 'utf8');
  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    let parsed;
    try { parsed = JSON.parse(line); } catch { continue; }
    if (parsed.type !== 'user') continue;
    const messageObj = parsed.message || parsed;
    let text = '';
    if (typeof messageObj.content === 'string') text = messageObj.content;
    else if (Array.isArray(messageObj.content)) {
      for (const block of messageObj.content) {
        if (block && typeof block.text === 'string') text += block.text;
      }
    } else if (typeof messageObj.text === 'string') text = messageObj.text;
    if (text.includes(expectedText)) return { matched: true, text };
  }
  return { matched: false, text: null };
}

// Strip ANSI escape sequences for text-based marker detection. Heavy-handed
// but adequate — we just need substring presence/absence, not formatting.
function stripAnsi(s) {
  // CSI, OSC and two-byte escapes.
  return s
    .replace(/\[[0-9;?]*[a-zA-Z]/g, '')
    .replace(/\][^]*(|\\)/g, '')
    .replace(/./g, '');
}

// --- test runner ----------------------------------------------------------

async function runOneTest(name, opts) {
  console.log(`\n${'='.repeat(70)}\n=== ${name}\n${'='.repeat(70)}`);

  const stamp = Date.now() + '-' + Math.random().toString(36).slice(2, 8);
  const cwd = path.join(os.tmpdir(), `cc-multiline-test-${stamp}`);
  fs.mkdirSync(cwd, { recursive: true });
  pretrustCwd(cwd);
  const projectsRoot = path.join(os.homedir(), '.claude', 'projects');
  const slug = projectSlug(cwd);
  console.log(`cwd:  ${cwd}`);
  console.log(`slug: ${slug}`);

  const claude = resolveClaudeCommand();

  const outChunks = [];
  const startNs = process.hrtime.bigint();
  const ms = () => (Number(process.hrtime.bigint() - startNs) / 1e6).toFixed(0);
  let buffer = ''; // accumulating ANSI-stripped stdout for marker matching

  const child = pty.spawn(claude, [], {
    name: 'xterm-256color',
    cols: 120,
    rows: 30,
    cwd,
    env: { ...process.env },
  });

  child.onData((data) => {
    outChunks.push({ t: ms(), data });
    buffer += stripAnsi(data);
    if (buffer.length > 50000) buffer = buffer.slice(-50000); // bound memory
  });

  // Accept the trust prompt, then wait for the welcome screen.
  console.log(`[${ms()}ms] waiting for ready (trust prompt or welcome)...`);
  const readyDeadline = Date.now() + 20000;
  let trustHandled = false;
  let welcomeSeen = false;
  // Words are separated by cursor moves, so match single words.
  while (Date.now() < readyDeadline) {
    if (!trustHandled && /trust/i.test(buffer) && /folder/i.test(buffer)) {
      console.log(`[${ms()}ms] trust prompt detected — accepting with \\r`);
      child.write('\r');
      trustHandled = true;
      buffer = '';
      await sleep(1200);
      continue;
    }
    if (/Welcome|Tips|Recent\s*activity/i.test(buffer)) {
      welcomeSeen = true;
      // The input handler attaches seconds after the welcome screen: wait, then probe for an echo.
      await sleep(3500);
      break;
    }
    await sleep(150);
  }
  if (!welcomeSeen) {
    console.log(`!! [${ms()}ms] welcome screen never appeared — aborting test`);
    try { child.kill(); } catch {}
    await sleep(300);
    try { child.kill('SIGKILL'); } catch {}
    const logPath = path.join(__dirname, `multiline-${name}.log`);
    fs.writeFileSync(
      logPath,
      outChunks.map((e) => `[${e.t}ms] ${JSON.stringify(e.data)}`).join('\n'),
    );
    console.log(`   trace -> ${logPath}`);
    return { submitted: false, ready: false };
  }

  // Only look at output after our input.
  const bufferMarkBefore = buffer.length;
  console.log(`[${ms()}ms] ready — sending test sequence`);
  await opts.write(child);

  // The spinner's "ing…" suffix appears only during a turn, sooner than the transcript.
  const detectDeadline = Date.now() + (opts.drainMs ?? 20000);
  let submitMarker = null;
  const turnRegex = /([A-Za-z]+ing)…/;
  while (Date.now() < detectDeadline) {
    const tail = buffer.slice(bufferMarkBefore);
    const m = tail.match(turnRegex);
    if (m) { submitMarker = m[1]; break; }
    await sleep(200);
  }

  let result = { submitted: !!submitMarker, ready: true, marker: submitMarker };
  console.log(`[${ms()}ms] submit marker: ${submitMarker || '(none)'}`);

  // Always kill before incurring more cost.
  try { child.kill(); } catch {}
  await sleep(300);
  try { child.kill('SIGKILL'); } catch {}

  const logPath = path.join(__dirname, `multiline-${name}.log`);
  fs.writeFileSync(
    logPath,
    outChunks.map((e) => `[${e.t}ms] ${JSON.stringify(e.data)}`).join('\n'),
  );
  console.log(`[${ms()}ms] trace -> ${logPath}`);

  console.log(`\nRESULT: submitted=${result.submitted}`);
  return result;
}

// --- scenarios ------------------------------------------------------------

async function main() {
  console.log(`platform=${process.platform} node=${process.version}`);

  // SCENARIO 3 (control) FIRST — if test infrastructure is broken, fail fast.
  const r3 = await runOneTest('3-split-control', {
    expect: 'CTEST',
    write: async (c) => {
      c.write('CTEST');
      await sleep(600);
      c.write('\r');
    },
  });
  if (!r3.submitted) {
    console.log('\n!! Control failed. Aborting — fix the harness before drawing conclusions.');
    return;
  }

  // 1: body+CR in one write.
  const r1 = await runOneTest('1-atomic-only', {
    expect: 'ATEST',
    write: async (c) => {
      c.write('ATEST\r');
    },
  });

  // SCENARIO 2: The actual question — atomic to induce literal-newline state,
  // then bare \r to test whether retry submits.
  const r2 = await runOneTest('2-atomic-then-cr', {
    expect: 'BTEST',
    write: async (c) => {
      c.write('BTEST\r');
      await sleep(1500);
      c.write('\r');
    },
  });

  // 4: a 101-character body: is there a length threshold?
  const r4 = await runOneTest('4-atomic-long', {
    expect: 'D' + 'z'.repeat(100),
    write: async (c) => {
      c.write('D' + 'z'.repeat(100) + '\r');
    },
  });

  // 5: what does a bare \n do?
  const r5 = await runOneTest('5-lf-then-cr', {
    expect: 'ETEST',
    write: async (c) => {
      c.write('ETEST');           // body, no \r yet
      await sleep(700);
      c.write('\n');               // LF — does this submit, or insert newline?
      await sleep(1200);
      c.write('\r');               // and now CR — submit if we're not done
    },
  });

  // 6: with the message stuck, does a bare \r submit it?
  const longBody = 'F' + 'q'.repeat(100);
  const r6 = await runOneTest('6-bug-state-plus-cr', {
    expect: longBody,
    write: async (c) => {
      c.write(longBody + '\r');   // induces bug state on idle CC
      await sleep(2500);            // let bug state settle visibly
      c.write('\r');                // retry attempt — does it submit?
    },
    drainMs: 25000,                 // wait longer; this is the load-bearing test
  });

  // --- interpretation ----------------------------------------------------
  console.log(`\n${'='.repeat(70)}\nINTERPRETATION\n${'='.repeat(70)}`);
  console.log(`Scenario 3 (split 600ms — control):     submitted=${r3.submitted}`);
  console.log(`Scenario 1 (atomic 6-byte):             submitted=${r1.submitted}`);
  console.log(`Scenario 2 (atomic + bare \\r):          submitted=${r2.submitted}`);
  console.log(`Scenario 4 (atomic 101-byte):           submitted=${r4.submitted}`);
  console.log(`Scenario 5 (body, then \\n, then \\r):    submitted=${r5.submitted}`);
  console.log(`Scenario 6 (bug state + retry \\r):       submitted=${r6.submitted}`);
  console.log('');
  if (r1.submitted) {
    console.log('   Scenario 1 SUBMITTED — atomic body+\\r submits cleanly.');
    console.log('   This contradicts the investigation\'s claim that Ink\'s 500ms');
    console.log('   PASTE_TIMEOUT classifies single 6-byte writes as paste.');
    console.log('   Either Ink\'s paste detection differs from what we believed,');
    console.log('   or the 500ms timeout doesn\'t apply to short writes.');
    console.log('   The whole "paste-classified \\r becomes literal newline" story');
    console.log('   is suspect — the actual bug mechanism may be different.');
  } else if (r2.submitted) {
    console.log('   Retry plan VALIDATED:');
    console.log('   - Atomic write reliably leaves message in input bar (bug repro)');
    console.log('   - Bare \\r afterward DOES submit it');
    console.log('   - useSubmitConfirmation will work end-to-end');
  } else {
    console.log('   Retry plan BROKEN:');
    console.log('   - Atomic write reliably leaves message in input bar');
    console.log('   - Bare \\r afterward does NOT submit — adds another newline');
    console.log('   - Need different recovery (clear input + retype, or change channel)');
  }
}

main().catch((e) => { console.error(e); process.exit(1); });
