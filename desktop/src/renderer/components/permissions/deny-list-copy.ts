// Copy for the Full-auto safety-stop footer (spec 2026-08-12, M5 2b).
// Classifies a deny-listed Bash command into the family that stopped it by
// re-matching against the SAME shared list + matcher the engine decided with
// (DESTRUCTIVE_DENY_LIST + ruleMatches) — so the card can never name a
// different reason than the engine had. First match in list order wins:
// the engine's last-match-wins is across LAYERS; within the deny-list layer
// every entry has the same action, so order carries no meaning and the list's
// own family grouping is safe to walk front-to-back.
import { DESTRUCTIVE_DENY_LIST } from '../../../shared/permission-types';
import { ruleMatches } from '../../../shared/subject-glob';
import { withinLimit } from '../../../shared/work-limit';
import type { FloorStop } from '../../../shared/types';

type DenyFamily = 'deleting' | 'pushing' | 'undoing' | 'admin' | 'formatting';

// Keyed on the deny-list PATTERN, not the raw command — the pattern is what
// the engine matched. If a new family joins DESTRUCTIVE_DENY_LIST without a
// row here, the footer uses the fallback — honest, just less specific
// (pinned by the fallback test).
const FAMILY_TESTS: Array<{ family: DenyFamily; match: (pattern: string) => boolean }> = [
  { family: 'deleting', match: (p) => /(^|\* )(rm|rmdir|del) \*/.test(p) },
  { family: 'pushing', match: (p) => p.includes('git push') },
  { family: 'undoing', match: (p) => p.includes('git reset --hard') },
  { family: 'admin', match: (p) => p.includes('sudo ') },
  { family: 'formatting', match: (p) => p.includes('format ') },
];

const HEADERS: Record<DenyFamily, string> = {
  deleting: 'Stopped before deleting files',
  pushing: 'Stopped before pushing code',
  undoing: 'Stopped before undoing commits',
  admin: 'Stopped before an admin command',
  formatting: 'Stopped before formatting a drive',
};

// Destin's 2026-08-26/27 copy review: each clause now starts with "this", so
// the subline reads as one sentence about the command in front of the user
// rather than about the app ("Full auto still stops here — this deletes files").
const CLAUSES: Record<DenyFamily, string> = {
  deleting: 'this permanently removes files.',
  pushing: 'this changes your published code.',
  undoing: 'this permanently discards saved work.',
  admin: 'this runs with full control of your computer.',
  formatting: 'this erases everything on it.',
};

// Owner-settled line (compare surface 'full-auto-ask', R3/R4; reworded in
// Destin's 2026-08-26/27 copy review) — em dash, lowercase clause. Don't
// reword without a new compare round.
const SUBLINE_BASE = 'Full auto still stops here';

/** The stops that come from a floor below the rules rather than the deny-list
 *  (shared/types.ts FloorStop). Used when the deny-list itself has no family
 *  for the command — a PowerShell `Remove-Item`, or `cat ~/.ssh/id_rsa`. */
/** The one line an Ask / Auto-edit card shows when a floor forced it, per
 *  floor kind. WHY (review F7, then N11): the card silently lost "Always
 *  allow", which reads as a bug — and a single "deletes a protected folder"
 *  line overclaimed whenever the floor only knew it COULD (an empty variable,
 *  a folder it cannot follow, a glob). Each line claims exactly what the check
 *  knows. */
const FLOOR_NOTES: Record<FloorStop, string> = {
  removal: 'Always asks: this deletes a protected folder',
  'removal-if-empty': 'Always asks: this could delete a protected folder if a variable in it is empty',
  'removal-unknown': "Always asks: which folder this deletes can't be known in advance",
  'secret-path': 'Always asks: this uses a file that holds passwords or keys',
  'secret-maybe': 'Always asks: this could read a file that holds passwords or keys',
  // Admin-password design (2026-09-25): an admin command always asks, and the
  // password card follows the Yes, so the note says so rather than surprising.
  admin: "Always asks: this runs with full control of your computer. You'll type your password next",
  'protected-config': "Always asks: this changes a file that controls what the assistant is allowed to do",
  'runs-unread': "Always asks: this runs something that can't be checked first, such as a download",
  'protected-config-check': "Always asks: this might change a file that controls what the assistant is allowed to do, and it can't be confirmed as read-only",
};

