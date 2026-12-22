// Test plan format and matrix expansion for the eval harness. Pure and
// dependency-free: validatePlan takes the known case ids and models as arguments.
// expandPlan is deterministic (cell id is a resume key). `Cell.id` is not a
// filename ('|' is reserved on Windows, labels have spaces): use cellFilename.

import { createHash } from 'node:crypto';

interface InstructionArm {
  id: string;
  file: string | null;
}

export interface BuildArm {
  id: string;
  dist: string;
}

export interface EvalPlan {
  name: string;
  cases: string[];
  instructions: InstructionArm[];
  models: string[]; // roster labels
  /**
   * Optional in the plan FILE, required by expandPlan. No default: a relative dist
   * would resolve against wherever the command was typed.
   */
  builds?: BuildArm[];
  judge?: string | null; // OpenRouter model id; null/absent = no judging
  repeats?: number; // default 1
}

export interface Cell {
  id: string; // stable: `${caseId}|${instructionsId}|${model}|${buildId}|${repeat}`
  caseId: string;
  instructionsId: string;
  /**
   * The instruction arm's file, on the cell so a runner can tell `null` (baseline)
   * from a file nobody has read yet, which must refuse to run.
   */
  instructionsFile: string | null;
  model: string;
  buildId: string;
  dist: string;
  repeat: number;
}

/**
 * Expands to cases, instructions, models, builds, repeats (outermost first). The
 * caller resolves `builds` to absolute paths; a missing one throws.
 */
export function expandPlan(plan: EvalPlan & { builds: BuildArm[] }): Cell[] {
  const builds = plan.builds;
  if (!Array.isArray(builds) || builds.length === 0) {
    throw new Error(
      'Plan "builds" is required by expandPlan: it must be a non-empty array of build arms, each with an '
      + 'ABSOLUTE "dist". There is no default. A default would have to be a relative path (this module has no '
      + 'filesystem access), and a relative dist is resolved by the worker against whatever working directory it '
      + 'inherits — so the same plan would test a different build depending on where the command was run. The '
      + 'orchestrator (test-engine/harness-eval.mjs) injects the current build for plan files that name none.',
    );
  }
  const repeats = plan.repeats ?? 1;

  const cells: Cell[] = [];
  for (const caseId of plan.cases) {
    for (const instruction of plan.instructions) {
      for (const model of plan.models) {
        for (const build of builds) {
          for (let repeat = 0; repeat < repeats; repeat++) {
            cells.push({
              id: `${caseId}|${instruction.id}|${model}|${build.id}|${repeat}`,
              caseId,
              instructionsId: instruction.id,
              // `?? null`: callers that skipped validatePlan may omit `file`.
              instructionsFile: instruction.file ?? null,
              model,
              buildId: build.id,
              dist: build.dist,
              repeat,
            });
          }
        }
      }
    }
  }
  // The filename suffix is a truncated hash, so verify uniqueness.
  assertUniqueFilenames(cells);
  return cells;
}

/** A collision would overwrite a result file mid-run; catch it before any spend. */
function assertUniqueFilenames(cells: Cell[]): void {
  const seenBy = new Map<string, Cell>();
  for (const cell of cells) {
    const filename = cellFilename(cell);
    const existing = seenBy.get(filename);
    if (existing) {
      throw new Error(
        `Cell filename collision: "${existing.id}" and "${cell.id}" both produce filename `
        + `"${filename}". This should be astronomically unlikely with a 16-hex-char hash -- if `
        + 'it happens for real plan data (not a contrived test), the hash length in '
        + 'cellFilename needs to grow.',
      );
    }
    seenBy.set(filename, cell);
  }
}

// Fields are capped because Windows limits the WHOLE path to 260 characters.
const MAX_FIELD_CHARS = 20;

/**
 * Filesystem-safe name for a cell (no extension): slugged, capped fields joined
 * with '_', plus 16 hex of SHA-256 (slugging is lossy, "a-b" == "a_b").
 */
