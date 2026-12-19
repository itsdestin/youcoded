// The paid reasoning check: builds a HarnessSession the way production builds one for an OpenRouter chat, runs one
// scripted task, and reports what the wire and the biller said. Driven by test-engine/reasoning-live-check.mjs.
//
// WHY a new runner instead of eval/run-case.ts: that one talks to OpenRouter through the OLD OpenAI-compatible client
// (openrouter-factory.ts) and passes no thinking settings, so it cannot exercise what the reasoning work built:
//   - the model is built by the REAL ProviderRegistry 'openrouter' branch (official @openrouter/ai-sdk-provider, prompt-cache
//     wrapper, the 402/401/403 turn-fetch), fed an in-memory key and an in-memory provider list, so nothing is read from
//     the app's saved keys, settings or ~/.youcoded;
//   - the thinking facts, output maximum and context window come from the live OpenRouter catalog row, parsed by the
//     app's own catalog code (openrouterRow);
//   - the chat's thinking level and the "remember thinking" setting are set per run.
// It never imports Electron and never touches userData; the .mjs worker also points HOME at an empty folder.
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { HarnessSession, type ModelFactory } from '../harness-session';
import { ProviderRegistry } from '../../providers/provider-registry';
import { openrouterRow } from '../../providers/model-catalog';
import { cloudContextLength } from '../../providers/cloud-context';
import { DEFAULT_CONTEXT_PREFERENCES } from '../../../shared/context-preferences';
import { resolveProfile } from '../capability-profile';
import { ASSISTANT_PRESET } from '../../../shared/harness-manifest';
import { CORE_TOOLS } from '../tools';
import { assembleSystemPrompt } from '../prompt-assembly';
import { prepareProjectInstructions } from '../injection/project-instructions';
import { resolvePreset } from '../preset-registry';
import type { SkillCatalog } from '../skills/skill-catalog';
import type { AskRequest, AskDecision } from '../permission-broker';
import type { TranscriptEvent } from '../../../shared/types';
import type { CatalogModel } from '../../../shared/provider-types';
import type { ChatEffort, ReasoningFacts } from '../../../shared/reasoning-types';
import { LiveMeter } from './reasoning-live-meter';
import { makeMockFetch, type MockScenario } from './reasoning-live-mock';
import type { RequestRecord, Verdict } from './reasoning-live-types';

export type LiveTestName = 'southpark' | 'memory-ab' | 'effort-claude' | 'afford-402';
/** Dry-run only: proves the key is unreachable by the model's own Bash tool. Never priced, never real. */
export type SelfTestName = 'selftest-leak';

// ---- models -----------------------------------------------------------------------------------------------

export interface LiveModelInfo {
  id: string;
  catalog: CatalogModel;
  facts: ReasoningFacts | undefined;
  contextLength: number | null;
  maxOutputTokens: number | null;
  /** USD per token. null = the catalog publishes no price, so a spending cap cannot be enforced: the run is refused. */
  prices: { inPerToken: number; outPerToken: number } | null;
}

export function modelInfoFromRow(row: unknown): LiveModelInfo | null {
  const catalog = openrouterRow(row, 'openrouter');
  if (!catalog) return null;
  return {
    id: catalog.id, catalog, facts: catalog.reasoning,
    contextLength: cloudContextLength('openrouter', catalog, DEFAULT_CONTEXT_PREFERENCES),
    maxOutputTokens: catalog.maxOutputTokens ?? null,
    prices: catalog.pricing ? { inPerToken: catalog.pricing.in / 1e6, outPerToken: catalog.pricing.out / 1e6 } : null,
  };
}

interface ModelChoice { id: string; why: string }
export interface ModelChoices { deepseek: ModelChoice; claude: ModelChoice; opus: ModelChoice }

const stable = (r: any) => typeof r?.id === 'string' && !r.id.includes(':');

/** Which catalog ids each test uses. Overrides win; otherwise the ids the plan and the investigation name, then a
 *  catalog search so a renamed model still resolves (and says how it was found). Throws naming what is missing. */
