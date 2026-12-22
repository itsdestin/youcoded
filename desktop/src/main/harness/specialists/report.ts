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

// Fix (Important 5, final review): the SUBDIRECTORY every specialist-report
// spill file (writeSessionArtifact) lands in, under a project's
// sessions/<slug>/ directory — and the ONLY thing toolWiring's
// internalReadRoots exemption is scoped to (see its own comment). Before this
// fix the exemption covered the ENTIRE sessions/<slug>/ directory, which also
// holds every OTHER conversation's transcript .jsonl and the delegation
// ledger sidecars — a truncated report's footer names a path under
// sessions/<slug>/, and the model could then Read/Grep/Glob anything else in
// that same directory (other conversations included) without the
// external_directory ask it would need for any other path outside its own
// session. Narrowing writeSessionArtifact's target AND the exemption to this
// one subdirectory closes that without touching what the exemption exists
// for: a spilled report is still readable, nothing else in the project's
// session storage is.
export const SPECIALIST_REPORT_SPILL_SUBDIR = 'specialist-reports';

export interface ReportContext {
  nativeHome?: NativeHome;
  /** The parent conversation, when it is still live. */
  parent?: { session: HarnessSession; cwd: string };
}

/** Wrap a child's last message as the tool result the parent model reads.
 *
 *  Three jobs: say WHO reported (the parent asked for a specialist, not for
 *  an anonymous blob of text), cap the body against what the parent can still
 *  afford, and point somewhere real for anything that got cut. 1a's footer
 *  named the child's own session id — nothing in this harness can Read a
 *  transcript by session id, so a model told to "read" it hit a dead end.
 *  Task 10 fixes that: when the cap truncates the body, the FULL
 *  text is spilled to sessions/<slug>/specialist-reports/<childId>.report.md
 *  (NativeHome.writeSessionArtifact, narrowed to this subdirectory — see
 *  SPECIALIST_REPORT_SPILL_SUBDIR's own WHY — by Important 5, final review)
 *  and the footer names that real,
 *  Readable path instead (internalReadRoots, wired by toolWiring below, is
 *  what lets the parent actually open it without an external_directory
 *  ask). The untruncated case still needs SOME pointer for 1c's card
 *  linking, so it keeps a short `[specialist session <id>]` tag.
 *
 *  Critical fix pass 2 (2026-08-13): `body` is not always the full report —
 *  formatDelivery can hand this a ledger's CAPPED copy when the real spill
 *  file can no longer be read (see `bodyIsFull` below). This method must
 *  never write that lesser copy to the spill path (it could overwrite a
 *  still-good full file there) and must never claim in the footer that a
 *  path holds the full report when it does not know that to be true. */
