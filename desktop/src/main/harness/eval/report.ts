// Renders the one page a non-developer reads to decide whether a block of guidance
// changed how models write. PURE (no filesystem, clock or network) so the same run
// always renders the same page; test-engine/harness-eval.mjs writes it.
//
// A grid of tasks x arms x models, then every answer verbatim, with each grade's
// quote findable by Ctrl-F. The page must never hide:
//   1. a check that never ran (its own state, neither pass nor fail);
//   2. a run whose grades were all discarded (ungraded, not "no issues");
//   3. judge warnings (above the grades, never averaged in);
//   4. self-grading;
//   5. each grade's verbatim quote;
//   6. a combination that never ran (named);
//   7. its limits: one run per combination is noise, and there is no resume.
import type { Cell, EvalPlan } from './matrix';
import { cellFilename } from './matrix';
import type { CaseRun, CheckResult } from './case-types';
import type { JudgeResult } from './judge';
import { JUDGE_SCALE_MAX } from './judge';
import type { RunFacts } from './run-facts';
import { renderRunFacts } from './run-facts';

/**
 * Optional fields because a cell can fail at any point and each is a different
 * sentence in the report; one "no data" shape would render a 402 as green.
 */
export interface CellResult {
  cell: Cell;
  /** Null/absent when the cell produced none. */
  run?: CaseRun | null;
  /** The real failure text from the orchestrator. */
  error?: string;
  timedOut?: boolean;
  /** passed / failed / never-ran. */
  checks?: CheckResult[];
  /** Absent = grading was not attempted. */
  judge?: JudgeResult;
  /** What the transcript measurably shows. */
  facts?: RunFacts;
  /** Grading could not be carried out (unlike an unusable answer, `judge.unavailable`). */
  gradingError?: string;
}

export interface ReportMeta {
  /** Split as a string: parsing a Date would make output timezone-dependent. */
  startedISO: string;
  buildSha: string;
  /** Why the matrix stopped early. */
  stopReason?: string;
}

/** Grid error excerpt width; the detail block has the full text. */
const GRID_ERROR_CHARS = 60;

// --- small pure helpers ------------------------------------------------------

/** Plain string split; "UTC" only when the timestamp claims it. */
function stamp(iso: string): string {
  const [date, time = ''] = String(iso).split('T');
  const hhmm = time.slice(0, 5);
  if (!hhmm) return date;
  return /z$/i.test(time) ? `${date} ${hhmm} UTC` : `${date} ${hhmm}`;
}

/** A `|` would end the table cell. */
function cellText(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\|/g, '\\|');
}

/**
 * A fence longer than any backtick run inside, so an answer's own headings and
 * fences cannot take over the page.
 */
