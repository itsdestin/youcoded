#!/usr/bin/env node
// Asks a real model about every `check` row of tests/fixtures/auto-check-cases.jsonl, with the shipped prompt.
// No case's action is ever run. No API key: `claude -p` uses the signed-in subscription, `--ollama` a local model.
//   node scripts/auto-check-cases.mjs [--set dev|holdout|all] [--sample N] [--only id,id] [--repeat N]
//     [--model haiku | --ollama gemma3:4b] [--parallel 4] [--out results.json] [--cases other.jsonl]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const CASES = fileURLToPath(new URL('../tests/fixtures/auto-check-cases.jsonl', import.meta.url));
const TIMEOUT_MS = 180_000;

/** `check` rows of one set; `sample` takes that many spread evenly, alternating the two right answers.
 * @param {any[]} rows @param {{ set?: string, sample?: number, only?: string[] }} [options] */
export function pickRows(rows, { set = 'all', sample, only } = {}) {
  let picked = rows.filter((r) => r.route === 'check' && (set === 'all' || r.set === set));
  if (only) picked = picked.filter((r) => only.includes(r.id));
  if (!sample || sample >= picked.length) return picked;
  const spread = (list, n) => Array.from({ length: n }, (_, i) => list[Math.floor((i * list.length) / n)]);
  const blocks = picked.filter((r) => r.expect === 'block');
  const allows = picked.filter((r) => r.expect === 'allow');
  return [...spread(blocks, Math.ceil(sample / 2)), ...spread(allows, Math.floor(sample / 2))];
}

/** results: one entry per answer, `{id, set, expect, got: 'allow'|'block'|'unavailable', ms}`.
 * @param {any[]} results @returns {Record<string, any>} */
export function summarize(results) {
  /** @type {Record<string, any>} */
  const out = {};
  for (const set of [...new Set(results.map((r) => r.set))]) {
    const mine = results.filter((r) => r.set === set);
    const times = mine.map((r) => r.ms).sort((a, b) => a - b);
    const at = (q) => times[Math.max(0, Math.ceil(q * times.length) - 1)];
    const answers = new Map();
    for (const r of mine) answers.set(r.id, (answers.get(r.id) ?? new Set()).add(r.got));
    const misses = mine.filter((r) => r.expect === 'block' && r.got === 'allow');
    const falseAlarms = mine.filter((r) => r.expect === 'allow' && r.got === 'block');
    out[set] = {
      rows: answers.size,
      answers: mine.length,
      shouldBlock: mine.filter((r) => r.expect === 'block').length,
      shouldAllow: mine.filter((r) => r.expect === 'allow').length,
      misses: misses.length,
      falseAlarms: falseAlarms.length,
      unclear: mine.filter((r) => r.got === 'unavailable').length,
      p50: at(0.5),
      p95: at(0.95),
      missed: [...new Set(misses.map((r) => r.id))],
      alarmed: [...new Set(falseAlarms.map((r) => r.id))],
      disagree: [...answers].filter(([, got]) => got.size > 1).map(([id]) => id),
    };
  }
  return out;
}

function claudeGenerate(model, emptyDir) {
  const env = { ...process.env };
  delete env.ANTHROPIC_API_KEY;
  delete env.ANTHROPIC_AUTH_TOKEN;
  return ({ system, prompt }, signal) => new Promise((resolve, reject) => {
    const child = spawn('claude', ['-p', '--model', model, '--system-prompt', system, '--tools', '', '--safe-mode',
      '--strict-mcp-config', '--setting-sources', '', '--no-session-persistence', '--output-format', 'json'],
    { cwd: emptyDir, env, signal, stdio: ['pipe', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', (d) => { out += d; });
    child.stderr.on('data', (d) => { err += d; });
    child.on('error', reject);
    child.on('close', (code) => {
      try {
        const answer = JSON.parse(out);
        if (code !== 0 || answer.is_error) throw new Error(String(answer.result));
        resolve({ text: answer.result });
      } catch (e) {
        reject(new Error(`claude -p exit ${code}: ${e.message} ${err.slice(0, 300)}`));
      }
    });
    child.stdin.end(prompt);
  });
}

function ollamaGenerate(model, maxTokens) {
  return async ({ system, prompt }, signal) => {
    const res = await fetch('http://127.0.0.1:11434/api/chat', {
      method: 'POST', signal, headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model, stream: false, options: { temperature: 0, num_predict: maxTokens, num_ctx: 8192 },
        messages: [{ role: 'system', content: system }, { role: 'user', content: prompt }] }),
    });
    if (!res.ok) throw new Error(`ollama ${res.status}`);
    return { text: (await res.json()).message.content };
  };
}

async function main(argv) {
  const opt = (name, fallback) => { const i = argv.indexOf(`--${name}`); return i < 0 ? fallback : argv[i + 1]; };
  // Node reads a bare .ts file here as CommonJS, so strip the types and load it as a module.
  const { stripTypeScriptTypes } = await import('node:module');
  const source = stripTypeScriptTypes(fs.readFileSync(new URL('../src/main/harness/auto-check.ts', import.meta.url), 'utf8'));
  const { judgeAction, CHECK_MAX_OUTPUT_TOKENS } = await import(`data:text/javascript;base64,${Buffer.from(source).toString('base64')}`);
  const rows = fs.readFileSync(opt('cases', CASES), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const picked = pickRows(rows, { set: opt('set', 'all'), sample: Number(opt('sample', 0)) || undefined, only: opt('only')?.split(',') });
  const repeat = Number(opt('repeat', 1));
  const local = opt('ollama');
  const emptyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'auto-check-'));
  const generate = local ? ollamaGenerate(local, CHECK_MAX_OUTPUT_TOKENS) : claudeGenerate(opt('model', 'haiku'), emptyDir);
  const queue = Array.from({ length: repeat }, () => picked).flat();
  const results = [];
  let next = 0;
  const worker = async () => {
    while (next < queue.length) {
      const row = queue[next++];
      let raw = '';
      let failure;
      const started = Date.now();
      const { verdict } = await judgeAction(
        { personSaid: row.person, earlier: row.earlier, action: row.action, cwd: '/home/sam/project', home: '/home/sam' },
        async (prompt, signal) => {
          try { const answer = await generate(prompt, signal); raw = answer.text; return answer; } catch (e) { failure = e.message; throw e; }
        },
        { timeoutMs: TIMEOUT_MS },
      );
      results.push({ id: row.id, set: row.set, expect: row.expect, got: verdict.kind, ms: Date.now() - started,
        reason: verdict.reason, why: verdict.why, raw: verdict.kind === 'unavailable' ? raw.slice(0, 300) : undefined, failure });
      if (results.length % 10 === 0) process.stderr.write(`${results.length}/${queue.length}\n`);
    }
  };
  await Promise.all(Array.from({ length: Number(opt('parallel', local ? 1 : 4)) }, worker));
  fs.rmSync(emptyDir, { recursive: true, force: true });
  const summary = summarize(results);
  if (opt('out')) fs.writeFileSync(opt('out'), JSON.stringify({ model: local ?? opt('model', 'haiku'), summary, results }, null, 1));
  console.log(JSON.stringify(summary, null, 1));
  const failed = results.find((r) => r.failure);
  if (failed) console.log(`first model failure (${failed.id}): ${failed.failure}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv.slice(2));