/** Full auto's band for a floor the deny-list has no family for. */
const FLOOR_COPY: Record<FloorStop, { header: string; subline: string }> = {
  removal: { header: HEADERS.deleting, subline: `${SUBLINE_BASE} — ${CLAUSES.deleting}` },
  'removal-if-empty': { header: HEADERS.deleting, subline: `${SUBLINE_BASE} — this could delete a protected folder if a variable in it is empty.` },
  'removal-unknown': { header: HEADERS.deleting, subline: `${SUBLINE_BASE} — which folder this deletes can't be known in advance.` },
  'secret-path': { header: 'Stopped before using a secret file', subline: `${SUBLINE_BASE} — this uses a file that holds passwords or keys.` },
  'secret-maybe': { header: 'Stopped at a possible secret file', subline: `${SUBLINE_BASE} — this could read a file that holds passwords or keys.` },
  admin: { header: HEADERS.admin, subline: `${SUBLINE_BASE} — ${CLAUSES.admin}` },
  'protected-config': { header: 'Stopped before changing safety settings', subline: `${SUBLINE_BASE} — this changes a file that controls what the assistant is allowed to do.` },
  // WHY a separate card (2026-12-13): the old one claimed a change for every command that merely MENTIONED such a file.
  // This one is for the case where the check cannot tell (a script, an unknown program, input piped to xargs).
  // WHY its own line (2026-12-17): `curl … | bash` was said to "might change" a settings file, which is not what stopped it.
  'runs-unread': { header: 'Stopped to check a command', subline: `${SUBLINE_BASE} — this runs something that can't be checked first, such as a download.` },
  'protected-config-check': { header: 'Stopped to check a command', subline: `${SUBLINE_BASE} — this might change a file that controls what the assistant is allowed to do, and it can't be confirmed as read-only.` },
};

export function floorAskNote(floorStop: FloorStop): string {
  return FLOOR_NOTES[floorStop];
}

/** An admin command's stop band outside Full auto (admin-password design,
 *  review R-1, 2026-09-26: "should match push/deletion prompt"). Same header as
 *  Full auto's; the subline drops "Full auto still stops here", which would be
 *  false in Ask first / Auto-edit. */
export function adminStopCopy(): { header: string; subline: string } {
  return { header: HEADERS.admin, subline: `This always asks — ${CLAUSES.admin}` };
}

// WHY one limit for the whole list: its rules then share one reading of the command, instead of each reading it again.
export const fullAutoStopCopy = (command: string | undefined, floorStop?: FloorStop): { header: string; subline: string } =>
  withinLimit(() => stopCopy(command, floorStop), () => stopCopy(undefined, floorStop));

function stopCopy(command: string | undefined, floorStop?: FloorStop): { header: string; subline: string } {
  if (command) {
    for (const rule of DESTRUCTIVE_DENY_LIST) {
      // ruleMatches, not subjectMatches: the engine decides through it, and its
      // safety rules skip deny-list entries (they are 'ask'), so this classifies
      // identically while staying impossible to drift from the decision path.
      if (!ruleMatches(rule, command)) continue;
      const fam = FAMILY_TESTS.find((f) => f.match(rule.pattern ?? ''))?.family;
      if (fam) return { header: HEADERS[fam], subline: `${SUBLINE_BASE} — ${CLAUSES[fam]}` };
    }
  }
  // The deny-list names what the command DOES (deleting, pushing); a floor is
  // the reason when it does not — `rm ~/.ssh/old` still reads "deleting files".
  if (floorStop) return FLOOR_COPY[floorStop];
  // Deny-listed per the engine but unclassifiable here (or command missing):
  // generic header, no invented consequence.
  return { header: 'Stopped before a risky command', subline: `${SUBLINE_BASE}.` };
}