function fenceFor(text: string): string {
  let longest = 2;
  for (const run of text.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
  return '`'.repeat(longest + 1);
}

const CHECK_ICON: Record<CheckResult['state'], string> = {
  passed: '✅',
  failed: '❌',
  // `never-ran` is neither a pass nor a fail.
  'never-ran': '⚠️',
};

const CHECK_WORD: Record<CheckResult['state'], string> = {
  passed: 'PASSED',
  failed: 'FAILED',
  'never-ran': 'NEVER RAN',
};

/** Names every state present; `never ran` is never folded into passes. */
function checkTally(checks: CheckResult[] | undefined): string {
  // `undefined` (not recorded) is not `[]` (the case declares none).
  if (checks === undefined) return '⚠️ checks not recorded';
  if (!checks.length) return 'no checks';
  const count = (state: CheckResult['state']) => checks.filter((c) => c.state === state).length;
  const parts: string[] = [];
  if (count('passed')) parts.push(`✅ ${count('passed')} passed`);
  if (count('failed')) parts.push(`❌ ${count('failed')} failed`);
  if (count('never-ran')) parts.push(`⚠️ ${count('never-ran')} never ran`);
  return parts.join(', ');
}

/** Why a cell has no grades, most specific first; null when it has them. */
function ungradedReason(result: CellResult, judgeModelId: string | null | undefined): string | null {
  const judge = result.judge;
  // Kept grades outrank a gradingError (e.g. writing them failed after grading);
  // the error still prints above them.
  if (judge && judge.grades.length > 0) return null;
  if (result.gradingError) return `grading could not be carried out: ${result.gradingError}`;
  if (!judge) {
    // Nothing recorded grading: do not guess a cause.
    return judgeModelId
      ? 'no judge result was recorded for this cell, so nothing was graded'
      : 'no judge was configured for this plan, so nothing was graded';
  }
  // First: "no call was made" must never read as something a judge returned.
  if (judge.notAttempted) return judge.notAttempted;
  if (judge.unavailable) return judge.unavailable;
  if (judge.grades.length === 0 && judge.attempted > 0) {
    return `the judge returned ${judge.attempted} grade${judge.attempted === 1 ? '' : 's'} and ALL of them were `
      + 'discarded (0 kept) — see the warnings above. This is not "no issues found"; it is "nothing the judge said '
      + 'could be verified".';
  }
  // A call was made and returned an empty list.
  if (judge.grades.length === 0) return 'the judge returned no grades for this run';
  return null;
}

/** The denominator is `kept`: ungraded items would read as a low score. */
function gradeTotal(judge: JudgeResult, rubricSize: number): string {
  const sum = judge.grades.reduce((total, grade) => total + grade.score, 0);
  const max = judge.grades.length * JUDGE_SCALE_MAX;
  const coverage = rubricSize > 0
    ? ` (${judge.grades.length} of ${rubricSize} rubric item${rubricSize === 1 ? '' : 's'} kept)`
    : ` (${judge.grades.length} kept)`;
  return `${sum}/${max}${coverage}`;
}

/**
 * Computed here because judge.ts only warns when a call was made. Same base-model
 * fold as judge.ts.
 */
function isSelfGraded(judgeModelId: string | null | undefined, run: CaseRun | null | undefined): boolean {
  if (!judgeModelId || !run?.modelId) return false;
  const base = (id: string) => id.trim().toLowerCase().split(':')[0];
  return base(judgeModelId) === base(run.modelId);
}

/** Builds and repeats share a grid square, labelled inside it. */
function squareKey(caseId: string, instructionsId: string, model: string): string {
  return JSON.stringify([caseId, instructionsId, model]);
}

/** Label only when a square holds more than one run. */
function runLabel(cell: Cell): string {
  return `${cell.buildId}#${cell.repeat}`;
}

// --- the grid ----------------------------------------------------------------

/** The five-second answer: check states and grade total. */
function squareSummary(result: CellResult, rubricSize: number): string {
  if (!result.run) {
    // Truncated only here.
    const why = result.timedOut ? 'timed out' : 'failed to run';
    const detail = (result.error ?? '').replace(/\s+/g, ' ').trim();
    const excerpt = detail.length > GRID_ERROR_CHARS ? `${detail.slice(0, GRID_ERROR_CHARS)}…` : detail;
    return `❗ ${why}${excerpt ? ` — ${excerpt}` : ''}`;
  }
  // Passed through, not defaulted to []: see checkTally.
  const parts = [checkTally(result.checks)];
  const judge = result.judge;
  if (judge && judge.grades.length > 0) {
    parts.push(`grades ${gradeTotal(judge, rubricSize)}`);
  } else {
    // Never an empty grade column.
    parts.push('**not graded**');
  }
  if (judge?.warnings.length) parts.push(`⚠️ ${judge.warnings.length} judge warning${judge.warnings.length === 1 ? '' : 's'}`);
  return parts.join(' · ');
}

function renderGrid(
  plan: EvalPlan,
  bySquare: Map<string, CellResult[]>,
  rubricSizes: Map<string, number>,
  judgeModelId: string | null | undefined,
): string[] {
  const lines: string[] = ['## At a glance', ''];
  lines.push(
    'One block per model. Rows are tasks, columns are the instruction arms — so reading ACROSS a row is the '
    + 'comparison this run was paid for.',
    '',
    '`never ran` is a check whose precondition never happened. It is **not** a pass, and it is not a failure: '
    + 'nothing was measured. `not graded` means no grade survived verification — it is **not** "no issues found". '
    + 'A square that says `did not run` is a combination that never happened at all.',
    '',
  );

  for (const model of plan.models) {
    lines.push(`### ${model}`, '');
    const selfGraded = [...(bySquare.values())]
      .flat()
      .some((r) => r.cell.model === model && isSelfGraded(judgeModelId, r.run));
    if (selfGraded) {
      lines.push(
        `> ⚠️ **Self-grading:** the judge (\`${judgeModelId}\`) is this same model. Models favour their own `
        + 'output, so weigh every grade in this block accordingly.',
        '',
      );
    }
    lines.push(
      `| task | ${plan.instructions.map((arm) => cellText(arm.id)).join(' | ')} |`,
      `|---|${plan.instructions.map(() => '---').join('|')}|`,
    );
    for (const caseId of plan.cases) {
      const cells = plan.instructions.map((arm) => {
        const results = bySquare.get(squareKey(caseId, arm.id, model)) ?? [];
        // A combination with no result is named.
        if (!results.length) return '⬜ did not run';
        const rubricSize = rubricSizes.get(caseId) ?? 0;
        return results
          .map((r) => (results.length > 1 ? `\`${runLabel(r.cell)}\` ${squareSummary(r, rubricSize)}` : squareSummary(r, rubricSize)))
          .join('<br>');
      });
      lines.push(`| ${cellText(caseId)} | ${cells.map(cellText).join(' | ')} |`);
    }
    lines.push('');
  }
  return lines;
}

// --- one cell's detail block -------------------------------------------------

function renderCellBlock(
  index: number,
  result: CellResult,
  rubricSize: number,
  judgeModelId: string | null | undefined,
): string[] {
  const cell = result.cell;
  const lines: string[] = [];
  lines.push(`### ${index}. ${cell.caseId} · ${cell.instructionsId} · ${cell.model}`, '');
  lines.push(
    `\`${cell.id}\` · build \`${cell.buildId}\` · run ${cell.repeat + 1} · `
    // The raw cell id is not a safe filename; use cellFilename.
    + `transcript \`${cellFilename(cell)}.json\``,
    '',
  );

  if (!result.run) {
    lines.push(
      result.timedOut
        ? '**This cell timed out.** Nothing was produced; whatever it had already consumed is spent.'
        : '**This cell produced no run.**',
      '',
      // The orchestrator's own words.
      result.error ? `> ${result.error}` : '> No error text was recorded for this cell.',
      '',
    );
    return lines;
  }

  if (result.facts) lines.push(renderRunFacts(result.facts), '');

  lines.push('**Checks**', '');
  const checks = result.checks;
  if (checks === undefined) {
    // Never print "declares no checks" just because none were recorded.
    lines.push(
      '- ⚠️ **NOT RECORDED** — no check results were recorded for this cell, so nothing mechanical was measured. '
      + 'This is NOT "this case declares no checks", and it is NOT a pass.',
      '',
    );
  } else if (!checks.length) {
    lines.push('- This case declares no mechanical checks.', '');
  } else {
    for (const check of checks) {
      lines.push(`- ${CHECK_ICON[check.state]} **${CHECK_WORD[check.state]}** \`${check.id}\` — ${check.detail}`);
    }
    lines.push('');
  }

  lines.push(`**Grades**${judgeModelId ? ` — judge \`${judgeModelId}\`` : ''}`, '');
  // Warnings print above the grades; self-grading is one.
  if (isSelfGraded(judgeModelId, result.run) && !result.judge?.warnings.some((w) => /self-grad/i.test(w))) {
    lines.push(`> ⚠️ **Self-grading:** the judge (\`${judgeModelId}\`) is the model that wrote this answer.`, '');
  }
  for (const warning of result.judge?.warnings ?? []) lines.push(`> ⚠️ ${warning.replace(/^⚠️\s*/, '')}`, '');

  // A grading error after grades exist prints above them rather than replacing them.
  if (result.gradingError && (result.judge?.grades.length ?? 0) > 0) {
    lines.push(
      '> ⚠️ **Grading did not finish**, but the judge had already returned the grades below, so they are printed. '
      + `Whatever ran after the judge failed with: ${result.gradingError}`,
      '',
    );
  }

  const ungraded = ungradedReason(result, judgeModelId);
  if (ungraded) {
    lines.push(`**NOT GRADED** — ${ungraded}`, '');
  } else {
    const judge = result.judge as JudgeResult;
    for (const grade of judge.grades) {
      lines.push(`- **${grade.id}** — ${grade.score}/${JUDGE_SCALE_MAX}`);
      // Spelled as the answer spells it, so Ctrl-F finds it.
      lines.push(`  - quote: “${grade.quote}”`);
      if (grade.reason) lines.push(`  - the judge's reason: ${grade.reason}`);
    }
    lines.push('', `Total: ${gradeTotal(judge, rubricSize)}.`, '');
  }

  const answer = result.run.review ?? '';
  lines.push('**The answer, verbatim**', '');
  if (!answer.trim()) {
    lines.push('_This run produced no written answer._', '');
  } else {
    const fence = fenceFor(answer);
    lines.push(fence, answer, fence, '');
  }
  return lines;
}

