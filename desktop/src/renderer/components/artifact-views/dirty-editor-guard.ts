// Channel for the unsaved-changes guard. Some discard paths (drawer toggle, session switch)
// live outside the artifact host, so the host registers its guard here while mounted. The
// newest registrant wins; when it leaves, the one underneath takes over again.
type Guard = (action: () => void) => void;

const guards: Guard[] = [];
// The editors drawn inside Projects: closing that screen unmounts them, but not the chat's file drawer.
const projectGuards: Guard[] = [];

const drop = (list: Guard[], guard: Guard) => {
  const at = list.lastIndexOf(guard);
  if (at >= 0) list.splice(at, 1);
};

export function registerDirtyEditorGuard(guard: Guard, inProjects = false): void {
  guards.push(guard);
  if (inProjects) projectGuards.push(guard);
}

export function unregisterDirtyEditorGuard(guard: Guard): void {
  drop(guards, guard);
  drop(projectGuards, guard);
}

/** Run `action`, which closes Projects, now or behind the Unsaved changes popup of an editor inside it. */
export function guardProjectEditor(action: () => void): void {
  const current = projectGuards[projectGuards.length - 1];
  if (current) current(action);
  else action();
}

/** Run `action` now, or behind the registered host's Save/Discard/Cancel
 * dialog when that host currently holds a dirty editor. */
export function guardDirtyEditor(action: () => void): void {
  const current = guards[guards.length - 1];
  if (current) current(action);
  else action();
}

// ── Office edits in a file panel: save before the panel switches files ──
// A chat file link or tool card switches the file directly, inside Office's ~3 s autosave
// window, so those routes go through whenEditsSaved. Not guardDirtyEditor: a text editor's
// draft is parked anyway, and these routes never show a dialog.
type Flush = (action: () => void) => void;
let officeFlush: Flush | null = null;

export function registerOfficeEditFlush(flush: Flush): void {
  officeFlush = flush;
}

export function unregisterOfficeEditFlush(flush: Flush): void {
  if (officeFlush === flush) officeFlush = null;
}

/** Run `action` once an Office edit open in the file panel has saved; at once otherwise. */
export function whenEditsSaved(action: () => void): void {
  if (officeFlush) officeFlush(action);
  else action();
}