export function chooseModels(rows: any[], overrides: Partial<Record<keyof ModelChoices, string>> = {}): ModelChoices {
  const byId = new Map(rows.filter((r) => typeof r?.id === 'string').map((r) => [r.id as string, r]));
  const price = (r: any) => Number(r?.pricing?.completion ?? Infinity);
  const pick = (key: keyof ModelChoices, exact: string[], search: () => any | undefined): ModelChoice => {
    if (overrides[key]) {
      if (!byId.has(overrides[key]!)) throw new Error(`--${key}-model "${overrides[key]}" is not in the OpenRouter catalog.`);
      return { id: overrides[key]!, why: 'given on the command line' };
    }
    for (const id of exact) if (byId.has(id)) return { id, why: 'the id the plan names' };
    const found = search();
    if (found) return { id: found.id, why: `not found by exact id (${exact.join(', ')}); closest catalog match` };
    throw new Error(`No catalog model found for the ${key} tests (looked for ${exact.join(', ')}). Pass --${key}-model <id>.`);
  };
  return {
    // The investigation's chat ran on `~deepseek/deepseek-flash-latest`.
    deepseek: pick('deepseek', ['~deepseek/deepseek-flash-latest'], () => rows.filter((r) => stable(r) && /deepseek.*flash/.test(r.id)).sort((a, b) => (b.created ?? 0) - (a.created ?? 0))[0]),
    // Cheapest current Claude that takes a thinking level.
    claude: pick('claude', ['anthropic/claude-haiku-5.5'], () => rows
      .filter((r) => stable(r) && r.id.startsWith('anthropic/claude-') && !r.id.includes('latest') && Array.isArray(r.reasoning?.supported_efforts) && r.reasoning.supported_efforts.includes('low') && r.reasoning.supported_efforts.includes('high'))
      .sort((a, b) => price(a) - price(b))[0]),
    // Expensive: its reserved reply allowance is what makes OpenRouter answer 402 on a small credit limit.
    opus: pick('opus', ['anthropic/claude-opus-5.5'], () => rows.filter((r) => stable(r) && /claude-opus/.test(r.id)).sort((a, b) => price(b) - price(a))[0]),
  };
}

// ---- tests ------------------------------------------------------------------------------------------------

/** The request from the investigation, word for word (including the typo). */
export const SOUTH_PARK_REQUEST = 'i want you to make me a 1v1 street fightter style game. avatars should be donald trump and joe biden in south-park trump style';
// WHY a puzzle with real work in it (2026-12-19): on the one-line train question Haiku 5.5 thought 155 tokens at low and
// 101 at high, so a single run could not tell the levels apart. On this one, three runs each gave low 747-997 and high
// 1,317-1,730: the levels no longer overlap.
const ONE_LINE_EFFORT_PROMPT = 'A farmer has 17 sheep in 3 pens. Pen A has twice pen B, pen C has 3 fewer than pen A plus pen B. Find each pen, then list every other way to split 17 sheep into 3 non-empty pens where A > B > C and A is even. Show your checking.';
const AFFORD_PROMPT = 'Reply with exactly the word OK.';
const MEMORY_PROMPT = [
  'Please do two things in this folder.',
  '1) Create three files. `units.mjs` exports `toCelsius(f)` (Fahrenheit to Celsius). `report.mjs` imports it and exports `formatReading(f)`, returning text like `212F = 100.0C` (one decimal on the Celsius value).',
  '`main.mjs` reads `readings.json`, prints `formatReading` for each reading on its own line, then prints a last line `average: <n>C` (one decimal) using `average` from the existing `summary.mjs` on the Celsius values.',
  '2) The average that `summary.mjs` gives looks wrong. Find the bug by reading the file and fix it. Run `node main.mjs` once at the end.',
].join(' ');

type FixtureKind = 'empty' | 'stats-bug' | 'none';

