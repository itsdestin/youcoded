// What the transcript says a run did, for the reviews doc, so a review claiming
// tools it never called is caught. Pure.
import { CORE_TOOLS } from '../tools';
import type { CaseRun, CaseMetrics, CaseOutcome } from './run-case';

// Below this a run cannot have walked the battery, whatever its text claims.
export const MIN_TOOL_CALLS = 10;

// Derived from CORE_TOOLS so it cannot drift.
const TOOL_NAMES = CORE_TOOLS.map((t) => t.name);

export interface RunFacts {
  metrics: CaseMetrics;
  outcome: CaseOutcome;
  wrapUpReason?: CaseRun['wrapUpReason'];
  error?: string;
  /** Tools the review names that are not in metrics.toolsUsed. */
  unbackedClaims: string[];
  belowFloor: boolean;
  // Stored so the warning quotes the floor the verdict actually used.
  minToolCalls: number;
}

/**
 * Tool names in the review as whole words ("Reading" is not Read), sorted and
 * deduplicated. Escaped in case a future name has regex characters.
 */
export function claimedTools(reviewText: string): string[] {
  return TOOL_NAMES.filter((name) => {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`\\b${escaped}\\b`).test(reviewText);
  }).sort();
}

/** MIN_TOOL_CALLS fits the battery only; a short task passes its own floor. */
export function collectRunFacts(run: CaseRun, minToolCalls: number = MIN_TOOL_CALLS): RunFacts {
  const used = new Set(run.metrics.toolsUsed);
  return {
    metrics: run.metrics,
    outcome: run.outcome,
    wrapUpReason: run.wrapUpReason,
    error: run.error,
    unbackedClaims: claimedTools(run.review).filter((name) => !used.has(name)),
    belowFloor: run.metrics.toolCalls < minToolCalls,
    minToolCalls,
  };
}

/** Four decimals below a cent so a small bill never reads as $0.00. */
function formatBilled(usd: number): string {
  return usd !== 0 && Math.abs(usd) < 0.01 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(2)}`;
}

function duration(ms: number): string {
  const total = Math.round(ms / 1000);
  return `${Math.floor(total / 60)}m${String(total % 60).padStart(2, '0')}s`;
}

/**
 * Warnings first, then what the run did. Warnings flag, they do not reject: an
 * honest "I never reached Edit" trips them too.
 */
export function renderRunFacts(facts: RunFacts): string {
  const lines: string[] = [];

  if (facts.unbackedClaims.length) {
    lines.push(
      `> ⚠️ This review names ${facts.unbackedClaims.join(', ')}, which the ` +
      `transcript shows no call to. Check the claims against the run before ` +
      `acting on them.`,
      '',
    );
  }
  if (facts.belowFloor) {
    lines.push(
      `> ⚠️ Only ${facts.metrics.toolCalls} tool calls — below the ${facts.minToolCalls} ` +
      `it takes to walk the battery. This run did not cover the tools.`,
      '',
    );
  }

  const m = facts.metrics;
  const ending = facts.wrapUpReason
    ? `wrapped up (${facts.wrapUpReason})`
    : facts.outcome;
  lines.push(
    `**Run facts:** ${ending} · ${m.toolCalls} tool calls · ${m.asks} asks · ` +
    `${m.stepGates} step gates · ${m.thinkingEvents} thinking events · ` +
    `${m.outputTokens.toLocaleString()} output tokens · ${duration(m.wallClockMs)}` +
    // Absent means the provider reported no cost.
    (m.providerCostUsd === undefined ? '' : ` · provider billed ${formatBilled(m.providerCostUsd)}`),
    '',
    `**Tools actually used:** ${m.toolsUsed.length ? m.toolsUsed.join(', ') : 'none'}`,
  );
  if (facts.error) lines.push('', `**Error:** ${facts.error}`);

  return lines.join('\n');
}
