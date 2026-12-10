// workflow-plan.ts — a Claude Code workflow's steps and helpers, before and while it runs.
//
// WHY (Destin, 2026-12-08, deck cc-workflows-messaging A-4 "Steps list", A-6 "Full list"): a workflow is a script that
// starts helpers in named steps ("phases"). Before it runs, the approval card lists every step and helper; while it runs,
// the card and the Workflow chip show each step as Working / Done / Waiting with each helper's latest action. Helpers of a
// later step only appear in Claude Code's record once they start, so the up-front list is read from the script itself —
// the same way Claude Code's own "Run a dynamic workflow?" dialog lists them. The script is NEVER run here: its
// `meta` literal and its `agent(…, { label, phase })` calls are read as text. A label built at run time (`review:${f}`,
// a helper per file) cannot be known ahead, so it shows as its fixed part with "…" until the real helpers start.
// Shapes measured on Claude Code 2.1.339 (docs/cc-dependencies.md).

/** One helper the script names. `task` is its instruction when the script gives it as plain text. */
interface PlannedHelper { label: string; task?: string; /** The label is built at run time: one or more helpers. */ templated?: boolean }
interface PlannedStep { title: string; helpers: PlannedHelper[] }
export interface WorkflowPlan { name?: string; description?: string; steps: PlannedStep[] }

/** What the computer has read of a running workflow (main/workflow-watcher.ts), published as a live fact. */
export interface WorkflowHelperProgress {
  agentId: string;
  label: string;
  phase?: string;
  /** 'stopped' = still working when the run was stopped (Claude Code writes no journal line for it; measured 2.1.340). */
  state: 'working' | 'done' | 'failed' | 'stopped';
  /** When it started and (once over) ended, epoch ms. */
  startedAt?: number;
  endedAt?: number;
  /** Its latest action: a tool call (name + a few plain fields), or a line of what it said. */
  lastAction?: { toolName: string; input: Record<string, string> } | { text: string };
}
export interface WorkflowProgress {
  runId: string;
  helpers: WorkflowHelperProgress[];
  /** Claude Code's record says the run is over (its summary file was written). */
  over?: boolean;
  /** How the run ended, from Claude Code's summary (`completed`, `failed`, `killed` = stopped); absent while running. */
  status?: string;
}

/** Most characters of a script read: a real one is a few KB; a runaway must not cost the page. */
const MAX_SCRIPT = 200_000;

function stringLiteralAt(src: string, i: number): { value: string; templated: boolean; end: number } | null {
  const q = src[i];
  if (q !== "'" && q !== '"' && q !== '`') return null;
  let out = '';
  let templated = false;
  for (let j = i + 1; j < src.length; j++) {
    const c = src[j];
    // WHY: \n and \t are a line break and a tab, not the letters n and t (a real run's task read "echo oknAfter").
    if (c === '\\') { const e = src[j + 1] ?? ''; out += e === 'n' ? '\n' : e === 't' ? '\t' : e; j++; continue; }
    if (c === q) return { value: out, templated, end: j };
    if (q === '`' && c === '$' && src[j + 1] === '{') {
      // Skip the ${…} expression (nesting counted); it is unknowable before the run.
      let depth = 0;
      for (j += 1; j < src.length; j++) {
        if (src[j] === '{') depth++;
        else if (src[j] === '}' && --depth === 0) break;
      }
      out += '…';
      templated = true;
      continue;
    }
    out += c;
  }
  return null;
}

/** `key: '<literal>'` inside `obj`, the first one found. */
function fieldLiteral(obj: string, key: string): { value: string; templated: boolean; end: number } | null {
  const m = new RegExp(`(?:^|[\\s,{])${key}\\s*:\\s*`).exec(obj);
  return m ? stringLiteralAt(obj, m.index + m[0].length) : null;
}

/** The arguments of a call `( … )` split at its top-level commas, each trimmed. */
function topLevelArgs(call: string): string[] {
  const inner = call.slice(1, call.endsWith(')') ? -1 : undefined);
  const out: string[] = [];
  let depth = 0;
  let start = 0;
  for (let j = 0; j < inner.length; j++) {
    const c = inner[j];
    if (c === "'" || c === '"' || c === '`') { const lit = stringLiteralAt(inner, j); if (!lit) break; j = lit.end; continue; }
    if (c === '(' || c === '{' || c === '[') depth++;
    else if (c === ')' || c === '}' || c === ']') depth--;
    else if (c === ',' && depth === 0) { out.push(inner.slice(start, j).trim()); start = j + 1; }
  }
  const last = inner.slice(start).trim();
  if (last) out.push(last);
  return out;
}

