// Reading a Claude Code workflow script into steps and helpers, and laying live progress over it (shared/workflow-plan.ts).
import { describe, it, expect } from 'vitest';
import { parseWorkflowScript, workflowSteps, currentStepNumber, type WorkflowProgress } from '../src/shared/workflow-plan';

const SIMPLE = `export const meta = { name: 'release-checks', description: 'Release checks', phases: [{ title: 'Check' }, { title: 'Review' }] }
const [b, t] = await parallel([
  () => agent('Build the installer', { label: 'build', phase: 'Check' }),
  () => agent("Run the full test suite", { label: 'tests', phase: 'Check' }),
])
// agent('commented out', { label: 'ghost' })
const r = await agent(\`Review the notes\`, { label: 'review', phase: 'Review' })`;

describe('parseWorkflowScript', () => {
  it('reads the name, description, steps and each helper with its task', () => {
    expect(parseWorkflowScript(SIMPLE)).toEqual({
      name: 'release-checks', description: 'Release checks',
      steps: [
        { title: 'Check', helpers: [{ label: 'build', task: 'Build the installer' }, { label: 'tests', task: 'Run the full test suite' }] },
        { title: 'Review', helpers: [{ label: 'review', task: 'Review the notes' }] },
      ],
    });
  });

  it('reads a label built in code as its fixed start plus "…", and a step set by a phase() line', () => {
    const plan = parseWorkflowScript(`export const meta = { name: 'x', phases: [{ title: 'Scope' }] }
phase('Search')
for (const a of angles) await agent(prompt(a), { label: "search:" + a.label })
await agent('Check', { label: \`audit #\${id}\` })`);
    expect(plan.steps.map((s) => [s.title, s.helpers.map((h) => [h.label, !!h.templated])])).toEqual([
      ['Scope', []],
      ['Search', [['search:…', true], ['audit #…', true]]],
    ]);
  });

  it('reads \\n in a task as a break (shown as a space), not the letter n', () => {
    const plan = parseWorkflowScript(String.raw`await agent('echo ok\nAfter it finishes, reply', { label: 'a' })`);
    expect(plan.steps[0].helpers[0].task).toBe('echo ok After it finishes, reply');
  });

  it('tolerates nothing to read', () => {
    expect(parseWorkflowScript(undefined).steps).toEqual([]);
    expect(parseWorkflowScript('not a script').steps).toEqual([]);
  });
});

describe('workflowSteps', () => {
  const plan = parseWorkflowScript(SIMPLE);
  const progress = (helpers: WorkflowProgress['helpers'], over?: boolean): WorkflowProgress => ({ runId: 'wf_1', helpers, ...(over ? { over } : {}) });

  it('lays started helpers over the plan and works out each step', () => {
    const steps = workflowSteps(plan, progress([
      { agentId: 'a', label: 'build', phase: 'Check', state: 'done' },
      { agentId: 'b', label: 'tests', phase: 'Check', state: 'working' },
    ]));
    expect(steps.map((s) => [s.title, s.state, s.helpers.map((h) => `${h.label}:${h.state}`)])).toEqual([
      ['Check', 'working', ['build:done', 'tests:working']],
      ['Review', 'waiting', ['review:waiting']],
    ]);
    expect(currentStepNumber(steps)).toBe(1);
  });

  it('replaces a "…" placeholder with the helpers that started under it', () => {
    const p = parseWorkflowScript(`phase('Search')\nawait agent('x', { label: 'search:' + q })`);
    const steps = workflowSteps(p, progress([
      { agentId: 'a', label: 'search:cats', phase: 'Search', state: 'working' },
      { agentId: 'b', label: 'search:dogs', phase: 'Search', state: 'working' },
    ]));
    expect(steps[0].helpers.map((h) => h.label)).toEqual(['search:cats', 'search:dogs']);
  });

  it('reads a stopped run as stopped, never as still working', () => {
    const steps = workflowSteps(plan, progress([
      { agentId: 'a', label: 'build', phase: 'Check', state: 'done' },
      { agentId: 'b', label: 'tests', phase: 'Check', state: 'stopped' },
    ], true));
    expect(steps[0].state).toBe('stopped');
  });
});
