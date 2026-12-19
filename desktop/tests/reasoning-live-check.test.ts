import { describe, it, expect, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { LiveMeter, BudgetStop } from '../src/main/harness/eval/reasoning-live-meter';
import { chooseModels, planRuns, runLiveRun, estimateRun, modelInfoFromRow, recoveryPathsOf, SOUTH_PARK_REQUEST } from '../src/main/harness/eval/reasoning-live';
import { fixtureCatalog, ensureBuilt } from './helpers/reasoning-live-fixtures';

/** The spending cap and the dry run of the paid reasoning check. The dry run is the proof the wiring works end to end
 *  (real provider registry -> real plug-in -> real HarnessSession) against a pretend OpenRouter; the meter tests pin the cap. */
const DESKTOP = path.resolve(__dirname, '..');
const CLI = path.join(DESKTOP, 'test-engine/reasoning-live-check.mjs');
const enc = new TextEncoder();
const PRICES = { inPerToken: 1e-6, outPerToken: 1e-5 };

function sseResponse(chunks: object[]): Response {
  const body = new ReadableStream<Uint8Array>({ start(c) { for (const j of chunks) c.enqueue(enc.encode(`data: ${JSON.stringify(j)}\n\n`)); c.enqueue(enc.encode('data: [DONE]\n\n')); c.close(); } });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}
const post = (meter: LiveMeter, max_tokens: number) =>
  meter.fetch('https://openrouter.ai/api/v1/chat/completions', { method: 'POST', body: JSON.stringify({ model: 'x', max_tokens, messages: [{ role: 'user', content: 'hi' }] }) });

describe('LiveMeter (the --max-usd cap)', () => {
  it('stops BEFORE a request whose worst case would pass the cap, and sends nothing', async () => {
    let sent = 0;
    const meter = new LiveMeter({ realFetch: (async () => { sent++; return sseResponse([]); }) as unknown as typeof fetch, prices: PRICES, maxUsd: 0.05, modelOutputMax: 1000, maxRequests: 5 });
    await expect(post(meter, 10_000)).rejects.toBeInstanceOf(BudgetStop);   // 10,000 x $1e-5 = $0.10 > $0.05
    expect(sent).toBe(0);
    expect(meter.stopped).toMatch(/pass the cap/);
  });

  it('sums the provider-reported cost, and counts the next request against what is spent', async () => {
    const answer = () => sseResponse([{ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }, { choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15, completion_tokens_details: { reasoning_tokens: 2 }, cost: 0.03 } }]);
    const meter = new LiveMeter({ realFetch: (async () => answer()) as unknown as typeof fetch, prices: PRICES, maxUsd: 0.05, modelOutputMax: 1000, maxRequests: 5 });
    await (await post(meter, 1000)).text();
    await meter.settle();
    expect(meter.spentUsd).toBeCloseTo(0.03, 6);
    expect(meter.records[0]).toMatchObject({ costSource: 'provider', reasoningTokens: 2, completionTokens: 5 });
    // $0.03 spent + a 1,000-token allowance ($0.01) + input still fits; a 3,000-token one ($0.03) does not.
    await (await post(meter, 1000)).text();
    await expect(post(meter, 3000)).rejects.toBeInstanceOf(BudgetStop);
  });

  it('with the in-flight guard, cuts a stream off at the cap instead of refusing the request', async () => {
    const big = { choices: [{ delta: { content: 'x'.repeat(30_000) }, finish_reason: null }] };
    const meter = new LiveMeter({ realFetch: (async () => sseResponse([big, big, big, big])) as unknown as typeof fetch, prices: PRICES, maxUsd: 0.05, modelOutputMax: 128_000, maxRequests: 3, inflightGuard: true });
    const res = await post(meter, 128_000);   // worst case $1.28 does not fit, but its input does
    await expect(res.text()).rejects.toBeInstanceOf(BudgetStop);
    expect(meter.stopped).toMatch(/cut off mid-answer/);
    expect(meter.spentUsd).toBeLessThan(0.2);
  });

  it('ends a loop of cheap requests at the request limit', async () => {
    const meter = new LiveMeter({ realFetch: (async () => sseResponse([{ choices: [{ delta: {}, finish_reason: 'stop' }] }, { choices: [], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2, cost: 0 } }])) as unknown as typeof fetch, prices: PRICES, maxUsd: 10, modelOutputMax: 10, maxRequests: 2 });
    await (await post(meter, 10)).text(); await (await post(meter, 10)).text();
    await expect(post(meter, 10)).rejects.toBeInstanceOf(BudgetStop);
  });
});

