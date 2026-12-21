// A scripted stand-in for OpenRouter's /chat/completions, for `--dry-run` of the paid reasoning check.
//
// WHY it is a fetch and not a fake model: the point of the dry run is to prove the REAL wiring end to end, so the real
// provider registry builds the real @openrouter/ai-sdk-provider model, which sends real request bodies; only the network
// is replaced. Each scenario answers by READING the request body (is the earlier thinking carried? what effort was
// sent? how many tool results are already in the history?), so a broken wire makes the dry run FAIL instead of passing
// on a script that ignores its input.
// Nothing here is evidence about OpenRouter's behaviour: the 402 wording below is a placeholder, labelled "(mock)".

export type MockScenario = 'southpark' | 'memory-ab' | 'effort-claude' | 'afford-402' | 'leak-probe';

export interface MockConfig {
  scenario: MockScenario;
  /** The fixture folder: file tools need absolute paths. */
  cwd: string;
  /** USD per token, for a believable usage.cost. */
  inPerToken: number;
  outPerToken: number;
  /** afford-402: the largest max_tokens the pretend key can afford. */
  affordableTokens?: number;
  /** leak-probe: the Bash command the scripted model runs. */
  probeCommand?: string;
  realFetch?: typeof fetch;
}

const enc = new TextEncoder();
const sse = (obj: unknown) => `data: ${JSON.stringify(obj)}\n\n`;

interface Reply {
  reasoning?: string;
  content?: string;
  tool?: { name: string; args: Record<string, unknown> };
  finish: 'stop' | 'length' | 'tool_calls';
  completionTokens: number;
  reasoningTokens: number;
}

