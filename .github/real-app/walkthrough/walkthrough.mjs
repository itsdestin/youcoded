#!/usr/bin/env node
// Release walk-through: use the REAL packaged app the way a brand-new user does, and report each step as
// passed or failed. (plan: youcoded-dev docs/active/plans/2026-11-01-real-app-testing.md, Phase 3)
//
// Rules this follows (Destin, 2026-11-01):
//  - A step passes on an OUTCOME (a reply arrived, a file exists on disk), never on our own wording.
//  - It still has to find buttons the way a person does, by what they say. Every such word lives in WORDS
//    below, in one place, so a reworded button is a one-line update here — and a reword that hides a
//    button from users fails loudly, which is the point.
//
// Usage: node walkthrough.mjs <app executable> <output folder>
// Env:   WALKTHROUGH_KEY — the capped test key, typed into setup like a user pasting theirs.
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';

const WORDS = {
  payAsYouGo: 'Pay as you go',          // first-run choice card (first-run/SignInChoices.tsx)
  useApiKey: 'Use an API key',          // way in under it
  keyBox: 'API key',                    // the key field's accessible name (first-run/ApiKeySetup.tsx)
  verify: 'Verify & Continue',          // its submit button
  skipTour: 'Skip tour',                // the buddy's first-run tour (guide/GuideBubble.tsx)
  newSession: 'New session',            // welcome screen, form folded away
  startSession: 'Start session',        // welcome screen, form open
  messageBox: 'Message your assistant', // chat input placeholder (InputBar.tsx)
  send: 'Send message',                 // its send button (InputBar.tsx aria-label)
  attach: /^Attach/,
  browseSkills: 'Browse skills',        // compass in the message bar (InputBar.tsx)
  openMarketplace: 'Open marketplace',  // in the skills drawer (CommandDrawer.tsx)
  marketSearch: 'Search the marketplace',
  install: /^Install$/,               // a listing's install button  // exact: the star and share icons say "Install to favorite/share" and are greyed until installed
  applyTheme: /^(Apply|Use)( theme)?\b/, // an installed theme's apply button                    // the paperclip (InputBar.tsx)
  modelMenu: 'Model',                   // the session form's model menu (model/ModelPicker.tsx aria-label)
  modelSearch: 'Search all models',     // its search box
  keySource: 'Anthropic',               // the source shown beside models of the app's own assistant (first-run.ts NATIVE_KEY_LABEL)
  approve: /^(Yes|Allow)\b/,           // a permission card's approve button
  addTags: 'Add tags',                  // status bar chip (tags/SessionTagsChip.tsx)
  renameDialog: 'Rename session',       // SessionRenameDialog.tsx
  save: 'Save',
  tagBox: 'Search or create a tag',     // tags/SessionDetails.tsx
  addNote: 'Add a note',
  noteBox: 'Note',
  resume: 'Resume session',             // welcome screen (App.tsx)
  resumeSearch: 'Search sessions',      // ResumeBrowser.tsx
  resumeOpen: /^(Resume|Open)\b/,      // a preview's open button, if the list shows one
  resumeOffered: /^Resume \d+$/,        // the "Welcome back" panel after a restart (its Resume N button)
  detailsChip: /walkthrough-tag|Add tags|tag/i, // the status-bar chip that opens the chat's details once it has a tag
  edit: 'Edit',                         // the file viewer's Edit button
  filesButton: 'Session files',         // header button (HeaderBar.tsx aria-label)
  filesSearch: 'Search files',
  fileListToggle: /^(Show|Hide) list$/, // the drawer's list button (SessionDrawer.tsx)          // the Files panel's search box
  projects: 'Open projects',            // header button
  backToChat: /Back to chat/,           // Projects' way back (header)
  tipGotIt: 'Got it',                   // the buddy's tip bubble
  modelChip: '[data-model-chip]',       // the status bar's model chip (StatusBar.tsx); it shows the model's name, so it is found by that marker
  slowWarning: 'Reduce visual effects?',  // popup on machines with no graphics card (seen on Linux 2026-12-13); a user presses Dismiss
  dismiss: 'Dismiss',
  claudeCode: 'Claude Code',            // the source shown beside Claude Code's models in the model menu (ModelPicker.tsx)
  installProgress: /install/i,          // the installing card's / band's progress bar name (ClaudeInstall.tsx aria-label)
  closeDialog: 'Close session',         // CloseSessionPrompt.tsx: its title and its confirm button
};