/** An expression that is ONE string, or a string joined with more (`"search:" + x`), read as its fixed text (+ "…"). */
function wholeLiteral(expr: string): { value: string; templated: boolean } | null {
  const lit = stringLiteralAt(expr, 0);
  if (!lit) return null;
  const rest = expr.slice(lit.end + 1).trim();
  if (!rest) return lit;
  return rest.startsWith('+') ? { value: lit.value + '…', templated: true } : null;
}

/** `key: <value>` in an options object, read with wholeLiteral (null when not text). */
function fieldValue(obj: string, key: string): { value: string; templated: boolean } | null {
  if (!obj) return null;
  for (const part of topLevelArgs('(' + obj.slice(1, obj.endsWith('}') ? -1 : undefined) + ')')) {
    const m = new RegExp(`^["']?${key}["']?\\s*:\\s*`).exec(part);
    if (m) return wholeLiteral(part.slice(m[0].length));
  }
  return null;
}

/** The text from `open` to its matching close bracket (strings skipped), or the rest of the source. */
function balanced(src: string, open: number): string {
  const pairs: Record<string, string> = { '(': ')', '{': '}', '[': ']' };
  const stack: string[] = [];
  for (let j = open; j < src.length; j++) {
    const c = src[j];
    if (c === "'" || c === '"' || c === '`') {
      const lit = stringLiteralAt(src, j);
      if (!lit) return src.slice(open);
      j = lit.end;
      continue;
    }
    if (pairs[c]) stack.push(pairs[c]);
    else if (c === stack[stack.length - 1]) { stack.pop(); if (stack.length === 0) return src.slice(open, j + 1); }
  }
  return src.slice(open);
}

/** The script with its line and block comments blanked out (strings kept whole), so an apostrophe in a comment cannot open a string. */
function stripComments(src: string): string {
  let out = '';
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === "'" || c === '"' || c === '`') {
      const lit = stringLiteralAt(src, i);
      const end = lit ? lit.end : src.length - 1;
      out += src.slice(i, end + 1);
      i = end;
      continue;
    }
    if (c === '/' && src[i + 1] === '/') { const nl = src.indexOf('\n', i); i = nl === -1 ? src.length : nl - 1; continue; }
    if (c === '/' && src[i + 1] === '*') { const close = src.indexOf('*/', i + 2); i = close === -1 ? src.length : close + 1; out += ' '; continue; }
    out += c;
  }
  return out;
}

/** Reads a workflow script's name, description, steps and helpers. Never throws; an unreadable script gives no steps. */
// One parse per script, kept for the few scripts a session runs (a parse reads the whole script; the card, the chip and the
// card's one-line label all ask for it).
const planCache = new Map<string, WorkflowPlan>();
export function workflowPlanOf(script: string): WorkflowPlan {
  let plan = planCache.get(script);
  if (!plan) {
    plan = parseWorkflowScript(script);
    if (planCache.size >= 32) planCache.delete(planCache.keys().next().value as string);
    planCache.set(script, plan);
  }
  return plan;
}

