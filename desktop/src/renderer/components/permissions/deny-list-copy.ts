// Copy for Full auto's safety-stop footer. Classifies with the SAME deny list and matcher the
// engine used, so the card can never give a different reason. First match in list order wins.
import { DESTRUCTIVE_DENY_LIST } from '../../../shared/permission-types';
import { ruleMatches } from '../../../shared/subject-glob';
import { withinLimit } from '../../../shared/work-limit';
import type { FloorStop } from '../../../shared/types';

type DenyFamily = 'deleting' | 'pushing' | 'undoing' | 'admin' | 'formatting';

// Keyed on the deny-list PATTERN. A family without a row gets the honest generic fallback. Pinned by deny-list-copy.test.ts.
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

// Each clause starts with "this" so the subline reads as one sentence.
const CLAUSES: Record<DenyFamily, string> = {
  deleting: 'this permanently removes files.',
  pushing: 'this changes your published code.',
  undoing: 'this permanently discards saved work.',
  admin: 'this runs with full control of your computer.',
  formatting: 'this erases everything on it.',
};

// Owner-settled wording; do not reword without a new compare round.
const SUBLINE_BASE = 'Full auto still stops here';

/**
 * Floors (shared/types.ts FloorStop) stop commands the deny list has no family for. Each line
 * claims exactly what the check knows, since a floor often only knows a command COULD.
 */
const FLOOR_NOTES: Record<FloorStop, string> = {
  removal: 'Always asks: this deletes a protected folder',
  'removal-if-empty': 'Always asks: this could delete a protected folder if a variable in it is empty',
  'removal-unknown': "Always asks: which folder this deletes can't be known in advance",
  'secret-path': 'Always asks: this uses a file that holds passwords or keys',
  'secret-maybe': 'Always asks: this could read a file that holds passwords or keys',
  // The password card follows the Yes, so say so.
  admin: "Always asks: this runs with full control of your computer. You'll type your password next",
  'protected-config': "Always asks: this changes a file that controls what the assistant is allowed to do",
  'runs-unread': "Always asks: this runs something that can't be checked first, such as a download",
  'protected-config-check': "Always asks: this might change a file that controls what the assistant is allowed to do, and it can't be confirmed as read-only",
};

const FLOOR_COPY: Record<FloorStop, { header: string; subline: string }> = {
  removal: { header: HEADERS.deleting, subline: `${SUBLINE_BASE} — ${CLAUSES.deleting}` },
  'removal-if-empty': { header: HEADERS.deleting, subline: `${SUBLINE_BASE} — this could delete a protected folder if a variable in it is empty.` },
  'removal-unknown': { header: HEADERS.deleting, subline: `${SUBLINE_BASE} — which folder this deletes can't be known in advance.` },
  'secret-path': { header: 'Stopped before using a secret file', subline: `${SUBLINE_BASE} — this uses a file that holds passwords or keys.` },
  'secret-maybe': { header: 'Stopped at a possible secret file', subline: `${SUBLINE_BASE} — this could read a file that holds passwords or keys.` },
  admin: { header: HEADERS.admin, subline: `${SUBLINE_BASE} — ${CLAUSES.admin}` },
  'protected-config': { header: 'Stopped before changing safety settings', subline: `${SUBLINE_BASE} — this changes a file that controls what the assistant is allowed to do.` },
  // For when the check cannot tell (a script, unknown program, piped input): claim no change.
  'runs-unread': { header: 'Stopped to check a command', subline: `${SUBLINE_BASE} — this runs something that can't be checked first, such as a download.` },
  'protected-config-check': { header: 'Stopped to check a command', subline: `${SUBLINE_BASE} — this might change a file that controls what the assistant is allowed to do, and it can't be confirmed as read-only.` },
};

export function floorAskNote(floorStop: FloorStop): string {
  return FLOOR_NOTES[floorStop];
}

/** Same header as Full auto's, without "Full auto still stops here", which would be false. */
export function adminStopCopy(): { header: string; subline: string } {
  return { header: HEADERS.admin, subline: `This always asks — ${CLAUSES.admin}` };
}

/** What an ordinary ask adds under a delete command: the full-auto stop's clause, as a sentence. Null when the
 *  deny list does not read the command as removing files. */
export function removesFilesNote(command: string): string | null {
  const removes = withinLimit(
    () => DESTRUCTIVE_DENY_LIST.some((rule) => FAMILY_TESTS[0].match(rule.pattern ?? '') && ruleMatches(rule, command)),
    () => false,
  );
  return removes ? `T${CLAUSES.deleting.slice(1)}` : null;
}

// One limit for the whole list, so its rules share one reading of the command.
export const fullAutoStopCopy = (command: string | undefined, floorStop?: FloorStop): { header: string; subline: string } =>
  withinLimit(() => stopCopy(command, floorStop), () => stopCopy(undefined, floorStop));

function stopCopy(command: string | undefined, floorStop?: FloorStop): { header: string; subline: string } {
  if (command) {
    for (const rule of DESTRUCTIVE_DENY_LIST) {
      // ruleMatches is what the engine decides through, so this cannot drift from it.
      if (!ruleMatches(rule, command)) continue;
      const fam = FAMILY_TESTS.find((f) => f.match(rule.pattern ?? ''))?.family;
      if (fam) return { header: HEADERS[fam], subline: `${SUBLINE_BASE} — ${CLAUSES[fam]}` };
    }
  }
  // The deny list names what the command DOES; a floor is the reason only when it does not.
  if (floorStop) return FLOOR_COPY[floorStop];
  // Unclassifiable: generic header, no invented consequence.
  return { header: 'Stopped before a risky command', subline: `${SUBLINE_BASE}.` };
}