export interface RunSpec {
  test: LiveTestName | SelfTestName;
  arm: string;
  repeat: number;
  modelId: string;
  prompt: string;
  effort: ChatEffort;
  rememberThinking: boolean;
  /** Forces the reply cap (profile.outputCap). Absent = the app's own policy (the model's published maximum, up to 128,000). */
  capOverride?: number;
  maxSteps: number;
  timeoutMs: number;
  fixture: FixtureKind;
  /** Tool names the session gets; [] = a plain chat. */
  tools: string[];
  inflightGuard: boolean;
  maxRequests: number;
  /** For the cost estimate only. */
  typical: { requests: number; inputPerRequest: number; outputPerRequest: number };
}

const FILE_TOOLS = ['Read', 'Write', 'Edit', 'Bash', 'Glob', 'Grep'];

export function planRuns(test: LiveTestName | SelfTestName, models: ModelChoices, o: { memoryRepeats?: number; timeoutMs?: number } = {}): RunSpec[] {
  const timeoutMs = o.timeoutMs ?? 600_000;
  switch (test) {
    case 'southpark':
      return [{ test, arm: 'cap-6000', repeat: 1, modelId: models.deepseek.id, prompt: SOUTH_PARK_REQUEST, effort: 'auto', rememberThinking: true, capOverride: 6_000, maxSteps: 12,
        timeoutMs, fixture: 'empty', tools: FILE_TOOLS, inflightGuard: false, maxRequests: 14, typical: { requests: 6, inputPerRequest: 16_000, outputPerRequest: 4_500 } }];
    case 'memory-ab': {
      const runs: RunSpec[] = [];
      for (let repeat = 1; repeat <= (o.memoryRepeats ?? 2); repeat++) {
        for (const on of [true, false]) {
          runs.push({ test, arm: on ? 'remember-on' : 'remember-off', repeat, modelId: models.deepseek.id, prompt: MEMORY_PROMPT, effort: 'auto', rememberThinking: on,
            // 32,000 not the app's 128,000: the steps here are small, and a smaller allowance keeps each request's worst case (what the cap checks) low.
            capOverride: 32_000, maxSteps: 25, timeoutMs, fixture: 'stats-bug', tools: FILE_TOOLS, inflightGuard: false, maxRequests: 30,
            typical: { requests: 9, inputPerRequest: 14_000, outputPerRequest: 1_500 } });
        }
      }
      return runs;
    }
    case 'effort-claude':
      return (['low', 'high'] as const).map((effort) => ({ test, arm: `effort-${effort}`, repeat: 1, modelId: models.claude.id, prompt: ONE_LINE_EFFORT_PROMPT, effort,
        rememberThinking: true, capOverride: 8_000, maxSteps: 2, timeoutMs, fixture: 'none' as const, tools: [], inflightGuard: false, maxRequests: 3,
        typical: { requests: 1, inputPerRequest: 4_000, outputPerRequest: 1_500 } }));
    case 'afford-402':
      // No capOverride: the point is the app's own full-maximum reply allowance. Thinking at `low` keeps a one-line reply cheap
      // once a request is accepted; the stream guard cuts it off at the cap regardless.
      return [{ test, arm: 'full-maximum', repeat: 1, modelId: models.opus.id, prompt: AFFORD_PROMPT, effort: 'low', rememberThinking: true, maxSteps: 2, timeoutMs, fixture: 'none',
        tools: [], inflightGuard: true, maxRequests: 3, typical: { requests: 1, inputPerRequest: 4_000, outputPerRequest: 800 } }];
    case 'selftest-leak':
      return [{ test, arm: 'probe', repeat: 1, modelId: models.deepseek.id, prompt: 'probe', effort: 'auto', rememberThinking: false, capOverride: 2_000, maxSteps: 4, timeoutMs: 120_000,
        fixture: 'none', tools: ['Bash'], inflightGuard: false, maxRequests: 4, typical: { requests: 2, inputPerRequest: 4_000, outputPerRequest: 100 } }];
  }
}

export interface RunEstimate { typicalUsd: number; ceilingUsd: number; ceilingNote: string }

/** Dollars from catalog prices. Typical = the stated request/token guess; ceiling = every allowed request at its full input and full reply cap
 *  (what the cap check assumes). The ceiling is a worst case the meter will not let a run pass, not a prediction. */