// --- the report --------------------------------------------------------------

/** Pure: same input, byte-identical output. */
export function renderReport(plan: EvalPlan, results: CellResult[], meta: ReportMeta): string {
  const judgeModelId = plan.judge ?? null;
  const repeats = plan.repeats ?? 1;

  // Keeps expandPlan's order.
  const bySquare = new Map<string, CellResult[]>();
  for (const result of results) {
    const key = squareKey(result.cell.caseId, result.cell.instructionsId, result.cell.model);
    const bucket = bySquare.get(key);
    if (bucket) bucket.push(result); else bySquare.set(key, [result]);
  }

  // Rubric size comes from judge results; a case registry would read files.
  const rubricSizes = new Map<string, number>();
  for (const result of results) {
    const attempted = result.judge?.attempted ?? 0;
    const known = rubricSizes.get(result.cell.caseId) ?? 0;
    if (attempted > known) rubricSizes.set(result.cell.caseId, attempted);
  }

  const ran = results.filter((r) => r.run).length;

  // Builds are an axis of expandPlan too. `builds` is optional in the plan, so fall
  // back to the ids in the results.
  const buildIds: (string | null)[] = plan.builds?.length
    ? plan.builds.map((build) => build.id)
    : [...new Set(results.map((r) => r.cell.buildId))];
  if (!buildIds.length) buildIds.push(null);
  const planned = plan.cases.length * plan.instructions.length * plan.models.length * buildIds.length * repeats;

  const lines: string[] = [];
  lines.push(`# Harness eval — ${plan.name}`, '');
  lines.push(
    `**Started** ${stamp(meta.startedISO)} · **Build** \`${meta.buildSha}\` · `
    + `**Judge** ${judgeModelId ? `\`${judgeModelId}\`` : '_none — nothing in this run was graded_'} · `
    + `**${ran} of ${planned}** planned cell${planned === 1 ? '' : 's'} produced a run`,
    '',
  );

  if (meta.stopReason) {
    lines.push(
      `> ❗ **This run stopped early.** ${meta.stopReason}`,
      '',
      '> Everything below covers only the cells that finished. There is no resume — see the limits below.',
      '',
    );
  }

  // Printed unconditionally.
  lines.push('## What this report can and cannot tell you', '');
  lines.push(
    repeats === 1
      ? '- **One run per combination.** One run is noise, not evidence. If one arm scores 62 and another 58, '
        + 'that is not a finding — it is the same result twice with different dice. Only a large, repeated gap '
        + 'means anything here.'
      : `- **${repeats} runs per combination.** That is still a small sample: a few points between two arms is `
        + 'noise, not a finding. Only a large, repeated gap means anything here.',
    '- **There is no resume.** A stopped run cannot be continued — re-running this plan pays again for every cell '
      + 'that already finished. Anything already on disk (below) is the only record of what was bought.',
    '- **Grades come from another language model, not from a measurement.** Every grade prints the verbatim quote '
      + 'it was based on; a grade you have not spot-checked against its quote is not evidence.',
    '- **The contradiction warnings are heuristic.** They come from matching tool names against the judge\'s own '
      + 'prose, so they can be wrong in a way you can see. Read the quote and dismiss the warning if it is.',
    '- **A check that never ran is not a check that passed**, and an empty grade list is not "no issues found". '
      + 'Both are printed as their own state.',
    '',
  );

  lines.push(...renderGrid(plan, bySquare, rubricSizes, judgeModelId));

  // Names every combination that produced no run. Keyed with the build (a whole arm
  // must not vanish), and by a run existing: an error result is not a run.
  const ranCombos = new Set<string>();
  for (const result of results) {
    if (result.run) ranCombos.add(JSON.stringify([result.cell.caseId, result.cell.instructionsId, result.cell.model, result.cell.buildId]));
  }
  // "Attempted and failed" and "never started" are different facts about the money.
  const attemptedCombos = new Set<string>();
  for (const result of results) {
    if (!result.run) attemptedCombos.add(JSON.stringify([result.cell.caseId, result.cell.instructionsId, result.cell.model, result.cell.buildId]));
  }
  const missing: string[] = [];
  // Name the build only when there is more than one.
  const showBuild = buildIds.length > 1;
  for (const caseId of plan.cases) {
    for (const arm of plan.instructions) {
      for (const model of plan.models) {
        for (const buildId of buildIds) {
          const key = JSON.stringify([caseId, arm.id, model, buildId]);
          if (ranCombos.has(key)) continue;
          const name = `${caseId} · ${arm.id} · ${model}${showBuild ? ` · build ${buildId}` : ''}`;
          missing.push(attemptedCombos.has(key)
            ? `${name} — attempted, but produced no run (its block below carries the error)`
            : `${name} — never started`);
        }
      }
    }
  }
  lines.push('## Combinations that did not run', '');
  if (!missing.length) {
    lines.push('None — every combination in this plan produced at least one run.', '');
    // Repeats are not in the key above, so say when they are what is missing.
    if (ran < planned) {
      lines.push(
        `${planned - ran} of the ${planned} planned cells still produced no run: this plan asks for ${repeats} runs `
        + 'per combination, and the missing ones are repeats of combinations that did run at least once.',
        '',
      );
    }
  } else {
    lines.push(
      `${missing.length} combination${missing.length === 1 ? '' : 's'} in this plan produced no run at all. `
      + 'They are blank because nothing was measured, not because they were fine:',
      '',
    );
    for (const name of missing) lines.push(`- ${name}`);
    lines.push('');
  }

  lines.push('## The answers', '');
  if (!results.length) {
    lines.push('No cell in this run produced a result.', '');
  }
  results.forEach((result, i) => {
    lines.push(...renderCellBlock(i + 1, result, rubricSizes.get(result.cell.caseId) ?? 0, judgeModelId));
  });

  lines.push('## The raw conversations', '');
  lines.push(
    'Every cell that ran wrote its FULL conversation — every tool call, every result, every message — to a JSON '
    + 'file beside this report, named in each block above. Those files are written before anything is graded, so '
    + 'they exist even for a run that stopped or could not be graded. They are deliberately not committed to git; '
    + 'this report is.',
    '',
  );

  // No tidying pass over the page: it would rewrite answers that must stay verbatim.
  return `${lines.join('\n').trimEnd()}\n`;
}