export function formatSpecialistReport(ctx: ReportContext, i: {
  parentId: string; childId: string; specialist: SpecialistDefinition; title: string; body: string;
  // Task 4: how many reports are landing in this parent TOGETHER — defaults
  // to 1 (1a's foreground assumption: the parent is blocked on exactly one
  // child). The background delivery loop (formatDelivery) passes the real
  // pending count so simultaneous reports split the parent's headroom
  // instead of each claiming the full single-reporter share.
  concurrentReporters?: number;
  // Task 10: a spill path the CALLER already knows is READABLE right now —
  // formatDelivery passes rec.reportPath only when it just confirmed (via
  // readSessionArtifact) that Task 4's completion-time spill is still on
  // disk. Reusing it means this method never writes the identical bytes to
  // the identical path a second time. Absent for the foreground path, for
  // any background report the completion handler never had to spill, AND
  // for a background report whose spill file WAS written but is gone by
  // delivery time — in that case the caller deliberately omits it so this
  // method does not blindly name a path it just failed to read.
  reportPath?: string;
  // Critical fix pass 2 (2026-08-13): is `body` actually the WHOLE report,
  // or a lesser stand-in (the ledger's RAW_REPORT_CAP_CHARS-capped copy,
  // substituted by formatDelivery when the real spill file couldn't be
  // read)? Defaults to true — every OTHER caller (the foreground path, and
  // background delivery whenever no completion-time spill ever happened)
  // really does hand over the complete body. When false, this method must
  // neither write `body` to the spill path (it would overwrite a
  // possibly-still-good full file with a worse copy) nor claim in the
  // footer that any path holds the full report — see the honest-shortfall
  // branch below.
  bodyIsFull?: boolean;
}): { text: string; reportPath?: string } {
  const parent = ctx.parent?.session;
  const window = parent?.contextWindowTokens ?? null;
  const used = parent?.contextUsedTokens ?? null;
  // Infinity = "we cannot measure the parent's occupancy" (a parent that has
  // not completed a step, or a provider that reports no usage). That degrades
  // to the definition's static cap — see computeReportBudget.
  const remaining = window != null && used != null ? window - used : Infinity;
  const budgetTokens = computeReportBudget({
    staticCapTokens: i.specialist.reportBudgetTokens,
    parentRemainingTokens: remaining,
    concurrentReporters: i.concurrentReporters ?? 1,
  });
  const cut = truncateOutput(i.body, { maxChars: budgetTokens * APPROX_CHARS_PER_TOKEN });
  // Same notice vocabulary every other capped tool result uses, so a cut
  // report reads like a cut Bash/Grep result rather than a new dialect. The
  // hint has to be in the PARENT's vocabulary — it cannot re-read this child
  // (the session is torn down), so the advice is about the next delegation.
  const notice = cut.truncated
    ? composeNotice(undefined, { shown: cut.text.length, total: cut.totalChars },
      'delegate a narrower piece of work, or ask for a shorter report')
    : '';
  let reportPath = i.reportPath;
  let footer: string;
  // Critical fix pass 2 (2026-08-13): only attempt a spill when `body` is
  // actually the full report. Writing a lesser (capped) body to the spill
  // path would silently downgrade whatever was already there — the exact
  // data-loss bug this pass fixes (see the class doc comment above and
  // formatDelivery's caller comment).
  const bodyIsFull = i.bodyIsFull ?? true;
  if (cut.truncated) {
    if (!reportPath && bodyIsFull) {
      const parentCwd = ctx.parent?.cwd;
      if (ctx.nativeHome && parentCwd) {
        try {
          reportPath = ctx.nativeHome.writeSessionArtifact(nativeStoreSlug(parentCwd), path.join(SPECIALIST_REPORT_SPILL_SUBDIR, `${i.childId}.report.md`), i.body);
        } catch (err) {
          // Fix: a spill failure must degrade gracefully — the parent still
          // gets the truncated text above, and the footer below must NEVER
          // claim a file exists that isn't actually there
          // (error-message-standards.md: no misleading claims).
          log('ERROR', 'NativeSessionHost', 'failed to spill a truncated specialist report to disk — the footer will not name a file', { childId: i.childId, parentId: i.parentId, error: String(err) });
        }
      }
    }
    if (reportPath) {
      footer = `[Truncated to fit. Full report saved to: ${reportPath} — Read it if you need the rest.]`;
    } else if (!bodyIsFull) {
      // Honest-shortfall branch (critical fix pass 2): the true full body
      // is gone (a completion-time spill existed but couldn't be read back)
      // and `body` here is only the ledger's capped copy. No write was
      // attempted — see the `bodyIsFull` guard above — so there is no path
      // to name. General-but-non-committal per error-message-standards.md:
      // say plainly that the rest is unrecoverable, without naming a file
      // or guessing why the read failed.
      footer = '[Truncated to fit. The full report is no longer available; this is a shortened copy and the rest cannot be retrieved.]';
    } else {
      footer = '[Truncated to fit. The full report could not be saved to disk.]';
    }
  } else {
    // 1c's card linking reads this short tag for the child's session id —
    // deliberately NOT "full transcript:" wording, since nothing here can
    // actually open a transcript by session id (that phrasing is now
    // reserved for the truncated branch's real, Readable path above).
    footer = `[specialist session ${i.childId}]`;
  }
  // Task 8: the header uses the child's assigned (fun) title, not the bare
  // displayName — the role id stays alongside it either way, so the parent
  // can always tell WHICH kind of specialist answered even though the name
  // is per-run.
  return {
    text: `## Report from ${i.title} (${i.specialist.id})\n\n${cut.text}${notice}\n\n${footer}`,
    reportPath,
  };
}