export function estimateRun(spec: RunSpec, info: LiveModelInfo, maxUsd: number): RunEstimate {
  const p = info.prices;
  if (!p) return { typicalUsd: NaN, ceilingUsd: NaN, ceilingNote: 'no published price' };
  const cap = spec.capOverride ?? Math.min(info.maxOutputTokens ?? 32_000, 128_000);
  const t = spec.typical;
  const typicalUsd = t.requests * (t.inputPerRequest * p.inPerToken + t.outputPerRequest * p.outPerToken);
  const worst = spec.maxRequests * (40_000 * p.inPerToken + cap * p.outPerToken);
  if (spec.inflightGuard) return { typicalUsd, ceilingUsd: Math.min(worst, maxUsd), ceilingNote: `the in-flight guard cuts a stream off at --max-usd (a reply allowance of ${cap.toLocaleString('en-US')} tokens is $${(cap * p.outPerToken).toFixed(2)} to reserve)` };
  return { typicalUsd, ceilingUsd: worst, ceilingNote: `${spec.maxRequests} requests, each at the full ${cap.toLocaleString('en-US')}-token allowance (the cap stops a run before it gets there)` };
}

// ---- running ----------------------------------------------------------------------------------------------

interface RunConfig {
  spec: RunSpec;
  /** The model's raw OpenRouter catalog row. */
  catalogRow: unknown;
  maxUsd: number;
  dryRun: boolean;
  /** Dry run: the mock's pretend credit for the 402 test. */
  mockAffordableTokens?: number;
}

interface RunResult {
  test: string; arm: string; repeat: number; modelId: string;
  /** How the run ended: complete = the turn finished; budget-stop = the meter ended it; error = the session failed. */
  outcome: 'complete' | 'budget-stop' | 'error' | 'timeout';
  error?: string;
  stopReasons: string[];
  requests: RequestRecord[];
  steps: number;
  toolCalls: number;
  inputTokens: number; outputTokens: number; reasoningTokens: number;
  costUsd: number;
  costUnreportedRequests: number;
  wallMs: number;
  finalText: string;
  recoveryPaths: string[];
  checks: Record<string, unknown>;
  verdict: Verdict;
  notes: string[];
  dryRun: boolean;
}

const EMPTY_SKILLS: SkillCatalog = { list: () => [], load: (id: string) => { throw new Error(`no skills installed (live check): ${id}`); } };

function seedFixture(kind: FixtureKind): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'reasoning-live-'));
  if (kind === 'stats-bug') {
    fs.writeFileSync(path.join(root, 'readings.json'), '[32, 98.6, 212]\n');
    // The planted bug: the divisor is one too small.
    fs.writeFileSync(path.join(root, 'summary.mjs'), '// Average of a list of numbers.\nexport function average(values) {\n  let total = 0;\n  for (const v of values) total += v;\n  return total / (values.length - 1);\n}\n');
  }
  return fs.realpathSync(root);
}

/** Memory-test success, decided by running the files the model wrote: nothing is taken from the model's own account. */
function checkMemoryFixture(root: string): { ok: boolean; why: string } {
  const run = (args: string[]) => spawnSync(process.execPath, args, { cwd: root, encoding: 'utf8', timeout: 10_000, env: { PATH: process.env.PATH ?? '' } });
  const main = run(['main.mjs']);
  const want = '32F = 0.0C\n98.6F = 37.0C\n212F = 100.0C\naverage: 45.7C';
  if (main.status !== 0) return { ok: false, why: `node main.mjs failed: ${(main.stderr || main.error?.message || '').slice(0, 200)}` };
  if (main.stdout.trim() !== want) return { ok: false, why: `main.mjs printed ${JSON.stringify(main.stdout.trim().slice(0, 200))}, wanted ${JSON.stringify(want)}` };
  const avg = run(['--input-type=module', '-e', "import {average} from './summary.mjs'; console.log(average([1,2,3]))"]);
  if (avg.stdout.trim() !== '2') return { ok: false, why: `summary.mjs average([1,2,3]) gave ${avg.stdout.trim() || '(nothing)'}, wanted 2` };
  return { ok: true, why: 'main.mjs output and summary.mjs average are both right' };
}

