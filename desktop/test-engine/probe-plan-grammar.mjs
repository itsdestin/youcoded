// Can a local model emit a valid plan through the --jinja tool grammar, with a deeply nested schema
// (a draft as strict as the real one)? Scores: called the tool, JSON parses, validates, makes sense.
// Launch llama-server first (engine-supervisor.ts's shape, -c 16384).
//   node test-engine/probe-plan-grammar.mjs <baseURL> <modelId> [trials=3]
import Ajv from 'ajv';

const [base, model, trialsArg] = process.argv.slice(2);
if (!base || !model) { console.error('usage: probe-plan-grammar.mjs <baseURL> <modelId> [trials]'); process.exit(2); }
const TRIALS = Number(trialsArg ?? 3);
if (!Number.isInteger(TRIALS) || TRIALS < 1) { console.error(`usage: trials must be a positive integer, got "${trialsArg}"`); process.exit(2); }

const STEP_SCHEMA = {
  $defs: {
    step: {
      type: 'object',
      additionalProperties: false,
      required: ['id', 'kind', 'specialist', 'task', 'budget_tokens'],
      properties: {
        id: { type: 'string', description: 'Short unique step id, e.g. "s1".' },
        kind: { type: 'string', enum: ['map', 'verify', 'combine', 'repeat'] },
        specialist: { type: 'string', enum: ['explorer', 'researcher', 'reviewer', 'worker'] },
        task: { type: 'string', description: 'What each child does. For map, may reference {item}.' },
        budget_tokens: { type: 'integer', minimum: 500, maximum: 20000 },
        items: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 8, description: 'map only: one child per item.' },
        of: { type: 'string', description: 'verify/combine: the id of the step whose results this consumes.' },
        max_iterations: { type: 'integer', minimum: 1, maximum: 5, description: 'repeat only: hard cap.' },
        until: { type: 'string', description: 'repeat only: plain-words stop condition.' },
        steps: { type: 'array', items: { $ref: '#/$defs/step' }, minItems: 1, maxItems: 4, description: 'repeat only: the steps to repeat.' },
      },
    },
  },
  type: 'object',
  additionalProperties: false,
  required: ['goal', 'steps'],
  properties: {
    goal: { type: 'string', description: 'One sentence: what the whole plan achieves.' },
    steps: { type: 'array', items: { $ref: '#/$defs/step' }, minItems: 1, maxItems: 6 },
  },
};

const PROPOSE_PLAN = {
  type: 'function',
  function: {
    name: 'propose_plan',
    description: 'Propose a multi-step plan that fans work out to specialist helpers. Use map to run one helper per item, verify to check each result, combine to merge results, repeat to loop a bounded number of times.',
    parameters: STEP_SCHEMA,
  },
};

const PROMPT = `I have three source files: auth.ts, billing.ts and sync.ts. Use propose_plan to plan this: have a reviewer look at each file for bugs (one helper per file), then have a researcher verify each review against the docs, then combine everything into one report. Keep budgets modest.`;

const ajv = new Ajv({ strict: true, allErrors: true });
const validate = ajv.compile(STEP_SCHEMA);

async function trial(i) {
  const start = performance.now();
  const res = await fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content: PROMPT }],
      tools: [PROPOSE_PLAN],
      tool_choice: 'auto',
      parallel_tool_calls: false,
      temperature: 0.2,
      max_tokens: 2048,
    }),
  });
  const wall = performance.now() - start;
  if (!res.ok) return { i, wall, outcome: `HTTP ${res.status}: ${(await res.text()).slice(0, 300)}` };
  const json = await res.json();
  // Review F8: a 200 with no choices (an {error} body, a proxy hiccup) is its own outcome,
  // not "the model answered in prose" — that label is read as a model failure in the doc.
  const choice = json.choices?.[0];
  if (!choice) return { i, wall, outcome: 'NO CHOICES IN RESPONSE', raw: JSON.stringify(json).slice(0, 300) };
  const msg = choice.message ?? {};
  const call = msg.tool_calls?.[0];
  const finish = choice.finish_reason ?? '?';
  if (!call) return { i, wall, outcome: `NO TOOL CALL (finish_reason=${finish})`, text: String(msg.content ?? '').slice(0, 200) };
  const rawArgs = String(call.function?.arguments ?? '');
  let args;
  // Review F9: a call cut off by max_tokens is a budget failure, not garbage — say which.
  try { args = JSON.parse(rawArgs); } catch { return { i, wall, outcome: finish === 'length' ? 'ARGS TRUNCATED (finish_reason=length — raise max_tokens)' : `ARGS NOT JSON (finish_reason=${finish})`, raw: rawArgs.slice(0, 300) }; }
  const ok = validate(args);
  if (!ok) return { i, wall, outcome: 'SCHEMA INVALID', errors: ajv.errorsText(validate.errors).slice(0, 400), args };
  // Sense check: did it map over the three files and end in a combine?
  const kinds = args.steps.map((s) => s.kind);
  const mapSteps = args.steps.filter((s) => s.kind === 'map');
  // Review F11: three map steps of one item each is a fair reading of "one helper per file" —
  // count items across every map step, not only the first.
  const mapped = mapSteps.reduce((n, s) => n + (s.items ?? []).length, 0);
  const sense = [];
  if (!mapSteps.length) sense.push('no map step');
  else if (mapped !== 3) sense.push(`map steps cover ${mapped} items, expected 3`);
  if (!kinds.includes('combine')) sense.push('no combine step');
  if (kinds.includes('repeat')) sense.push('used repeat when nothing looped');
  return { i, wall, outcome: sense.length ? `VALID BUT ODD (${sense.join('; ')})` : 'VALID + SENSIBLE', kinds, args };
}

(async () => {
  console.log(`probe-plan-grammar: ${model} @ ${base}, ${TRIALS} trials`);
  const results = [];
  for (let i = 1; i <= TRIALS; i++) {
    const r = await trial(i);
    results.push(r);
    console.log(`\n trial ${i}: ${r.outcome}  (${(r.wall / 1000).toFixed(1)}s)`);
    if (r.kinds) console.log('   steps:', r.kinds.join(' → '));
    if (r.errors) console.log('   errors:', r.errors);
    if (r.raw) console.log('   raw:', r.raw);
    if (r.text) console.log('   text:', r.text);
    if (r.args && i === 1) console.log('   first plan:', JSON.stringify(r.args).slice(0, 600));
  }
  const valid = results.filter((r) => r.outcome.startsWith('VALID')).length;
  // Review F9: the summary names truncation separately so a small max_tokens is not read as a model failure.
  const truncated = results.filter((r) => r.outcome.startsWith('ARGS TRUNCATED')).length;
  if (truncated) console.log(`\n${truncated}/${TRIALS} trials were cut off by max_tokens — a budget failure, not a grammar failure.`);
  const sensible = results.filter((r) => r.outcome === 'VALID + SENSIBLE').length;
  console.log(`\nSUMMARY ${model}: ${valid}/${TRIALS} schema-valid, ${sensible}/${TRIALS} valid and sensible`);
})().catch((e) => { console.error(String(e.message || e)); process.exit(1); });