export function parseWorkflowScript(script: string | undefined): WorkflowPlan {
  const src = stripComments((script ?? '').slice(0, MAX_SCRIPT));
  const plan: WorkflowPlan = { steps: [] };
  const metaAt = /export\s+const\s+meta\s*=\s*\{/.exec(src);
  if (metaAt) {
    const meta = balanced(src, metaAt.index + metaAt[0].length - 1);
    const name = fieldLiteral(meta, 'name');
    const description = fieldLiteral(meta, 'description');
    if (name) plan.name = name.value;
    if (description) plan.description = description.value;
    const phasesAt = /phases\s*:\s*\[/.exec(meta);
    if (phasesAt) {
      const phases = balanced(meta, phasesAt.index + phasesAt[0].length - 1);
      for (const m of phases.matchAll(/title\s*:\s*/g)) {
        const t = stringLiteralAt(phases, (m.index ?? 0) + m[0].length);
        if (t && !plan.steps.some((s) => s.title === t.value)) plan.steps.push({ title: t.value, helpers: [] });
      }
    }
  }
  // Every agent( … ) call outside the meta block, in the order written. A `phase('X')` line sets the step for the calls
  // after it that name none (Claude Code's own rule, seen in real scripts).
  const body = metaAt ? src.slice(0, metaAt.index) + src.slice(metaAt.index + balanced(src, metaAt.index + metaAt[0].length - 1).length) : src;
  let currentPhase: string | undefined;
  for (const m of body.matchAll(/\b(agent|phase)\s*\(/g)) {
    const call = balanced(body, (m.index ?? 0) + m[0].length - 1);
    const args = topLevelArgs(call);
    if (m[1] === 'phase') {
      const t = args[0] ? stringLiteralAt(args[0], 0) : null;
      if (t && !t.templated) {
        currentPhase = t.value;
        if (!plan.steps.some((s) => s.title === t.value)) plan.steps.push({ title: t.value, helpers: [] });
      }
      continue;
    }
    const task = args[0] ? wholeLiteral(args[0]) : null;
    const opts = args.length > 1 && args[args.length - 1].startsWith('{') ? args[args.length - 1] : '';
    const label = fieldValue(opts, 'label');
    const phase = fieldValue(opts, 'phase');
    const helper: PlannedHelper = {
      label: label?.value || (task && !task.templated ? task.value.replace(/\s+/g, ' ').trim().slice(0, 40) : 'helper'),
      ...(task && !task.templated ? { task: task.value.replace(/\s+/g, ' ').trim().slice(0, 160) } : {}),
      ...(label?.templated ? { templated: true } : {}),
    };
    const title = (phase && !phase.templated ? phase.value : undefined) ?? currentPhase ?? (plan.steps.length === 1 ? plan.steps[0].title : '');
    let step = plan.steps.find((s) => s.title === title);
    if (!step) { step = { title, helpers: [] }; plan.steps.push(step); }
    if (!step.helpers.some((h) => h.label === helper.label)) step.helpers.push(helper);
  }
  // A step the script names but no helper of which could be read stays: its helpers appear when they start.
  return plan;
}

export type StepState = 'waiting' | 'working' | 'done' | 'failed' | 'stopped';
export interface ShownHelper {
  label: string;
  task?: string;
  state: StepState;
  startedAt?: number;
  endedAt?: number;
  lastAction?: WorkflowHelperProgress['lastAction'];
}
export interface ShownStep { title: string; state: StepState; helpers: ShownHelper[] }

/**
 * The steps as the card draws them: the script's plan, with each helper that has started put in its step (a helper the
 * plan did not name — a run-time label — joins its step; a "…" placeholder goes once a helper of that pattern starts).
 */
export function workflowSteps(plan: WorkflowPlan, progress?: WorkflowProgress): ShownStep[] {
  const steps: ShownStep[] = plan.steps.map((s) => ({
    title: s.title,
    state: 'waiting',
    helpers: s.helpers.map((h) => ({ label: h.label, ...(h.task ? { task: h.task } : {}), state: 'waiting' as const })),
  }));
  for (const h of progress?.helpers ?? []) {
    let step = steps.find((s) => s.title === (h.phase ?? '')) ?? (h.phase ? undefined : steps[0]);
    if (!step) { step = { title: h.phase ?? '', state: 'waiting', helpers: [] }; steps.push(step); }
    const shown: ShownHelper = {
      label: h.label, state: h.state,
      ...(h.startedAt ? { startedAt: h.startedAt } : {}), ...(h.endedAt ? { endedAt: h.endedAt } : {}),
      ...(h.lastAction ? { lastAction: h.lastAction } : {}),
    };
    const exact = step.helpers.findIndex((x) => x.label === h.label && x.state === 'waiting');
    if (exact !== -1) { step.helpers[exact] = { ...step.helpers[exact], ...shown }; continue; }
    // A run-time label: its "…" placeholder goes the first time a helper of that pattern starts (looked for in every step:
    // a script that sets its step in code leaves the placeholder under the step before), and the helper sits in ITS step.
    const matches = (x: ShownHelper) => x.label.includes('…') && x.state === 'waiting' && h.label.startsWith(x.label.split('…')[0]);
    for (const other of steps) {
      const i = other.helpers.findIndex(matches);
      if (i !== -1) { other.helpers.splice(i, 1); break; }
    }
    step.helpers.push(shown);
  }
  for (const s of steps) {
    const st = s.helpers.map((h) => h.state);
    s.state = st.length > 0 && st.every((x) => x === 'done') ? 'done'
      : st.some((x) => x === 'working') ? 'working'
      : st.some((x) => x === 'failed') ? 'failed'
      : st.some((x) => x === 'stopped') ? 'stopped'
      : st.some((x) => x === 'done') ? (progress?.over ? 'stopped' : 'working')
      : 'waiting';
  }
  return steps;
}

/** "step 1 of 2": the first step not yet done (the last once all are), counted from 1. */
export function currentStepNumber(steps: ShownStep[]): number {
  const i = steps.findIndex((s) => s.state !== 'done');
  return i === -1 ? steps.length : i + 1;
}