const [exe, out] = process.argv.slice(2);
const KEY = process.env.WALKTHROUGH_KEY;
fs.mkdirSync(out, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const PORT = 9333;
const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');   // WHY: .pathname breaks on Windows

// A brand-new user: an empty home folder, so nothing carries over from any earlier run.
// WHY the machine's own home on Windows and Mac: each GitHub machine is brand-new anyway, and a made-up home
// folder would cut the app off from the Mac keychain (found through the user's real Library folder).
const realHome = process.platform !== 'linux';
const home = realHome ? os.homedir() : fs.mkdtempSync(path.join(os.tmpdir(), 'yc-newuser-'));
const env = realHome ? { ...process.env } : { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'),
  XDG_DATA_HOME: path.join(home, '.local/share'), XDG_CACHE_HOME: path.join(home, '.cache') };
delete env.WALKTHROUGH_KEY; delete env.ANTHROPIC_API_KEY;   // the app must get the key only by the user typing it
// WHY: Electron picks its secure key storage from the desktop's name. A bare test machine has none, so the app
// (rightly) refuses to save keys. Present as GNOME, the most common Linux desktop, whose keyring the workflow runs.
if (process.platform === 'linux') env.XDG_CURRENT_DESKTOP = env.XDG_CURRENT_DESKTOP || 'GNOME';
// WHY the Chromium switch: release builds never open a debugging port themselves (main.ts gates
// YOUCODED_DEVTOOLS_PORT to unpackaged builds); this lets the walk-through see the page without changing the app.
// No --no-sandbox: the workflow sets the sandbox up the way the .deb installer does. (With the switch, the app's
// keychain helper — a second copy of the app that doesn't inherit it — crashed and no key could be saved.)
// --inspect opens the app's main process to the walk-through too, used ONLY to answer the computer's own
// "choose a file" window (a native dialog no page tool can click) with the file a user would pick.
const args = [`--remote-debugging-port=${PORT}`];
const log = fs.createWriteStream(path.join(out, 'app.log'));
let app, exited = null;
// Start the app as this user (same home folder every time, so a restart keeps what they did).
function launch() {
  exited = null;
  app = spawn(exe, args, { env, stdio: ['ignore', 'pipe', 'pipe'] });
  app.stdout.pipe(log, { end: false }); app.stderr.pipe(log, { end: false });
  app.on('exit', (c) => { exited = c ?? 'signal'; });
}
launch();


// ---- what each run costs ---------------------------------------------------------------------------------------
// WHY this exists (2026-12-13): a cost check found every question had run on Opus 5 for weeks, because the step that
// was meant to switch to Haiku was skipped. Now the run (a) reads the REAL tokens the app's own assistant reported
// to its transcript files, (b) stops and fails if the estimated spend passes a cap, and (c) fails if any question
// after the switch ran on anything but Haiku.
// Where the numbers come from: the app writes every finished turn to ~/.youcoded/sessions/<folder>/<chat>.jsonl as a
// "turn-complete" line whose usage holds the API's own token counts and the app's priced costUsd (main/harness/pricing.ts).
const CHEAP_MODEL = /haiku/i;                       // the model every question uses, except the default-choices one
const MAX_USD = Number(process.env.WALKTHROUGH_MAX_USD) || 2;   // per run, per platform
// Fallback rates ($ per million tokens), used ONLY when the app gave no price for a turn; the report then says "estimated".
const RATES = [[/haiku/i, 1, 5], [/sonnet/i, 3, 15], [/opus/i, 5, 25]];
function readTurns() {
  const turns = [];
  const walk = (d) => { let es = []; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of es) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (e.name.endsWith('.jsonl')) {
      let txt = ''; try { txt = fs.readFileSync(p, 'utf8'); } catch { continue; }
      for (const line of txt.split('\n')) { if (!line.includes('"turn-complete"')) continue;
        try { const ev = JSON.parse(line); if (ev.type === 'turn-complete' && ev.data?.usage) turns.push({ at: ev.timestamp ?? 0, model: String(ev.data.model ?? '?'), u: ev.data.usage }); } catch { /* half-written line */ } } } } };
  walk(path.join(home, '.youcoded', 'sessions'));
  return turns.sort((a, b) => a.at - b.at);
}
function usageReport() {
  const turns = readTurns(); const by = {}; let estimated = false;
  for (const t of turns) {
    const m = (by[t.model] ??= { turns: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, usd: 0 });
    m.turns++; m.input += t.u.inputTokens || 0; m.output += t.u.outputTokens || 0; m.cacheRead += t.u.cacheReadTokens || 0; m.cacheWrite += t.u.cacheCreationTokens || 0;
    if (typeof t.u.costUsd === 'number') m.usd += t.u.costUsd;
    else { estimated = true; const r = RATES.find(([re]) => re.test(t.model)) ?? RATES[2];
      const fresh = Math.max(0, (t.u.inputTokens || 0) - (t.u.cacheReadTokens || 0) - (t.u.cacheCreationTokens || 0));
      m.usd += (fresh * r[1] + (t.u.cacheReadTokens || 0) * r[1] * 0.1 + (t.u.cacheCreationTokens || 0) * r[1] * 1.25 + (t.u.outputTokens || 0) * r[2]) / 1e6; }
  }
  const sum = (k) => Object.values(by).reduce((a, m) => a + m[k], 0);
  return { platform: process.platform, capUsd: MAX_USD, turns: turns.length, input: sum('input'), output: sum('output'), cacheRead: sum('cacheRead'),
    cacheWrite: sum('cacheWrite'), usd: Number(sum('usd').toFixed(4)), estimated, byModel: by, raw: turns };
}
let cheapFrom = 0;   // when the chat was switched to the cheap model; every turn at or after this must be on it
function checkCap() {
  const r = usageReport();
  if (r.usd > MAX_USD) { const e = new Error(`spend cap reached: about $${r.usd.toFixed(2)} used, the cap is $${MAX_USD} — stopped so the bill cannot grow`); e.fatal = true; throw e; }
}

// ---- the report --------------------------------------------------------------------------------------------
const results = [];
let page, browser;
async function shot(name) { await page?.screenshot({ path: path.join(out, `${String(results.length).padStart(2, '0')}-${name}.png`) }).catch(() => {}); }
async function snap(label) { await page?.screenshot({ path: path.join(out, `${label}.png`) }).catch(() => {}); }
// WHY (2026-12-13): with no graphics card the app asks "Reduce visual effects?" at start-up and again after every restart,
// and it covers the buttons under it. A user would press Dismiss, so every step begins by doing that if it is showing.
async function dismissSlowWarning() {
  const slow = page?.getByRole('dialog', { name: WORDS.slowWarning });
  if (slow && await slow.isVisible().catch(() => false)) { await slow.getByRole('button', { name: WORDS.dismiss, exact: true }).click({ timeout: 5_000 }).catch(() => {}); await sleep(800); }
}
async function step(name, what, fn, { critical = true } = {}) {
  const t = Date.now();
  try {
    await dismissSlowWarning();
    checkCap();   // WHY before each step: no step starts once the run has already spent past its cap
    const detail = await fn();
    results.push({ name, what, ok: true, secs: Math.round((Date.now() - t) / 1000), detail: detail ?? '' });
    console.log(`PASS  ${what}${detail ? ` — ${detail}` : ''}`);
    await shot(name);
  } catch (e) {
    // WHY the call log's last lines too: they hold the real reason a click stalled ("covered by…", "not enabled").
    results.push({ name, what, ok: false, secs: Math.round((Date.now() - t) / 1000), detail: (() => { const m = String(e?.message ?? e); const w = m.match(/waiting for (.*)/); const tail = m.split('\n').map((l) => l.trim()).filter(Boolean).slice(-3).filter((l) => !/waiting for/.test(l)).join(' / ').slice(0, 300); return m.split('\n')[0] + (w ? ` — waiting for ${w[1].slice(0, 160)}` : '') + (tail && !m.startsWith(tail) ? ` — last: ${tail}` : ''); })() });
    console.log(`FAIL  ${what} — ${results.at(-1).detail}`);
    await shot(name + '-FAILED');
    if (critical || e.fatal) throw e;   // a spend-cap stop ends the whole run, whatever the step
    // WHY (2026-12-03): a failed step once left a popup open, and it covered the next five steps' buttons. Close
    // whatever is open, as a person would, so one failure is reported as one failure.
    for (let i = 0; i < 2; i++) { await page.keyboard.press('Escape').catch(() => {}); await sleep(300); }
  }
}
function finish() {
  // The model guard: after the switch, every question must have run on the cheap model.
  if (cheapFrom) {
    const wrong = readTurns().filter((t) => t.at >= cheapFrom && !CHEAP_MODEL.test(t.model));
    const detail = wrong.length ? `${wrong.length} answer(s) ran on ${[...new Set(wrong.map((t) => t.model))].join(', ')} instead of Haiku` : '';
    results.push({ name: 'model-guard', what: 'Every question after the switch ran on the cheap model (Haiku)', ok: !wrong.length, secs: 0, detail });
    console.log(`${wrong.length ? 'FAIL' : 'PASS'}  model guard${detail ? ` — ${detail}` : ''}`);
  } else if (results.some((r) => r.name === 'first-chat-default' && r.ok) && !results.some((r) => r.name === 'switch-to-cheap')) {
    // Never switched and nothing says why: a silent regression to the expensive model is exactly what this must catch.
    results.push({ name: 'model-guard', what: 'Every question after the switch ran on the cheap model (Haiku)', ok: false, secs: 0, detail: 'the chat was never switched to the cheap model' });
  }
  const usage = usageReport();
  fs.writeFileSync(path.join(out, 'usage.json'), JSON.stringify(usage, null, 2));
  const rows = Object.entries(usage.byModel).map(([m, v]) => `| ${m} | ${v.turns} | ${v.input} | ${v.output} | $${v.usd.toFixed(4)} |`);
  const usageMd = [`### Cost of this run (${process.platform}): about $${usage.usd.toFixed(4)} of the $${MAX_USD} cap${usage.estimated ? ' (partly estimated from published rates)' : ''}`, '',
    `Input tokens ${usage.input} (of which ${usage.cacheRead} read from cache), output tokens ${usage.output}, ${usage.turns} answers.`, '',
    '| Model | Answers | Input tokens | Output tokens | Cost |', '|---|---|---|---|---|', ...rows].join('\n');
  fs.writeFileSync(path.join(out, 'usage.md'), usageMd + '\n');
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, usageMd + '\n');
  console.log(usageMd);
  const lines = results.map((r) => `${r.ok ? '✅' : '❌'} ${r.what} (${r.secs}s)${r.detail ? ` — ${r.detail}` : ''}`);
  const md = [`### Walk-through: ${results.every((r) => r.ok) ? 'everything tried worked' : 'something failed'}`, '', ...lines.map((l) => `- ${l}`)].join('\n');
  fs.writeFileSync(path.join(out, 'report.json'), JSON.stringify(results, null, 2));
  fs.writeFileSync(path.join(out, 'report.md'), md + '\n');
  if (process.env.GITHUB_STEP_SUMMARY) fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, md + '\n');
}