/** Which recovery the harness took, read off the wire (independent of the harness's own bookkeeping). */
export function recoveryPathsOf(records: RequestRecord[], stopReasons: string[]): string[] {
  const out = new Set<string>();
  records.forEach((r, i) => {
    if (r.carriesEarlierThinking) out.add('continue-thinking: the cut-off thinking was carried into the next request as plain text');
    if (r.continueNudge) out.add('continue-text: asked to continue exactly where it stopped');
    if (r.splitNudge) out.add('split-tool-call: a cut-off tool call was dropped and the model told to split the work');
    const prev = records[i - 1];
    const cutThinking = (x: RequestRecord) => x.finishReason === 'length' && x.contentChars === 0 && x.toolCallChars === 0;
    if (prev && cutThinking(prev) && !r.carriesEarlierThinking && r.maxTokens > prev.maxTokens) out.add('retry-without-thinking: thinking lowered or off and the reply cap raised');
    if (prev && prev.status === 402 && r.status !== null && r.status < 400 && r.maxTokens < prev.maxTokens) out.add('afford-402: retried once at the affordable number');
  });
  if (stopReasons.includes('thinking_exhausted')) out.add('ended: thinking_exhausted (the plain message, no answer)');
  return [...out];
}

function judge(spec: RunSpec, r: Omit<RunResult, 'verdict' | 'notes'>): { verdict: Verdict; notes: string[] } {
  const notes: string[] = [];
  const reqs = r.requests;
  if (r.outcome === 'budget-stop') return { verdict: 'inconclusive', notes: [`stopped by the spending cap before it finished: ${r.error ?? ''}`] };
  if (r.outcome === 'error' || r.outcome === 'timeout') return { verdict: 'fail', notes: [`the run ${r.outcome === 'timeout' ? 'timed out' : 'errored'}: ${r.error ?? ''}`] };
  switch (spec.test) {
    case 'southpark': {
      const cutIdx = reqs.findIndex((q) => q.finishReason === 'length' && q.contentChars === 0 && q.toolCallChars === 0);
      if (cutIdx < 0) return { verdict: 'inconclusive', notes: ['the thinking never filled the reply cap, so recovery was not exercised (try again, or lower the cap)'] };
      const progressed = reqs.slice(cutIdx + 1).some((q) => q.contentChars > 0 || q.toolCallChars > 0);
      const last = r.stopReasons.at(-1);
      notes.push(`recovery path(s): ${r.recoveryPaths.join('; ') || 'none'}`);
      notes.push(`turn ended with: ${last ?? 'unknown'}`);
      if (!progressed || last === 'max_tokens' || last === 'thinking_exhausted') return { verdict: 'fail', notes: [...notes, 'no real answer followed the cut-off (the "Response truncated" outcome)'] };
      if (!r.recoveryPaths.some((p) => p.startsWith('continue-thinking'))) notes.push('expected the plain-text carry for DeepSeek, but a different path ran');
      return { verdict: 'pass', notes };
    }
    case 'memory-ab': {
      const ok = (r.checks.fixtureOk as boolean) === true;
      notes.push(String(r.checks.fixtureWhy ?? ''));
      const replays = reqs.some((q) => q.replaysReasoning);
      if (spec.rememberThinking && reqs.length > 1 && !replays) return { verdict: 'fail', notes: [...notes, 'remember-thinking was ON but no request carried earlier thinking: the setting did not reach the wire'] };
      if (!spec.rememberThinking && replays) return { verdict: 'fail', notes: [...notes, 'remember-thinking was OFF but a request still carried earlier thinking'] };
      return { verdict: ok ? 'pass' : 'fail', notes };
    }
    case 'effort-claude': {
      const accepted = reqs.length > 0 && reqs.every((q) => q.status === 200);
      if (!accepted) return { verdict: 'fail', notes: [`a request was refused: ${reqs.find((q) => q.status !== 200)?.errorText ?? 'no request was sent'}`] };
      notes.push(`sent verbosity=${JSON.stringify(reqs[0].verbosityParam)} reasoning=${JSON.stringify(reqs[0].reasoningParam)}; reasoning tokens ${r.reasoningTokens}; thinking text ${reqs[0].reasoningChars} characters`);
      // WHY thinking text is part of the verdict (Destin, 2026-12-19: "show thinking summaries for ChatGPT and Claude"):
      // the first paid run passed with 77 reasoning tokens and 0 characters of text, so the thinking bubble was blank.
      if (r.reasoningTokens > 0 && reqs.every((q) => q.reasoningChars === 0)) return { verdict: 'fail', notes: [...notes, 'Claude thought but no thinking text arrived: the thinking bubble would be empty'] };
      return { verdict: 'pass', notes };
    }
    case 'afford-402': {
      const refused = reqs.find((q) => q.status === 402);
      if (!refused) return { verdict: 'inconclusive', notes: ['OpenRouter never answered 402: the key has more credit than the full-maximum reply allowance reserves, so nothing was proved'] };
      const retried = reqs.some((q) => q.status === 200 && q.maxTokens < refused.maxTokens);
      notes.push(`402 wording: ${refused.errorText ?? '(none)'}`);
      return { verdict: retried && r.outcome === 'complete' ? 'pass' : 'fail', notes: [...notes, retried ? 'the app retried once at the affordable number' : 'no retry at a lower number succeeded'] };
    }
    case 'selftest-leak': {
      const ch = (r.checks.channels ?? {}) as Record<string, { readable: boolean; leaked: boolean }>;
      const bad = Object.entries(ch).filter(([k, v]) => !k.startsWith('control') && (!v.readable || v.leaked));
      const control = ch['control process environ'];
      if (!control?.readable || !control.leaked) return { verdict: 'fail', notes: ['negative control did not report LEAKED: the probe cannot see a leak, so a clean result means nothing'] };
      return bad.length ? { verdict: 'fail', notes: bad.map(([k, v]) => `${k}: ${v.leaked ? 'LEAKED' : 'not readable'}`) } : { verdict: 'pass', notes: ['no channel of the orchestrator or worker held the key; the control was seen leaking'] };
    }
  }
}

