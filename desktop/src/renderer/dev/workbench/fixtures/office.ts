// Office fixtures with neutral files (no screenshot shows anyone's documents), in fixtures/office/
// (scripts/make-office-fixtures.py).
// 
// The editors are the Euro-Office add-on, served by `node scripts/office-workbench-server.mjs`. Without it
// an open document shows the editor's "couldn't open" state.
import type { OfficeFile } from '../../../../shared/office-types';

// `?officePort=`: shoot uses it to run this checkout's editor when another worktree holds 4717.
function officePort(): number {
  try {
    const p = Number(new URLSearchParams(typeof location !== 'undefined' ? location.search : '').get('officePort'));
    return Number.isInteger(p) && p > 0 && p < 65536 ? p : 4717;
  } catch { return 4717; }
}
export const OFFICE_EDITOR_ORIGIN = `http://127.0.0.1:${officePort()}`;

const DIR = '/home/you/Projects/community-garden';

export const OFFICE_FILES: readonly OfficeFile[] = [
  { path: `${DIR}/Garden plan.docx`, name: 'Garden plan.docx', kind: 'document', folder: 'community-garden', at: '2026-09-28T00:00:00Z' },
  { path: `${DIR}/Garden budget.xlsx`, name: 'Garden budget.xlsx', kind: 'spreadsheet', folder: 'community-garden', at: '2026-09-28T00:00:00Z' },
  { path: `${DIR}/Garden talk.pptx`, name: 'Garden talk.pptx', kind: 'presentation', folder: 'community-garden', at: '2026-09-28T00:00:00Z' },
];

/** The fixtures on disk. The docx and xlsx carry comments for the office/*-comments screens. */
const FIXTURE_NAMES = ['Garden plan.docx', 'Garden budget.xlsx', 'Garden talk.pptx', 'Volunteer rota.xlsx', 'Grant report.docx', 'Launch brief.docx', 'Q3 sales by rep.xlsx'];

/** A "created" file opens the first fixture of its kind (there are no blank templates here). */
export function officeFixtureName(path: string): string {
  const base = path.slice(path.lastIndexOf('/') + 1);
  if (FIXTURE_NAMES.includes(base)) return base;
  const ext = base.slice(base.lastIndexOf('.'));
  return FIXTURE_NAMES.find((n) => n.endsWith(ext)) ?? FIXTURE_NAMES[0];
}

/** The fixture's own bytes (the quick preview reads them). */
export function officeSampleUrl(origin: string, name: string): string {
  return `${origin}/samples/${encodeURIComponent(officeFixtureName(name))}`;
}
