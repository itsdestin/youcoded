/** A helper's last message, turned into the text its parent model reads: capped, named, and spilled to a file when cut. */
import * as path from 'path';
import type { NativeHome } from '../../native-home';
import { log } from '../../logger';
import { nativeStoreSlug } from '../../slug-encoding';
import type { HarnessSession } from '../harness-session';
import { truncateOutput, composeNotice } from '../tools/truncate';
import { APPROX_CHARS_PER_TOKEN } from '../message-size';
import { computeReportBudget } from './report-budget';
import type { SpecialistDefinition } from './registry';

// Where oversized reports spill, under a project's sessions/<slug>/. Security: the only folder a chat may read without
// an outside-folder prompt, since its parent holds other chats' transcripts.
export const SPECIALIST_REPORT_SPILL_SUBDIR = 'specialist-reports';

export interface ReportContext {
  nativeHome?: NativeHome;
  /** The parent conversation, when it is still live. */
  get(parentId: string): { session: HarnessSession; cwd: string } | undefined;
}

/** The tool result the parent reads: who reported, the body cut to what the parent can afford, and a readable file for
 *  the rest. A capped stand-in (`bodyIsFull` false) is never written to that file. */
export function formatSpecialistReport(ctx: ReportContext, i: {
  parentId: string; childId: string; specialist: SpecialistDefinition; title: string; body: string;
  // Reports landing together split the parent's headroom. Default 1.
  concurrentReporters?: number;
  // A spill file the caller has just confirmed is readable, so it is not rewritten.
  reportPath?: string;
  // False when `body` is the ledger's capped copy: then nothing is written and no path is claimed to hold the full
  // report.
  bodyIsFull?: boolean;
}): { text: string; reportPath?: string } {
  const live = ctx.get(i.parentId);
  const parent = live?.session;
  const window = parent?.contextWindowTokens ?? null;
  const used = parent?.contextUsedTokens ?? null;
  // Unmeasured occupancy falls back to the definition's cap.
  const remaining = window != null && used != null ? window - used : Infinity;
  const budgetTokens = computeReportBudget({
    staticCapTokens: i.specialist.reportBudgetTokens,
    parentRemainingTokens: remaining,
    concurrentReporters: i.concurrentReporters ?? 1,
  });
  const cut = truncateOutput(i.body, { maxChars: budgetTokens * APPROX_CHARS_PER_TOKEN });
  // The parent cannot re-read this helper, so the hint is about the next delegation.
  const notice = cut.truncated
    ? composeNotice(undefined, { shown: cut.text.length, total: cut.totalChars },
      'delegate a narrower piece of work, or ask for a shorter report')
    : '';
  let reportPath = i.reportPath;
  let footer: string;
  // Writing a capped body would overwrite a possibly good full file.
  const bodyIsFull = i.bodyIsFull ?? true;
  if (cut.truncated) {
    if (!reportPath && bodyIsFull) {
      const parentCwd = live?.cwd;
      if (ctx.nativeHome && parentCwd) {
        try {
          reportPath = ctx.nativeHome.writeSessionArtifact(nativeStoreSlug(parentCwd), path.join(SPECIALIST_REPORT_SPILL_SUBDIR, `${i.childId}.report.md`), i.body);
        } catch (err) {
          // Never name a file that was not written.
          log('ERROR', 'NativeSessionHost', 'failed to spill a truncated specialist report to disk — the footer will not name a file', { childId: i.childId, parentId: i.parentId, error: String(err) });
        }
      }
    }
    if (reportPath) {
      footer = `[Truncated to fit. Full report saved to: ${reportPath} — Read it if you need the rest.]`;
    } else if (!bodyIsFull) {
      // The full text is gone: say so, without naming a file or guessing why.
      footer = '[Truncated to fit. The full report is no longer available; this is a shortened copy and the rest cannot be retrieved.]';
    } else {
      footer = '[Truncated to fit. The full report could not be saved to disk.]';
    }
  } else {
    // The helper card links on this tag.
    footer = `[specialist session ${i.childId}]`;
  }
  return {
    text: `## Report from ${i.title} (${i.specialist.id})\n\n${cut.text}${notice}\n\n${footer}`,
    reportPath,
  };
}