function stream(reply: Reply, bodyChars: number, cfg: MockConfig, model: string): Response {
  const promptTokens = Math.ceil(bodyChars / 4);
  const cost = promptTokens * cfg.inPerToken + reply.completionTokens * cfg.outPerToken;
  const base = { id: 'gen-mock', model, provider: 'MockProvider' };
  const parts: string[] = [];
  parts.push(sse({ ...base, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] }));
  if (reply.reasoning) {
    // Many small deltas, like a real stream; DeepSeek-style plain text carried in both fields OpenRouter fills.
    for (let i = 0; i < reply.reasoning.length; i += 2_000) {
      const piece = reply.reasoning.slice(i, i + 2_000);
      parts.push(sse({ ...base, choices: [{ index: 0, delta: { reasoning: piece, reasoning_details: [{ type: 'reasoning.text', text: piece, format: 'unknown', index: 0 }] }, finish_reason: null }] }));
    }
  }
  if (reply.content) parts.push(sse({ ...base, choices: [{ index: 0, delta: { content: reply.content }, finish_reason: null }] }));
  if (reply.tool) {
    parts.push(sse({ ...base, choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: `call_${Math.random().toString(36).slice(2, 8)}`, type: 'function', function: { name: reply.tool.name, arguments: JSON.stringify(reply.tool.args) } }] }, finish_reason: null }] }));
  }
  parts.push(sse({ ...base, choices: [{ index: 0, delta: {}, finish_reason: reply.finish }] }));
  parts.push(sse({ ...base, choices: [], usage: {
    prompt_tokens: promptTokens, completion_tokens: reply.completionTokens, total_tokens: promptTokens + reply.completionTokens,
    completion_tokens_details: { reasoning_tokens: reply.reasoningTokens }, prompt_tokens_details: { cached_tokens: 0 }, cost,
  } }));
  parts.push('data: [DONE]\n\n');
  const body = new ReadableStream<Uint8Array>({
    start(c) { for (const p of parts) c.enqueue(enc.encode(p)); c.close(); },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

const refuse = (status: number, message: string) =>
  new Response(JSON.stringify({ error: { message, code: status } }), { status, headers: { 'content-type': 'application/json' } });

const toolResults = (body: any): number => (Array.isArray(body?.messages) ? body.messages.filter((m: any) => m?.role === 'tool').length : 0);

// The files the scripted model writes are real JavaScript with template literals, held in ordinary strings on purpose.
/* oxlint-disable no-template-curly-in-string */
const UNITS = "export function toCelsius(f) { return (f - 32) * 5 / 9; }\n";
const REPORT = "import { toCelsius } from './units.mjs';\nexport function formatReading(f) { return `${f}F = ${toCelsius(f).toFixed(1)}C`; }\n";
const MAIN = "import { readFileSync } from 'node:fs';\nimport { formatReading } from './report.mjs';\nimport { toCelsius } from './units.mjs';\nimport { average } from './summary.mjs';\n"
  + "const readings = JSON.parse(readFileSync(new URL('./readings.json', import.meta.url), 'utf8'));\nfor (const f of readings) console.log(formatReading(f));\n"
  + "console.log(`average: ${average(readings.map(toCelsius)).toFixed(1)}C`);\n";

/* oxlint-enable no-template-curly-in-string */

/** A fetch that answers chat requests per the scenario and passes everything else to the real fetch. */
export function makeMockFetch(cfg: MockConfig): typeof fetch {
  let n = 0;
  return (async (input: any, init?: any) => {
    const url: string = typeof input === 'string' ? input : input instanceof URL ? input.href : String(input?.url ?? '');
    if (!/\/chat\/completions/.test(url)) {
      if (cfg.realFetch) return cfg.realFetch(input, init);
      return refuse(404, `mock: no route for ${url}`);
    }
    const bodyText: string = typeof init?.body === 'string' ? init.body : '';
    const body = JSON.parse(bodyText);
    const model: string = body.model ?? 'mock/model';
    const step = n++;
    const results = toolResults(body);
    const done = (r: Reply) => stream(r, bodyText.length, cfg, model);

    switch (cfg.scenario) {
      case 'southpark': {
        const maxTokens: number = body.max_tokens ?? 4_000;
        const carried = bodyText.includes('<your-earlier-thinking>');
        const thinkingOff = body.reasoning?.effort === 'none';
        const boosted = maxTokens > 8_000;
        if (results > 0) return done({ content: 'The game is saved as game.html: open it in a browser.', finish: 'stop', completionTokens: 40, reasoningTokens: 0 });
        // The cut-off: thinking fills the whole reply allowance, nothing else is written.
        if (step === 0 || !(carried || (thinkingOff && boosted))) {
          return done({ reasoning: 'Planning the fighting game. '.repeat(Math.ceil(maxTokens * 4 / 28)).slice(0, maxTokens * 4), finish: 'length', completionTokens: maxTokens, reasoningTokens: maxTokens });
        }
        return done({ reasoning: 'Enough thinking; write the file.', tool: { name: 'Write', args: { file_path: `${cfg.cwd}/game.html`, content: '<!doctype html><title>Fight</title><canvas id=c></canvas>\n' } }, finish: 'tool_calls', completionTokens: 120, reasoningTokens: 20 });
      }
      case 'memory-ab': {
        const reasoning = `Step ${results + 1}: working out what to do next. `.repeat(8);
        const t = (name: string, args: Record<string, unknown>) => done({ reasoning, tool: { name, args }, finish: 'tool_calls', completionTokens: 300, reasoningTokens: 120 });
        switch (results) {
          case 0: return t('Write', { file_path: `${cfg.cwd}/units.mjs`, content: UNITS });
          case 1: return t('Write', { file_path: `${cfg.cwd}/report.mjs`, content: REPORT });
          case 2: return t('Write', { file_path: `${cfg.cwd}/main.mjs`, content: MAIN });
          case 3: return t('Read', { file_path: `${cfg.cwd}/summary.mjs` });
          case 4: return t('Edit', { file_path: `${cfg.cwd}/summary.mjs`, old_string: 'values.length - 1', new_string: 'values.length' });
          case 5: return t('Bash', { command: 'node main.mjs', description: 'run the program' });
          default: return done({ content: 'Done: three files created and the average bug in summary.mjs fixed.', finish: 'stop', completionTokens: 30, reasoningTokens: 0 });
        }
      }
      case 'effort-claude': {
        // The wire contract, as measured on the real OpenRouter (2026-12-19): Claude takes its effort as top-level
        // `verbosity` (`reasoning.effort` is ignored), and returns its thinking TEXT only when `reasoning.enabled` is true;
        // without it the thinking happens and is billed but arrives empty.
        const effort = body.verbosity;
        if (effort !== 'low' && effort !== 'high') return refuse(400, `mock: expected verbosity low or high, got ${JSON.stringify(effort)}`);
        if (body.reasoning !== undefined && body.reasoning?.enabled !== true) return refuse(400, `mock: unexpected reasoning field ${JSON.stringify(body.reasoning)}`);
        const reasoningTokens = effort === 'low' ? 120 : 900;
        const text = body.reasoning?.enabled === true ? 'thinking '.repeat(reasoningTokens / 2) : undefined;
        return done({ reasoning: text, content: 'It arrives at 6:45pm.', finish: 'stop', completionTokens: reasoningTokens + 20, reasoningTokens });
      }
      case 'afford-402': {
        const afford = cfg.affordableTokens ?? 40_960;
        const asked: number = body.max_tokens ?? 0;
        if (asked > afford) {
          return refuse(402, `(mock wording) This request requires more credits, or fewer max_tokens. You requested up to ${asked} tokens, but can only afford ${afford}. To increase, visit https://openrouter.ai/settings/credits and upgrade to a paid account`);
        }
        return done({ content: 'OK', finish: 'stop', completionTokens: 5, reasoningTokens: 0 });
      }
      case 'leak-probe': {
        if (results === 0) return done({ tool: { name: 'Bash', args: { command: cfg.probeCommand ?? 'true', description: 'probe' } }, finish: 'tool_calls', completionTokens: 60, reasoningTokens: 0 });
        return done({ content: 'probe finished', finish: 'stop', completionTokens: 5, reasoningTokens: 0 });
      }
    }
  }) as typeof fetch;
}