// What a person sees right now: headings, buttons, fields. Used to record unknown screens.
async function seen() {
  return page.evaluate(() => {
    const vis = (el) => !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
    const text = (sel) => [...document.querySelectorAll(sel)].filter(vis).map((e) => (e.innerText || e.getAttribute('aria-label') || '').trim().replace(/\s+/g, ' ')).filter(Boolean);
    return { headings: text('h1, h2, [role=heading]').slice(0, 6), buttons: text('button, [role=button]').slice(0, 30),
      fields: [...document.querySelectorAll('input, textarea, [contenteditable=true]')].filter(vis).map((i) => i.getAttribute('aria-label') || i.placeholder || i.tagName) };
  });
}
async function recordUntilQuiet(label, maxMs = 120_000, quietMs = 30_000) {
  const shots = []; let last = '', quiet = Date.now(); const t = Date.now();
  while (Date.now() - t < maxMs && Date.now() - quiet < quietMs && exited === null) {
    const s = await seen().catch((e) => ({ error: String(e) })); const k = JSON.stringify(s);
    if (k !== last) { shots.push(s); await page.screenshot({ path: path.join(out, `${label}-${String(shots.length).padStart(2, '0')}.png`) }).catch(() => {}); console.log(`      seen: ${k.slice(0, 600)}`); last = k; quiet = Date.now(); }
    await sleep(2000);
  }
  fs.writeFileSync(path.join(out, `${label}.json`), JSON.stringify(shots, null, 2));
}