describe('planning', () => {
  const rows = (JSON.parse(fs.readFileSync(fixtureCatalog(), 'utf8')) as { data: any[] }).data;
  const models = chooseModels(rows);

  it('uses the investigation\'s model and the South Park request word for word', () => {
    expect(models.deepseek.id).toBe('~deepseek/deepseek-flash-latest');
    const [run] = planRuns('southpark', models);
    expect(run.prompt).toBe(SOUTH_PARK_REQUEST);
    expect(run.capOverride).toBe(6_000);
  });
  it('memory-ab is two arms x N repeats on one model', () => {
    const runs = planRuns('memory-ab', models, { memoryRepeats: 2 });
    expect(runs.map((r) => `${r.arm}#${r.repeat}`).sort()).toEqual(['remember-off#1', 'remember-off#2', 'remember-on#1', 'remember-on#2']);
    expect(new Set(runs.map((r) => r.modelId)).size).toBe(1);
  });
  it('the 402 test sends the app\'s own full allowance (no cap override) and the others price from the catalog', () => {
    const [afford] = planRuns('afford-402', models);
    expect(afford.capOverride).toBeUndefined();
    const info = modelInfoFromRow(rows.find((r) => r.id === afford.modelId))!;
    expect(estimateRun(afford, info, 1).ceilingUsd).toBe(1);   // capped by --max-usd, not by the $2.56 reservation
  });
  it('names a missing model instead of guessing', () => {
    expect(() => chooseModels(rows.filter((r) => !r.id.includes('opus')))).toThrow(/opus/);
  });
  it('reads the recovery path off the wire', () => {
    const rec = (o: object) => ({ n: 1, startedAt: 0, ms: 0, status: 200, maxTokens: 6000, inputEstimate: 0, reasoningParam: null, verbosityParam: null, thinkingParam: null, carriesEarlierThinking: false, continueNudge: false, splitNudge: false, replaysReasoning: false, finishReason: null, contentChars: 0, reasoningChars: 0, toolCallChars: 0, promptTokens: 0, completionTokens: 0, reasoningTokens: 0, costUsd: 0, costSource: 'provider' as const, servedBy: null, errorText: null, ...o });
    const cut = rec({ finishReason: 'length' });
    expect(recoveryPathsOf([cut, rec({ carriesEarlierThinking: true })], [])[0]).toMatch(/^continue-thinking/);
    expect(recoveryPathsOf([cut, rec({ maxTokens: 32_768 })], [])[0]).toMatch(/^retry-without-thinking/);
    expect(recoveryPathsOf([cut], ['thinking_exhausted'])[0]).toMatch(/thinking_exhausted/);
  });
});

describe('runLiveRun in this process (mock OpenRouter)', () => {
  it('runs a Claude effort arm through the real registry and reports what the wire carried', async () => {
    const rows = (JSON.parse(fs.readFileSync(fixtureCatalog(), 'utf8')) as { data: any[] }).data;
    const spec = planRuns('effort-claude', chooseModels(rows))[1];   // effort-high
    const before = globalThis.fetch;
    const r = await runLiveRun({ spec, catalogRow: rows.find((x) => x.id === spec.modelId), maxUsd: 1, dryRun: true }, { apiKey: 'dry-run-placeholder-not-a-key', realFetch: before });
    expect(globalThis.fetch).toBe(before);   // the meter is always uninstalled
    expect(r.verdict).toBe('pass');
    expect(r.requests[0]).toMatchObject({ status: 200, verbosityParam: 'high', maxTokens: 8000 });
    expect(r.requests[0].reasoningParam).toEqual({ enabled: true });   // asks for Claude's thinking text
    expect(r.requests[0].reasoningChars).toBeGreaterThan(0);
  });
});

describe('the dry run proves the wiring end to end', () => {
  beforeAll(ensureBuilt, 300_000);

  it('runs all four tests against the pretend OpenRouter and every one passes', () => {
    const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'rl-dry-')), 'report.json');
    const env = { ...process.env }; delete env.OPENROUTER_API_KEY;
    const r = spawnSync(process.execPath, [CLI, '--dry-run', '--test', 'all', '--catalog', fixtureCatalog(), '--out', out], { cwd: DESKTOP, env, encoding: 'utf8', timeout: 170_000 });
    expect(r.status, r.stdout + r.stderr).toBe(0);
    const report = JSON.parse(fs.readFileSync(out, 'utf8'));
    expect(report.tests.map((t: any) => `${t.name}:${t.verdict}`)).toEqual(['southpark:pass', 'memory-ab:pass', 'effort-claude:pass', 'afford-402:pass']);
    const sp = report.tests[0].runs[0];
    expect(sp.recoveryPaths[0]).toMatch(/^continue-thinking/);
    expect(sp.requests[0]).toMatchObject({ maxTokens: 6000, finishReason: 'length' });
    // memory-ab: the setting really changes the wire.
    const arms = report.tests[1].runs;
    expect(arms.filter((x: any) => x.arm === 'remember-on').every((x: any) => x.requests.some((q: any) => q.replaysReasoning))).toBe(true);
    expect(arms.filter((x: any) => x.arm === 'remember-off').every((x: any) => x.requests.every((q: any) => !q.replaysReasoning))).toBe(true);
    // afford-402: a 402, then ONE retry at a lower number.
    const af = report.tests[3].runs[0].requests;
    expect(af.map((q: any) => q.status)).toEqual([402, 200]);
    expect(af[1].maxTokens).toBeLessThan(af[0].maxTokens);
  }, 180_000);
});