export function cellFilename(cell: Cell): string {
  const readable = [cell.caseId, cell.instructionsId, cell.model, cell.buildId, String(cell.repeat)]
    .map(slugPart)
    .join('_');
  const digest = createHash('sha256').update(cell.id, 'utf8').digest('hex').slice(0, 16);
  return `${readable}_${digest}`;
}

/** Lowercase, non-alphanumeric runs to '-', capped. */
function slugify(value: string, maxChars: number): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').slice(0, maxChars);
}

function slugPart(value: string): string {
  return slugify(value, MAX_FIELD_CHARS);
}

// Larger than MAX_FIELD_CHARS: at 20, real plan names truncate to the same slug and
// one report overwrites the other.
const PLAN_NAME_MAX_CHARS = 100;

/** Plan-specific report filenames, so same-day plans do not overwrite each other. @public (test-engine/harness-eval.mjs) */
export function planFilenameSlug(name: string): string {
  return slugify(name, PLAN_NAME_MAX_CHARS);
}

/** Shared wording for duplicate errors, with what was seen so far. */
function duplicateError(kind: string, value: string, seenSoFar: Iterable<string>): Error {
  const capitalizedKind = kind.charAt(0).toUpperCase() + kind.slice(1);
  return new Error(
    `Duplicate ${kind} ${describe(value)}. ${capitalizedKind}s must be unique within this plan. `
    + `Seen so far: ${[...seenSoFar].join(', ')}.`,
  );
}

/**
 * Validates an untrusted hand-edited plan. Every failure names the bad value and
 * the valid set.
 */