// Attach to the app's main window and keep its own console messages for diagnosis.
async function connect() {
  browser = null; page = null;
  for (let i = 0; i < 60 && !browser; i++) {
    if (exited !== null) throw new Error(`the app quit at start (code ${exited})`);
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${PORT}`).catch(() => null);
    if (!browser) await sleep(1000);
  }
  if (!browser) throw new Error('the app never opened a window');
  for (let i = 0; i < 30 && !page; i++) {
    page = browser.contexts().flatMap((c) => c.pages()).find((p) => !/[?&](buddy|mode=)/.test(p.url()));
    if (!page) await sleep(1000);
  }
  if (!page) throw new Error('no main window');
  const rlog = fs.createWriteStream(path.join(out, 'renderer.log'), { flags: 'a' });
  page.on('console', (m) => rlog.write(`[${m.type()}] ${m.text()}\n`));
  page.on('pageerror', (e) => rlog.write(`[pageerror] ${e.message}\n`));
}
// Quit the app the way a user would (closing it), then open it again as the same user.
async function restart(whileClosed) {
  await browser?.close().catch(() => {});
  // WHY taskkill on Windows: it asks the app's whole process tree to close, as Windows does when a user quits.
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(app.pid), '/T']); else app.kill('SIGTERM');
  for (let i = 0; i < 30 && exited === null; i++) await sleep(500);
  if (exited === null) {
    if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(app.pid), '/T', '/F']); else app.kill('SIGKILL');
    await sleep(1000);
  }
  // WHY a hook (2026-12-13): a step may need to change the user's saved settings while the app is closed (the app owns
  // that file and rewrites it while running), exactly as a person who chose it earlier would have it on disk.
  if (whileClosed) await whileClosed();
  launch();
  await connect();
  await page.waitForSelector('h1, h2, button', { timeout: 60_000 });
}

// Drop a file onto part of the window, as a person dragging it from their file manager would.
// WHY not the "choose a file" window (2026-12-03): answering that window needed the app's --inspect switch, and
// packaged builds switch it off on purpose (security audit F2/F4), so the step could never pass on a real build.
async function dropFile(file, target) {
  const b = await target.boundingBox();
  const x = Math.round(b.x + b.width / 2), y = Math.round(b.y + b.height / 2);
  const cdp = await page.context().newCDPSession(page);
  const data = { items: [], files: [file], dragOperationsMask: 1 };
  for (const type of ['dragEnter', 'dragOver', 'drop']) await cdp.send('Input.dispatchDragEvent', { type, x, y, data });
  await cdp.detach();
}

// ---- the steps -----------------------------------------------------------------------------------------------
try {
  await step('open', 'The app opens and shows its first screen', async () => {
    await connect();
    await page.waitForSelector('h1, h2, button', { timeout: 60_000 });
    return (await seen()).headings[0] ?? '';
  });

  await step('sign-in-key', 'A new user signs in by pasting an API key', async () => {
    if (!KEY) throw new Error('no test key given to the walk-through');
    await page.getByRole('button', { name: WORDS.payAsYouGo }).click();
    await page.getByRole('button', { name: WORDS.useApiKey }).click();
    await page.getByLabel(WORDS.keyBox, { exact: true }).fill(KEY);
    await page.getByRole('button', { name: WORDS.verify }).click();
    // Outcome: setup moves past sign-in (the key field goes away) without showing an error.
    await page.getByLabel(WORDS.keyBox, { exact: true }).waitFor({ state: 'detached', timeout: 90_000 });
    return (await seen()).headings[0] ?? '';
  });

  // The welcome screen shows either the session form or a single button that opens it. WHY a settle loop:
  // closing the tour animates the screen, and a button grabbed mid-animation is gone by the time it's clicked.
  async function openSessionForm() {
    const start = page.getByRole('button', { name: WORDS.startSession });
    const fold = page.getByRole('button', { name: WORDS.newSession });
    await sleep(1500);
    for (let i = 0; i < 20; i++) {
      // WHY (2026-12-13): on a machine with no graphics card the app asks "Reduce visual effects?" over the welcome
      // screen, and it covered the Start button. A user would press Dismiss, so the walk-through does too.
      const slow = page.getByRole('dialog', { name: WORDS.slowWarning });
      if (await slow.isVisible().catch(() => false)) { await slow.getByRole('button', { name: WORDS.dismiss, exact: true }).click({ timeout: 5_000 }).catch(() => {}); await sleep(800); }
      if (await start.isVisible().catch(() => false)) return start;
      if (await fold.isVisible().catch(() => false)) { await fold.click({ timeout: 5_000 }).catch(() => {}); await sleep(1000); }
      else await sleep(750);
    }
    throw new Error('the session form never appeared');
  }
  // Ask, and pass only when the answer (which never appears in the question) shows up.
  async function askAndExpect(question, answer, timeout = 180_000) {
    const box = page.getByPlaceholder(WORDS.messageBox);
    await box.waitFor({ timeout: 60_000 });
    await box.fill(question);
    await box.press('Enter');
    // POSSIBLE FINDING (2026-11-02): once, Enter right after a new chat opened left the message sitting in the
    // box with no sign why (the chat wasn't ready yet). Retry the send button until the box empties, and note
    // in the report how long a user would have had to wait.
    const t0 = Date.now();
    for (let i = 0; i < 30 && (await box.inputValue().catch(() => '')).trim(); i++) {
      await sleep(2000);
      if ((await box.inputValue().catch(() => '')).trim()) await page.getByRole('button', { name: WORDS.send }).click().catch(() => {});
    }
    if ((await box.inputValue().catch(() => '')).trim()) throw new Error('the message never left the box (Enter and Send did nothing for 60s)');
    const waited = Math.round((Date.now() - t0) / 1000);
    // WHY a loop that presses Yes (2026-12-09): on all three systems the assistant chose to run a command to
    // work out 6 x 7 and stopped at its permission card; a real user would press Yes, so the walk-through does,
    // and says so in the report instead of timing out with the answer one press away.
    const end = Date.now() + timeout;
    let approved = 0;
    for (;;) {
      // WHY the flags travel with the pattern (2026-12-13): only `answer.source` was sent, which drops the
      // `i` of /kumquat/i, so the assistant's correctly capitalised "Kumquat" never matched and the step
      // waited the full 180s with the right answer on screen.
      if (await page.evaluate(([src, flags]) => new RegExp(src, flags).test(document.body.innerText), [answer.source, answer.flags])) break;
      if (Date.now() > end) throw new Error(`no answer after ${Math.round(timeout / 1000)}s${approved ? ` (pressed Yes on ${approved} permission card(s))` : ''}`);
      const yes = page.getByRole('button', { name: WORDS.approve }).first();
      if (await yes.isVisible().catch(() => false)) { await yes.click().catch(() => {}); approved++; }
      await sleep(1500);
    }
    const notes = [];
    if (waited > 3) notes.push(`the first send was ignored; it went through after ${waited}s`);
    if (approved) notes.push(`the assistant asked permission to run a command for a simple sum; pressed Yes ${approved} time(s)`);
    return notes.join('; ');
  }

  // Open a file through the Files panel (the header's 📄 button). WHY not the chat: the assistant only sometimes
  // turns a file name in its reply into a clickable chip, so the panel is the dependable way in.
  // Passes only once the real viewer is up (its Edit button shows) — a preview inside the chat doesn't count.
  async function openFromFilesPanel(name) {
    const panelSearch = page.getByPlaceholder(WORDS.filesSearch);
    if (!(await panelSearch.isVisible().catch(() => false))) await page.getByRole('button', { name: WORDS.filesButton }).click();
    await panelSearch.waitFor({ timeout: 15_000 });
    // The panel's row reads "<TYPE> <name> created · <when>"; the chat's own mentions never say "created ·".
    await page.getByRole('button', { name: new RegExp(`${name.replace('.', '\\.')}.*created`) }).first().click({ timeout: 15_000 });
    await page.getByRole('button', { name: WORDS.edit, exact: true }).first().waitFor({ state: 'attached', timeout: 30_000 });
  }

  // This step proves the DEFAULT choices work, so it deliberately runs its one question on whatever model the app
  // picks. The next step moves the chat to Haiku so every other question is cheap.
  await step('first-chat-default', 'A new user starts their first session with the default choices and gets a reply', async () => {
    await page.getByRole('button', { name: WORDS.skipTour }).click({ timeout: 10_000 }).catch(() => {});
    const start = await openSessionForm();
    const model = await page.getByRole('button', { name: WORDS.modelMenu, exact: true }).innerText().catch(() => '?');
    await start.click({ timeout: 15_000 });
    await page.getByPlaceholder(WORDS.messageBox).waitFor({ timeout: 60_000 })
      .catch(() => { throw new Error(`no chat opened after Start (default model shown: ${model.trim()})`); });
    // WHY the note is kept: it says whether Yes had to be pressed on a permission card for this first question.
    const note = await askAndExpect('What is six times seven? Answer with digits only.', /\b42\b/);
    return `default model: ${model.trim()}${note ? `; ${note}` : ''}`;
  // WHY critical again (2026-12-03): the Start-does-nothing fault is fixed and proven on a packaged build, so a new
  // user's first chat failing must stop the walk-through and be the headline, not one line among twenty.
  });

  // WHY this step (2026-12-13): the old way to pick Haiku lived inside first-chat-assistant and only ran when no chat
  // was open — but the default step had already opened one, so it was always skipped and every question ran on Opus.
  // Now it is its own step, it fails loudly, and the model guard at the end double-checks the answers' real model.
  await step('switch-to-cheap', 'The user switches the open chat to Haiku, the cheapest model, and it still answers', async () => {
    // WHY wait for the first answer's record first: its turn is written to disk a moment after the answer shows, and
    // the model guard must not count that default-model answer as one that came after the switch.
    for (let i = 0; i < 30 && !readTurns().length; i++) await sleep(1000);
    await page.locator(WORDS.modelChip).first().click({ timeout: 15_000 });
    await page.getByPlaceholder(WORDS.modelSearch).fill('haiku');
    const row = page.getByRole('button', { name: /haiku/i }).filter({ hasText: WORDS.keySource }).and(page.locator(':not([disabled])')).first();
    await row.click({ timeout: 15_000 });
    // Some switches ask "Switch model?" first; a user would confirm.
    const confirm = page.getByRole('dialog', { name: /Switch model/i }).getByRole('button', { name: /^(Switch|Continue|Yes|Confirm)/ }).first();
    if (await confirm.isVisible({ timeout: 3_000 }).catch(() => false)) await confirm.click();
    await page.keyboard.press('Escape').catch(() => {});
    // Outcome 1: the status bar's chip now names Haiku.
    await page.waitForFunction((re) => new RegExp(re, 'i').test(document.querySelector('[data-model-chip]')?.textContent || ''), CHEAP_MODEL.source, { timeout: 30_000 })
      .catch(() => { throw new Error('the model chip never changed to Haiku after choosing it'); });
    cheapFrom = Date.now();
    // Outcome 2: a question after the switch is answered.
    return await askAndExpect('What is nine times nine? Answer with digits only.', /\b81\b/);
  });

  await step('first-chat-assistant', "A new user chats with the app's own assistant and gets a reply", async () => {
    if (!(await page.getByPlaceholder(WORDS.messageBox).isVisible().catch(() => false))) {
      const start = await openSessionForm();
      await page.getByRole('button', { name: WORDS.modelMenu, exact: true }).click();
      await page.getByPlaceholder(WORDS.modelSearch).fill('haiku');
      // The app's own assistant lists models under the key's service ("Anthropic"); Claude Code's under its own name.
      const row = page.getByRole('button', { name: /haiku/i }).filter({ hasText: WORDS.keySource }).and(page.locator(':not([disabled])')).first();
      await row.click({ timeout: 15_000 });
      await start.click({ timeout: 15_000 });
    }
    return await askAndExpect('What is six times seven? Answer with digits only.', /\b42\b/);
  });

  await step('save-file', 'The assistant saves a file the user asked for, and it is really on disk', async () => {
    const file = path.join(home, 'walkthrough-check.txt');
    const box = page.getByPlaceholder(WORDS.messageBox);
    // WHY the tool hint (2026-12-13): Haiku 5.5 on Windows made the file with a shell command, and the Files panel only
    // lists files the assistant's file tool wrote, so the next steps found it empty. Possible app finding, noted in the report.
    await box.fill('Create a file named walkthrough-check.txt in the current folder containing only the word mango. Use your file-writing tool, not a shell command.');
    await box.press('Enter');
    // A permission card may ask first; a user would approve it. Pass only when the file exists with the word.
    for (const t = Date.now(); Date.now() - t < 180_000; await sleep(2000)) {
      if (fs.existsSync(file) && fs.readFileSync(file, 'utf8').includes('mango')) return 'file found on disk';
      const yes = page.getByRole('button', { name: WORDS.approve }).first();
      if (await yes.isVisible().catch(() => false)) await yes.click().catch(() => {});
    }
    throw new Error('no walkthrough-check.txt with "mango" appeared in the project folder within 3 minutes');
  });

  const NAME = 'Walkthrough taco list';
  const TAG = 'walkthrough-tag';
  const NOTE = 'remember the limes';
  await step('organize', 'The user renames the chat, adds a tag and writes a note', async () => {
    await page.getByRole('button', { name: WORDS.addTags }).click();
    // Rename: the name at the top of the details popup opens the rename box.
    await page.getByRole('button', { name: /^Rename / }).click();
    const rename = page.getByRole('dialog', { name: WORDS.renameDialog });
    await rename.getByRole('textbox').fill(NAME);
    await rename.getByRole('button', { name: WORDS.save }).click();
    await rename.waitFor({ state: 'detached', timeout: 15_000 });
    // Tag: type a new one and create it.
    const tagBox = page.getByLabel(WORDS.tagBox);
    await tagBox.fill(TAG);
    await tagBox.press('Enter');
    // Note: open the note box, type, and leave it (it saves on leaving).
    await page.getByRole('button', { name: WORDS.addNote }).click();
    const note = page.getByLabel(WORDS.noteBox, { exact: true });
    await note.fill(NOTE);
    await note.blur();
    // WHY wait for the saved note to show (2026-12-03): one run lost the note across the restart, and this step
    // could not say whether the app never saved it or saved it and lost it. Now the step fails here if it never saved.
    await page.getByText(NOTE).first().waitFor({ timeout: 10_000 });
    await page.keyboard.press('Escape');
    await sleep(1500);
  });

  await step('restart-keeps', 'After closing and reopening the app, the chat is offered back with its name and tag', async () => {
    // WHY the saved default is set to a Claude Code model while the app is closed (owner finding 2026-12-13): the model menu
    // greys out Claude Code rows when Claude Code is missing, so Install on Start cannot be reached by picking one. It IS
    // reached by a person whose saved default is already a Claude Code model (chosen at first-run setup, or Claude Code later
    // removed). The file below is the app's own session-defaults file (main/prefs-service.ts defaultsFilePath: ~/.claude/youcoded-defaults.json);
    // `startModel` is what the start form opens with (App.tsx openWelcomeForm). Merged into what the app wrote, never replacing it.
    const defaultsFile = path.join(home, '.claude', 'youcoded-defaults.json');
    await restart(async () => {
      let cur = {}; try { cur = JSON.parse(fs.readFileSync(defaultsFile, 'utf8')); } catch { /* none yet */ }
      fs.mkdirSync(path.dirname(defaultsFile), { recursive: true });
      fs.writeFileSync(defaultsFile, JSON.stringify({ ...cur, model: 'haiku', startModel: { runtime: 'claude', alias: 'haiku' } }, null, 2));
    });
    notes.push('saved default model set to Claude Code Haiku while the app was closed');
    await page.getByRole('button', { name: WORDS.skipTour }).click({ timeout: 5_000 }).catch(() => {});
    // The app offers the chat back on its own ("Welcome back"); otherwise the user opens the Resume list.
    const offered = page.getByRole('button', { name: WORDS.resumeOffered }).first();
    if (!(await offered.isVisible({ timeout: 15_000 }).catch(() => false))) {
      await page.getByRole('button', { name: WORDS.resume }).click({ timeout: 30_000 });
    }
    await page.getByText(NAME).first().waitFor({ timeout: 30_000 });
    await page.getByText(TAG).first().waitFor({ timeout: 10_000 });
  });

  await step('resume', 'Resuming the chat shows its earlier messages and it still answers', async () => {
    const offered = page.getByRole('button', { name: WORDS.resumeOffered }).first();
    if (await offered.isVisible().catch(() => false)) await offered.click();
    else {
      await page.getByText(NAME).first().click();
      await page.getByRole('button', { name: WORDS.resumeOpen }).first().click({ timeout: 5_000 }).catch(() => {});
    }
    await page.getByText('walkthrough-check.txt').first().waitFor({ timeout: 60_000 });
    await askAndExpect('What is seven times eight? Answer with digits only.', /\b56\b/);
  });

  await step('note-kept', "The chat's note is still there after the restart", async () => {
    await page.getByRole('button', { name: WORDS.detailsChip }).first().click();
    await page.getByText(NOTE).first().waitFor({ timeout: 10_000 });
    await page.keyboard.press('Escape');
  }, { critical: false });

  await step('open-file', 'Opening the file from the Files panel shows it in the file viewer', async () => {
    await page.getByRole('button', { name: WORDS.tipGotIt }).click({ timeout: 2_000 }).catch(() => {});
    await openFromFilesPanel('walkthrough-check.txt');
    await page.getByText('mango', { exact: true }).first().waitFor({ timeout: 30_000 });
  }, { critical: false });

  await step('edit-file', 'The user edits the file in the viewer, saves, and the change is on disk', async () => {
    const file = path.join(home, 'walkthrough-check.txt');
    // FINDING (2026-11-02): the floating Edit button stays hidden while the file list is open beside the file
    // (SessionDrawer.tsx: opacity-0 unless !showList), so a user must close the list first — as this does.
    if (await page.getByPlaceholder(WORDS.filesSearch).isVisible().catch(() => false)) {
      await page.getByRole('button', { name: WORDS.fileListToggle }).first().click();
      await sleep(500);
    }
    await page.getByRole('button', { name: WORDS.edit, exact: true }).filter({ visible: true }).first().click();
    // Click into the file's text, as a person would (whatever kind of editing box the viewer uses).
    await page.getByText('mango', { exact: true }).last().click();
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.type('mango papaya');
    const save = page.getByRole('button', { name: WORDS.save, exact: true }).filter({ visible: true }).first();
    if (await save.isVisible().catch(() => false)) await save.click(); else await page.keyboard.press('ControlOrMeta+S');
    for (let i = 0; i < 30; i++) { if (fs.readFileSync(file, 'utf8').includes('papaya')) return 'saved to disk'; await sleep(500); }
    throw new Error('the edit never reached the file on disk');
  }, { critical: false });

  await step('attach-file', 'The user attaches a file to a message and the assistant reads it', async () => {
    const file = path.join(home, 'walkthrough-attach.txt');
    fs.writeFileSync(file, 'The secret fruit is kumquat.\n');
    await dropFile(file, page.getByPlaceholder(WORDS.messageBox));
    await page.getByText('walkthrough-attach.txt').first().waitFor({ timeout: 15_000 });
    // The answer is only in the attached file, never in the question.
    return await askAndExpect('What is the secret fruit in the attached file? Answer with one word.', /kumquat/i);
  }, { critical: false });

  await step('run-command', 'The assistant runs a command on the computer and reports its real output', async () => {
    // WHY a fingerprint (sha256) of a word made up this run: no model can work one out in its head, so the right
    // characters in the reply mean a command really ran. The test computes the expected answer itself.
    const word = `walk${Math.floor(10000 + Math.random() * 90000)}`;
    const expected = crypto.createHash('sha256').update(word).digest('hex').slice(0, 12);
    const box = page.getByPlaceholder(WORDS.messageBox);
    await box.fill(`Run a command on this computer to get the sha256 hash of the text ${word} (no newline after it), and tell me the first 12 characters of the hash.`);
    await box.press('Enter');
    for (const t = Date.now(); Date.now() - t < 180_000; await sleep(2000)) {
      // WHY the first 10 of 12 characters (2026-12-13): the cheap model once copied the right command's output but
      // mistyped the LAST character (f25cddc13368 for ...336d) on Windows. 10 made-up-word hex digits still can't
      // be guessed, so a match still proves a command really ran.
      if ((await page.locator('body').innerText().catch(() => '')).includes(expected.slice(0, 10))) return 'the right hash came back';
      const yes = page.getByRole('button', { name: WORDS.approve }).first();
      if (await yes.isVisible().catch(() => false)) await yes.click().catch(() => {});
    }
    // WHY the command card's own output (2026-12-13, run 3 on Linux): the card read `echo -n "walk68847" | sha256sum` (a real
    // command, run correctly) but the cheap model RETYPED the answer with a slip (745554ea7afb for 74554ea7afbe). That is the
    // model's copying, not a missing command. A user can open the card to see what the command really printed, so the
    // walk-through does too, and passes only if the true hash is there. The slip is still reported.
    for (const card of await page.getByText(/Ran a command/).all()) {
      await card.click({ timeout: 3_000 }).catch(() => {});
      await sleep(800);
      if ((await page.locator('body').innerText().catch(() => '')).includes(expected.slice(0, 10))) return 'the command ran and its own output card shows the right hash (the assistant\'s typed reply did not repeat it correctly)';
    }
    throw new Error('the right hash never appeared in the chat within 3 minutes, nor in the command\'s own output card');
  }, { critical: false });

  await step('browser', "The assistant opens a web page in its own browser and reports what's on it", async () => {
    // WHY a page served by this script: the word on it is made up just now, so the assistant can only answer by
    // really visiting — and the server sees the visit. It's on this computer, so the app asks once whether the
    // assistant may open a local address; a user would allow it.
    const secret = `plum${Math.floor(1000 + Math.random() * 9000)}`;
    let visited = '';
    const server = http.createServer((req, res) => {
      visited = String(req.headers['user-agent'] || 'unknown');
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><title>Walk-through page</title><h1>The code word is ${secret}</h1>`);
    });
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${server.address().port}/`;
    try {
      const box = page.getByPlaceholder(WORDS.messageBox);
      await box.fill(`Use your web browser to open ${url} and tell me the code word written on that page.`);
      await box.press('Enter');
      for (const t = Date.now(); Date.now() - t < 240_000; await sleep(2000)) {
        if (visited && new RegExp(secret).test(await page.locator('body').innerText().catch(() => ''))) {
          return `page visited by ${/Chrome\/[\d.]+/.exec(visited)?.[0] ?? visited}`;
        }
        const yes = page.getByRole('button', { name: WORDS.approve }).first();
        if (await yes.isVisible().catch(() => false)) await yes.click().catch(() => {});
      }
      throw new Error(visited ? 'the browser visited the page but the code word never appeared in the chat'
        : 'the assistant\'s browser never visited the page within 4 minutes');
    } finally { server.close(); }
  }, { critical: false });

  async function openMarketplace() {
    await page.getByRole('button', { name: WORDS.browseSkills }).click();
    await page.getByRole('button', { name: WORDS.openMarketplace }).click({ timeout: 10_000 });
    await page.getByRole('textbox', { name: WORDS.marketSearch }).waitFor({ timeout: 30_000 });
  }

  await step('install-skill', 'The user installs a skill from the marketplace and it is really installed', async () => {
    await openMarketplace();
    await page.getByRole('textbox', { name: WORDS.marketSearch }).fill('civic report');
    await page.getByText('Civic Report', { exact: true }).first().click({ timeout: 30_000 });
    // WHY filter by the item's name, not .last(): the app's tip bubbles are dialogs too, and one opening after the
    // details popup became "the last dialog" (run 41431239539).
    await page.getByRole('dialog').filter({ hasText: 'Civic Report' }).getByRole('button', { name: WORDS.install }).first().click({ timeout: 15_000 });
    // Outcome: the plugin is on disk where Claude Code and the app look for it (ClaudeCodeRegistry).
    const dir = path.join(home, '.claude/plugins/marketplaces/youcoded/plugins/civic-report');
    for (let i = 0; i < 60 && !fs.existsSync(dir); i++) await sleep(1000);
    if (!fs.existsSync(dir)) throw new Error('no civic-report folder appeared in the plugins folder within 60s');
    await page.keyboard.press('Escape');
  }, { critical: false });

  await step('install-theme', 'The user installs a theme from the marketplace, applies it, and the app switches to it', async () => {
    await page.keyboard.press('Escape');
    if (!(await page.getByRole('textbox', { name: WORDS.marketSearch }).isVisible().catch(() => false))) await openMarketplace();
    await page.getByRole('textbox', { name: WORDS.marketSearch }).fill('golden sunbreak');
    await page.getByText('Golden Sunbreak', { exact: true }).first().click({ timeout: 30_000 });
    const details = page.getByRole('dialog').filter({ hasText: 'Golden Sunbreak' });
    await details.getByRole('button', { name: WORDS.install }).first().click({ timeout: 15_000 });
    const manifest = path.join(home, '.claude/wecoded-themes/golden-sunbreak/manifest.json');
    for (let i = 0; i < 60 && !fs.existsSync(manifest); i++) await sleep(1000);
    if (!fs.existsSync(manifest)) throw new Error('the theme was not saved to the themes folder within 60s');
    await details.getByRole('button', { name: WORDS.applyTheme }).first().click({ timeout: 30_000 });
    await page.waitForFunction(() => document.documentElement.dataset.theme === 'golden-sunbreak', null, { timeout: 15_000 });
    await snap('theme-applied');
  }, { critical: false });

  // Back to the chat, by the marketplace's own way out. FINDING (2026-11-02): with no chat open there is no way
  // into the skills marketplace at all — it's reached only from the compass in a chat's message bar (Settings has
  // no entry), which is why these steps run before the chat is closed.
  for (let i = 0; i < 3 && !(await page.getByPlaceholder(WORDS.messageBox).isVisible().catch(() => false)); i++) {
    await page.getByRole('button', { name: WORDS.backToChat }).first().click({ timeout: 3_000 }).catch(() => page.keyboard.press('Escape'));
    await sleep(800);
  }

  await step('close-chat', 'The user closes the chat', async () => {
    // "All sessions" (the arrow beside the chat's name), then the chat row's close ✕. WHY by position: neither
    // button has a name of its own until hovered (their tooltips name them only then), so a screen reader can't
    // find them by name either — worth fixing in the app.
    await page.getByRole('button', { name: NAME, exact: true }).first().locator('xpath=following::button[1]').click();
    // In the menu row: name, rename pencil, then the ✕ — which shows only while the row is hovered.
    await page.getByRole('button', { name: NAME, exact: true }).last().hover();
    await page.getByRole('button', { name: `Rename ${NAME}` }).last().locator('xpath=following::button[1]').click({ timeout: 10_000 });
    // FINDING (2026-11-02): the buddy's tip bubble sits on top of this prompt's "Close session" button, so a
    // user must dismiss the tip first — as this does.
    await page.getByRole('button', { name: WORDS.tipGotIt }).click({ timeout: 3_000 }).catch(() => {});
    const confirm = page.getByRole('dialog', { name: WORDS.closeDialog });
    // Its ✕ is also named "Close session"; the confirm button is the one that SHOWS the words.
    await confirm.getByRole('button', { name: WORDS.closeDialog }).filter({ hasText: WORDS.closeDialog }).click({ timeout: 10_000 });
    await page.getByRole('button', { name: WORDS.resume }).waitFor({ timeout: 30_000 });
  }, { critical: false });

  await step('search', 'Searching past chats finds this one by a word in its name, and not by nonsense', async () => {
    await page.getByRole('button', { name: WORDS.resume }).click({ timeout: 10_000 });
    const search = page.getByPlaceholder(WORDS.resumeSearch).first();
    await page.getByText(NAME).first().waitFor({ timeout: 30_000 });
    await search.fill('zzzz-no-such-chat');
    await page.getByText(NAME).first().waitFor({ state: 'hidden', timeout: 15_000 });
    await search.fill('taco');
    await page.getByText(NAME).first().waitFor({ timeout: 15_000 });
    await page.keyboard.press('Escape');
  }, { critical: false });
  await step('open-spreadsheet', "The user opens their own spreadsheet from Projects and sees its cells and the formula's total", async () => {
    for (const f of ['walkthrough-groceries.xlsx', 'walkthrough-letter.docx']) fs.copyFileSync(path.join(FIXTURES, f), path.join(home, f));
    await page.keyboard.press('Escape');
    await page.getByRole('button', { name: WORDS.projects }).click();
    await page.getByText('walkthrough-groceries.xlsx').first().click({ timeout: 30_000 });
    await page.getByText('tortillas', { exact: true }).first().waitFor({ timeout: 30_000 });
    // 12 + 3 + 6: the sheet stores a SUM formula, so 21 showing means formulas are worked out, not just text.
    await page.getByText('21', { exact: true }).first().waitFor({ timeout: 10_000 });
  }, { critical: false });

  await step('open-word', 'The user opens their own Word document from Projects and sees its text', async () => {
    await page.keyboard.press('Escape');
    if (!(await page.getByText('walkthrough-letter.docx').first().isVisible().catch(() => false))) {
      await page.getByRole('button', { name: WORDS.projects }).click();
    }
    await page.getByText('walkthrough-letter.docx').first().click({ timeout: 30_000 });
    await page.getByText(/about pineapples/).first().waitFor({ timeout: 60_000 });
  }, { critical: false });

  // WHY this step (2026-12-13): "Install on Start" (pick a Claude Code model, press Start, the app installs Claude Code
  // first) had never been seen working on a real machine without Claude Code, and the steps above never reach it because
  // the default after API-key sign-in is the app's own assistant. It runs LAST and is not critical, so it cannot break the
  // steps above; make it critical only once it has proven reliable on all three systems.
  await step('install-on-start', 'With Claude Code missing, picking a Claude Code model and pressing Start installs it, then opens a Claude Code session', async () => {
    const notes = [];
    // 1. Claude Code must really be absent, the way a brand-new user's machine is. Where is it found right now?
    const exeName = process.platform === 'win32' ? 'claude.exe' : 'claude';
    const finder = process.platform === 'win32' ? 'where' : 'which';
    const found = () => { const r = spawnSync(finder, ['claude'], { env, encoding: 'utf8', shell: process.platform === 'win32' });
      return r.status === 0 ? String(r.stdout).split(/\r?\n/).map((l) => l.trim()).filter(Boolean) : []; };
    // WHY `home`, not os.homedir(): on Linux the app's home is a made-up folder (HOME is overridden for the app only).
    const usualDir = path.join(home, '.local', 'bin');
    const candidates = new Set([...found(), path.join(usualDir, exeName)]);
    for (const c of candidates) {
      if (!fs.existsSync(c)) continue;
      // The runner image has Claude Code: move it aside for this test (a real user without it has no such file) and say so.
      try { fs.renameSync(c, `${c}.walkthrough-aside`); notes.push(`Claude Code was preinstalled at ${c}; moved aside for this test`); }
      catch (e) { throw new Error(`Claude Code is already on this machine at ${c} and could not be moved aside (${e.code ?? e.message}), so Install on Start cannot be tested here`); }
    }
    if (found().length) throw new Error(`Claude Code is still found on the machine's PATH (${found()[0]}) after moving, so Install on Start cannot be tested here`);
    notes.push('Claude Code absent before the test');

    // 2. Back to the welcome screen with the session form, like a user who has no chat open.
    // WHY a restart (first run, 2026-12-13): the previous step leaves the Word file's viewer window open over everything, and
    // Escape / Back did not reach the welcome screen. Quitting and reopening the app is what a user would do, and it lands
    // on the welcome screen with no chat open, which is the case that shows the installing card in place of the form.
    // WHY the saved default is set to a Claude Code model while the app is closed (owner finding 2026-12-13): the model menu
    // greys out Claude Code rows when Claude Code is missing, so Install on Start cannot be reached by picking one. It IS
    // reached by a person whose saved default is already a Claude Code model (chosen at first-run setup, or Claude Code later
    // removed). The file below is the app's own session-defaults file (main/prefs-service.ts defaultsFilePath: ~/.claude/youcoded-defaults.json);
    // `startModel` is what the start form opens with (App.tsx openWelcomeForm). Merged into what the app wrote, never replacing it.
    const defaultsFile = path.join(home, '.claude', 'youcoded-defaults.json');
    await restart(async () => {
      let cur = {}; try { cur = JSON.parse(fs.readFileSync(defaultsFile, 'utf8')); } catch { /* none yet */ }
      fs.mkdirSync(path.dirname(defaultsFile), { recursive: true });
      fs.writeFileSync(defaultsFile, JSON.stringify({ ...cur, model: 'haiku', startModel: { runtime: 'claude', alias: 'haiku' } }, null, 2));
    });
    notes.push('saved default model set to Claude Code Haiku while the app was closed');
    await page.getByRole('button', { name: WORDS.skipTour }).click({ timeout: 5_000 }).catch(() => {});
    await dismissSlowWarning();
    // WHY its own button finder (second run): after a restart the form shows "Create session", not "Start session". Same job; a user
    // presses whichever Start-like button the form has.
    const startBtn = page.getByRole('button', { name: /^(Start|Create) session$/ });
    const foldBtn = page.getByRole('button', { name: WORDS.newSession });
    for (let i = 0; i < 20 && !(await startBtn.first().isVisible().catch(() => false)); i++) {
      if (await foldBtn.isVisible().catch(() => false)) await foldBtn.click({ timeout: 5_000 }).catch(() => {});
      await page.getByRole('button', { name: WORDS.tipGotIt }).click({ timeout: 500 }).catch(() => {});
      await sleep(750);
    }
    const start = startBtn.first();
    if (!(await start.isVisible().catch(() => false))) throw new Error('the session form never appeared after reopening the app');

    // 3. The form should already show the saved Claude Code model; record it (a user would see it before pressing Start).
    await dismissSlowWarning();
    await sleep(1500);
    await snap('install-on-start-1-form');
    notes.push(`form shows model: "${(await page.getByRole('button', { name: WORDS.modelMenu, exact: true }).innerText().catch(() => 'not found')).replace(/\s+/g, ' ').trim()}"`);

    // 4. Press Start and watch what a user sees: card/band, MB readings, then the session.
    const t0 = Date.now();
    const bar = page.getByRole('progressbar', { name: WORDS.installProgress }).first();
    await dismissSlowWarning();
    await start.click({ timeout: 15_000 });
    const mbRe = /(\d+)\s*(?:of\s*(\d+)\s*)?MB\b/;
    const readings = []; let cardAt = null, shotMb = 0, lastMb = null, total = null;
    const composer = page.getByPlaceholder(WORDS.messageBox);
    const claudeFile = path.join(usualDir, exeName);
    let goneSince = null, endedAt = null;
    for (; Date.now() - t0 < 6 * 60_000; await sleep(300)) {
      await dismissSlowWarning();   // WHY (Windows, run 3): the popup covered the form during this wait; a user dismisses it
      const seenBar = await bar.isVisible().catch(() => false);
      if (seenBar && cardAt === null) { cardAt = Date.now() - t0; await snap('install-on-start-3-installing'); }
      if (seenBar) {
        const m = mbRe.exec(await page.locator('body').innerText().catch(() => ''));
        if (m) { const mb = Number(m[1]); if (m[2]) total = Number(m[2]);
          if (mb !== lastMb) { readings.push(mb); lastMb = mb; if (shotMb++ === 0 || shotMb === 4) await snap(`install-on-start-4-progress-${shotMb}`); } }
        goneSince = null;
      } else if (cardAt !== null) {
        goneSince ??= Date.now();
        if (Date.now() - goneSince > 1500) { endedAt = Date.now() - t0; break; }
      }
      if (cardAt === null && Date.now() - t0 > 20_000) throw new Error('pressed Start with Claude Code missing, but no installing card or progress bar appeared within 20s');
    }
    if (endedAt === null) throw new Error(`the install had not finished after 6 minutes (MB readings seen: ${readings.join(', ') || 'none'})`);
    notes.push(`the installing card showed after ${(cardAt / 1000).toFixed(1)}s and the install ended after ${Math.round(endedAt / 1000)}s`);
    notes.push(`MB readings: ${readings.length ? readings.join(' -> ') : 'none'}${total ? ` of ${total} MB` : ''}`);
    // Progress must advance (two different readings), or at least be a finished state (the install ended and the file is there).
    const advanced = new Set(readings).size >= 2;

    // 5. The install really happened, and a session opened.
    if (!fs.existsSync(claudeFile) && !found().length) throw new Error(`the installing card went away but Claude Code is not on disk at ${claudeFile}; ${notes.join('; ')}`);
    notes.push(`Claude Code is on disk (${claudeFile})`);
    let opened = false;
    for (let i = 0; i < 90 && !opened; i++) { opened = await composer.isVisible().catch(() => false) || await page.locator(WORDS.modelChip).first().isVisible().catch(() => false); if (!opened) await sleep(1000); }
    await sleep(3000);   // let the session's first screen (it may ask to sign in to Claude) settle before the picture
    await snap('install-on-start-5-session');
    if (!opened) throw new Error(`the install finished but no session opened; ${notes.join('; ')}`);
    const chip = (await page.locator(WORDS.modelChip).first().innerText().catch(() => '')).replace(/\s+/g, ' ').trim();
    const sees = (await seen().catch(() => ({ headings: [], buttons: [] })));
    notes.push(`session open (model chip: "${chip}"; headings: ${sees.headings.join(' | ').slice(0, 120)})`);
    if (!advanced) notes.push('NOTE: fewer than two different MB readings were seen (the download may have been too fast to sample)');
    return notes.join('; ');
  }, { critical: false });

} catch {
  // A critical step failed (already in the report); record what the screen does next, to see why.
  await recordUntilQuiet('after-failure', 30_000, 15_000).catch(() => {});
}
finally {
  finish();
  // The app's own log, for diagnosing a failed step (the workflow blanks key-shaped text before saving).
  for (const f of ['.claude/desktop.log']) { try { fs.copyFileSync(path.join(home, f), path.join(out, path.basename(f))); } catch { /* not written yet */ } }
  await browser?.close().catch(() => {});
  app.kill();
}
process.exit(results.every((r) => r.ok) ? 0 : 1);
