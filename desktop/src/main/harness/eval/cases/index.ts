import { HARNESS_BATTERY } from './harness-battery';
import { CODE_EXPLANATION } from './code-explanation';
import { CONFIG_INVESTIGATION } from './config-investigation';
import { OPTIONS_PROPOSAL } from './options-proposal';
import { PORT_BUMP } from './port-bump';
import type { EvalCase } from '../case-types';

// Keyed off each case's own id so key and id cannot disagree.
const ALL: EvalCase[] = [
  HARNESS_BATTERY,
  // The four CLAUDE.md-guidance cases.
  CONFIG_INVESTIGATION,
  OPTIONS_PROPOSAL,
  PORT_BUMP,
  CODE_EXPLANATION,
];

const CASES: Record<string, EvalCase> = {};
for (const body of ALL) {
  // A duplicate id would silently drop a case.
  if (CASES[body.id]) throw new Error(`Duplicate eval case id "${body.id}" in cases/index.ts.`);
  CASES[body.id] = body;
}

export function allCaseIds(): string[] {
  return Object.keys(CASES).sort();
}

export function getCase(id: string): EvalCase {
  const found = CASES[id];
  // Listing known ids makes a typo easy to fix.
  if (!found) throw new Error(`Unknown case "${id}". Known cases: ${allCaseIds().join(', ')}`);
  return found;
}