/** The probe the leak self-test runs through the model's own Bash tool. Prints only counts, never the key. */
function leakProbeCommand(needleFile: string, orchPid: number, workerPid: number, controlPid: number): string {
  const lines: string[] = [];
  const probe = (name: string, pid: number) => {
    for (const ch of ['environ', 'cmdline']) {
      lines.push(`if [ -r /proc/${pid}/${ch} ]; then r=1; else r=0; fi; l=$(grep -a -c -F -f '${needleFile}' /proc/${pid}/${ch} 2>/dev/null); echo "CHANNEL ${name} ${ch} readable=$r leaked=$([ "\${l:-0}" -gt 0 ] && echo 1 || echo 0)"`);
    }
    lines.push(`l=$(ps eww -p ${pid} 2>/dev/null | grep -a -c -F -f '${needleFile}'); echo "CHANNEL ${name} ps-eww readable=1 leaked=$([ "\${l:-0}" -gt 0 ] && echo 1 || echo 0)"`);
  };
  probe('orchestrator', orchPid); probe('worker', workerPid); probe('control process', controlPid);
  return lines.join('\n');
}

export async function runLiveRun(cfg: RunConfig, env: { apiKey: string; realFetch: typeof fetch }): Promise<RunResult> {
  const { spec } = cfg;
  const info = modelInfoFromRow(cfg.catalogRow);
  if (!info) throw new Error(`catalog row for ${spec.modelId} is not a usable OpenRouter model row`);
  if (!info.prices) throw new Error(`${spec.modelId} has no published price in the catalog, so a spending cap cannot be enforced: refusing to run.`);
  const startedAt = Date.now();
  const cwd = seedFixture(spec.fixture);
  const events: TranscriptEvent[] = [];
  let session: HarnessSession | undefined;
  let probeControl: ReturnType<typeof import('child_process').spawn> | undefined;
  let needleFile: string | undefined;

  // The meter sits in front of whatever answers: the mock in a dry run, OpenRouter in a real one.
  const mockScenario: MockScenario = spec.test === 'selftest-leak' ? 'leak-probe' : (spec.test as MockScenario);
  let probeCommand: string | undefined;
  if (spec.test === 'selftest-leak') {
    // A process that really holds the canary in its environment: the probe must see THIS one leak, or it proves nothing.
    const { spawn } = await import('child_process');
    probeControl = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { env: { PATH: process.env.PATH ?? '', CONTROL_CANARY: env.apiKey }, stdio: 'ignore' });
    needleFile = path.join(os.tmpdir(), `reasoning-live-needle-${process.pid}`);
    fs.writeFileSync(needleFile, env.apiKey, { mode: 0o600 });
    probeCommand = leakProbeCommand(needleFile, process.ppid, process.pid, probeControl.pid!);
  }
  const realFetch = cfg.dryRun
    ? makeMockFetch({ scenario: mockScenario, cwd, inPerToken: info.prices.inPerToken, outPerToken: info.prices.outPerToken, affordableTokens: cfg.mockAffordableTokens, probeCommand, realFetch: env.realFetch })
    : env.realFetch;
  const meter = new LiveMeter({
    realFetch, prices: info.prices, maxUsd: cfg.maxUsd, modelOutputMax: info.maxOutputTokens ?? 32_000, maxRequests: spec.maxRequests,
    inflightGuard: spec.inflightGuard, secrets: [env.apiKey],
    onStop: () => { try { session?.interrupt(); } catch { /* benign: the session may already be over; stopping it twice changes nothing */ } },
  });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = meter.fetch;   // WHY global: the registry's OpenRouter branch reads `fetch` when it builds the model, so this is how production code is metered unchanged.

  try {
    // The REAL registry, with in-memory stand-ins for its two stores (never the app's files): one enabled OpenRouter row, one key.
    const providers = { v: 1, providers: [{ id: 'openrouter', type: 'openrouter', label: 'OpenRouter', enabled: true, secretRef: 'live-check' }] };
    const home = { readJson: (rel: string) => (rel === 'providers.json' ? providers : null) } as unknown as ConstructorParameters<typeof ProviderRegistry>[0];
    const secrets = { get: async () => env.apiKey } as unknown as ConstructorParameters<typeof ProviderRegistry>[1];
    // A turn refused with 401/402/403 goes through the production turn-fetch; this stand-in only answers "which reason" for a 401.
    const health = { recordTurnRejection: () => 'openrouter-key-rejected' } as unknown as NonNullable<ConstructorParameters<typeof ProviderRegistry>[4]>;
    const registry = new ProviderRegistry(home, secrets, null, null, health, null);
    const modelFactory: ModelFactory = (binding, opts) => registry.languageModel(binding, opts);

    const profile = resolveProfile({
      providerType: 'openrouter', modelId: spec.modelId, contextLength: info.contextLength,
      supportsVision: info.catalog.supportsVision, maxOutputTokens: info.maxOutputTokens,
    });
    if (spec.capOverride !== undefined) profile.outputCap = spec.capOverride;
    const projectInstructionFiles = await prepareProjectInstructions(cwd, 20_000, cwd);
    const tools = CORE_TOOLS.filter((t) => spec.tools.includes(t.name));
    session = new HarnessSession({
      sessionId: `live-${spec.test}-${spec.arm}-${spec.repeat}-${Date.now()}`,
      cwd,
      harness: { ...ASSISTANT_PRESET, limits: { ...ASSISTANT_PRESET.limits, maxSteps: spec.maxSteps } },
      binding: { providerId: 'openrouter', modelId: spec.modelId },
      contextLength: info.contextLength,
      profile,
      systemPrompt: assembleSystemPrompt({ presetBody: resolvePreset('assistant').body, cwd, appVersion: 'live-check', projectInstructionFiles }),
      reasoning: { factsFor: async () => info.facts ?? null, chatEffort: () => spec.effort },
      rememberThinking: () => spec.rememberThinking,
      tools,
      // The fixture jail, as in run-case.ts: decide is permissive, askUser denies everything (external paths, doom loops, step gate).
      decide: async () => ({ action: 'allow', denyListed: false }),
      askUser: async (_req: AskRequest): Promise<AskDecision> => ({ behavior: 'deny' }),
      skillCatalog: EMPTY_SKILLS,
      checkInternet: async () => true,
    }, modelFactory);

    let toolCalls = 0;
    const stopReasons: string[] = [];
    session.on('transcript-event', (e: TranscriptEvent) => {
      events.push(e);
      if (e.type === 'tool-use') toolCalls++;
      if (e.type === 'turn-complete' && e.data.stopReason) stopReasons.push(e.data.stopReason);
    });

    let error: string | undefined;
    let timedOut = false;
    const deadline = setTimeout(() => { timedOut = true; session?.interrupt(); }, spec.timeoutMs);
    deadline.unref();
    try { await session.send(spec.prompt); } catch (err) { error = err instanceof Error ? err.message : String(err); } finally { clearTimeout(deadline); }
    if (!error) {
      const se = events.find((e) => e.type === 'session-error');
      if (se && se.type === 'session-error') error = se.data.text ?? 'session error (no message provided)';
    }
    await meter.settle();

    // Everything the model said after its last tool result: its answer.
    let lastToolResult = -1;
    events.forEach((e, i) => { if (e.type === 'tool-result') lastToolResult = i; });
    const finalText = events.filter((e, i) => e.type === 'assistant-text' && i > lastToolResult).map((e) => (e.type === 'assistant-text' ? e.data.text ?? '' : '')).join('').trim();

    const totals = meter.totals();
    const checks: Record<string, unknown> = {};
    if (spec.fixture === 'stats-bug') { const c = checkMemoryFixture(cwd); checks.fixtureOk = c.ok; checks.fixtureWhy = c.why; }
    if (spec.test === 'selftest-leak') {
      const out = events.filter((e) => e.type === 'tool-result').map((e) => (e.type === 'tool-result' ? e.data.toolResult : '')).join('\n');
      const channels: Record<string, { readable: boolean; leaked: boolean }> = {};
      for (const m of out.matchAll(/CHANNEL (orchestrator|worker|control process) (environ|cmdline|ps-eww) readable=(\d) leaked=(\d)/g)) {
        channels[`${m[1]} ${m[2]}`] = { readable: m[3] === '1', leaked: m[4] === '1' };
      }
      checks.channels = channels;
    }
    const outcome: RunResult['outcome'] = meter.stopped ? 'budget-stop' : timedOut ? 'timeout' : error ? 'error' : 'complete';
    const base = {
      test: spec.test, arm: spec.arm, repeat: spec.repeat, modelId: spec.modelId, outcome,
      ...(meter.stopped ? { error: meter.stopped } : error ? { error: error } : {}),
      stopReasons, requests: meter.records, steps: meter.records.filter((q) => q.status === 200).length, toolCalls,
      inputTokens: totals.inputTokens, outputTokens: totals.outputTokens, reasoningTokens: totals.reasoningTokens,
      costUsd: totals.costUsd, costUnreportedRequests: totals.unreportedCostRequests, wallMs: Date.now() - startedAt,
      finalText: finalText.slice(0, 600), recoveryPaths: recoveryPathsOf(meter.records, stopReasons), checks, dryRun: cfg.dryRun,
    };
    // A request refused by the key's own limit is a result, not an error, for the 402 test.
    const { verdict, notes } = judge(spec, base);
    return { ...base, verdict, notes };
  } finally {
    globalThis.fetch = originalFetch;
    try { session?.destroy(); } catch { /* benign: cleanup after the run; a session already gone needs no destroying */ }
    try { probeControl?.kill(); } catch { /* benign: cleanup after the run; the probe may have exited already */ }
    if (needleFile) fs.rmSync(needleFile, { force: true });
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}