export function validatePlan(plan: unknown, knownCaseIds: string[], knownModels: string[]): EvalPlan {
  if (typeof plan !== 'object' || plan === null || Array.isArray(plan)) {
    throw new Error(`Plan must be an object, got ${describe(plan)}.`);
  }
  const p = plan as Record<string, unknown>;

  // trim(): a blank title is as bad as an empty one.
  if (typeof p.name !== 'string' || p.name.trim().length === 0) {
    throw new Error(`Plan "name" must be a non-empty string, got ${describe(p.name)}.`);
  }

  if (!Array.isArray(p.cases) || p.cases.length === 0) {
    throw new Error(`Plan "cases" must be a non-empty array, got ${describe(p.cases)}.`);
  }
  // Duplicates would give two cells one id, and one result clobbers the other.
  const seenCaseIds = new Set<string>();
  for (const caseId of p.cases) {
    if (typeof caseId !== 'string' || !knownCaseIds.includes(caseId)) {
      throw new Error(`Unknown case id ${describe(caseId)}. Known case ids: ${knownCaseIds.join(', ')}.`);
    }
    if (seenCaseIds.has(caseId)) {
      throw duplicateError('case id', caseId, seenCaseIds);
    }
    seenCaseIds.add(caseId);
  }

  if (!Array.isArray(p.instructions) || p.instructions.length === 0) {
    throw new Error(`Plan "instructions" must be a non-empty array, got ${describe(p.instructions)}.`);
  }
  const seenInstructionIds = new Set<string>();
  for (const instruction of p.instructions) {
    if (
      typeof instruction !== 'object'
      || instruction === null
      || typeof (instruction as Record<string, unknown>).id !== 'string'
      || (instruction as Record<string, unknown>).id === ''
    ) {
      throw new Error(`Every instruction arm needs a non-empty string "id", got ${describe(instruction)}.`);
    }
    const id = (instruction as InstructionArm).id;
    if (seenInstructionIds.has(id)) {
      throw duplicateError('instruction arm id', id, seenInstructionIds);
    }
    seenInstructionIds.add(id);
    const file = (instruction as Record<string, unknown>).file;
    // A MISSING "file" needs its own message: downstream it looks like the `null`
    // baseline, turning the instructions axis into N paid runs of the same task.
    if (!Object.prototype.hasOwnProperty.call(instruction, 'file') || file === undefined) {
      throw new Error(
        `Instruction arm ${describe(id)} has no "file" key. Every arm must state what it loads: a path to an `
        + 'instructions file, or null to mark it as the no-instructions baseline arm. A missing key cannot be '
        + 'told apart from a deliberate null baseline anywhere downstream, so one forgotten key would silently '
        + 'collapse the instructions axis into the same task run once per arm — billed and reported as a '
        + 'comparison between arms that were in fact identical.',
      );
    }
    // '' is falsy downstream and would silently become a second baseline.
    if (file !== null && (typeof file !== 'string' || file === '')) {
      throw new Error(`Instruction arm ${describe(id)} has an invalid "file": ${describe(file)}. Must be a non-empty string, or null for the no-instructions baseline arm.`);
    }
  }
  // Two baseline arms are one task billed twice.
  const baselineArms = (p.instructions as InstructionArm[])
    .filter((arm) => arm && typeof arm === 'object' && arm.file === null);
  if (baselineArms.length > 1) {
    throw new Error(
      `Instruction arms ${baselineArms.map((arm) => describe(arm.id)).join(', ')} all set "file": null. `
      + 'Only one arm can be the no-instructions baseline — two of them send the identical config, so they '
      + 'would run one task twice and be reported as an instructions comparison.',
    );
  }

  if (!Array.isArray(p.models) || p.models.length === 0) {
    throw new Error(`Plan "models" must be a non-empty array, got ${describe(p.models)}.`);
  }
  // Duplicate models give duplicate cell ids.
  const seenModels = new Set<string>();
  for (const model of p.models) {
    if (typeof model !== 'string' || !knownModels.includes(model)) {
      throw new Error(`Unknown model ${describe(model)}. Known models: ${knownModels.join(', ')}.`);
    }
    if (seenModels.has(model)) {
      throw duplicateError('model', model, seenModels);
    }
    seenModels.add(model);
  }

  let builds: BuildArm[] | undefined;
  if (p.builds !== undefined) {
    if (!Array.isArray(p.builds) || p.builds.length === 0) {
      throw new Error(`Plan "builds" must be a non-empty array when present, got ${describe(p.builds)}.`);
    }
    const seenBuildIds = new Set<string>();
    for (const build of p.builds) {
      // Name the offending field.
      if (typeof build !== 'object' || build === null) {
        throw new Error(`Every build arm must be an object with "id" and "dist", got ${describe(build)}.`);
      }
      const buildId = (build as Record<string, unknown>).id;
      if (typeof buildId !== 'string' || buildId === '') {
        throw new Error(`Build arm has an invalid "id": ${describe(buildId)}. Must be a non-empty string.`);
      }
      const dist = (build as Record<string, unknown>).dist;
      if (typeof dist !== 'string' || dist === '') {
        throw new Error(`Build arm ${describe(buildId)} has an invalid "dist": ${describe(dist)}. Must be a non-empty string.`);
      }
      if (seenBuildIds.has(buildId)) {
        throw duplicateError('build id', buildId, seenBuildIds);
      }
      seenBuildIds.add(buildId);
    }
    builds = p.builds as BuildArm[];
  }

  let judge: string | null | undefined;
  if (p.judge !== undefined) {
    // A blank judge id would only fail at the judge call; null means no judging.
    if (p.judge !== null && (typeof p.judge !== 'string' || p.judge.trim().length === 0)) {
      throw new Error(`Plan "judge" must be a non-empty string, null, or absent, got ${describe(p.judge)}.`);
    }
    judge = p.judge;
  }

  let repeats: number | undefined;
  if (p.repeats !== undefined) {
    if (typeof p.repeats !== 'number' || !Number.isInteger(p.repeats) || p.repeats < 1) {
      throw new Error(`Plan "repeats" must be a positive integer, got ${describe(p.repeats)}.`);
    }
    repeats = p.repeats;
  }

  return {
    name: p.name,
    cases: p.cases as string[],
    instructions: p.instructions as InstructionArm[],
    models: p.models as string[],
    ...(builds !== undefined ? { builds } : {}),
    ...(judge !== undefined ? { judge } : {}),
    ...(repeats !== undefined ? { repeats } : {}),
  };
}

/** Strings are quoted so blank values are visible. */
function describe(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  try {
    const json = JSON.stringify(value);
    return json === undefined ? String(value) : json;
  } catch {
    return String(value);
  }
}
