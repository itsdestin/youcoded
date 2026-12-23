// The `projectRoot` gate for every docComments:* entry point (desktop IPC and remote).
//
// Security: the store only proves a path is inside whatever `projectRoot` it is given. Without this a
// caller naming '/' could write sidecars anywhere and make main parse any .docx/.xlsx on the machine.
import { isKnownRoot } from '../artifacts/read-service';

export type UnknownProjectRootRefusal = { ok: false; error: 'unknown-project-root' };

/** Refuses a `projectRoot` the app does not show (saved folder, indexed project, or one of the
 *  caller's `extraSessionRoots`). Undefined passes: the loose-file path is gated where bytes are read.
 *  Open sessions' folders must be passed in, since a session's cwd need not be registered. */
export async function refuseUnknownProjectRoot(
  projectRoot: string | undefined,
  extraSessionRoots: readonly string[] = []
): Promise<UnknownProjectRootRefusal | null> {
  if (projectRoot === undefined) return null;
  return (await isKnownRoot(projectRoot, extraSessionRoots)) ? null : { ok: false, error: 'unknown-project-root' };
}

// A bare cast does nothing at runtime: without this a caller omitting `selector` saved a comment with
// none. Only the outer shape is checked, not the inner fields.
export function isValidCommentSelectorShape(v: unknown): boolean {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const rec = v as Record<string, unknown>;
  if (rec.kind !== 'text' && rec.kind !== 'cell') return false;
  const inner = rec.selector;
  return typeof inner === 'object' && inner !== null && !Array.isArray(inner);
}

export type MissingSelectorFieldRefusal = { ok: false; error: 'missing-field'; field: 'selector' };

/** The same refusal shape as Android's and ipc-handlers' missing-field answer. */
export function missingSelectorField(): MissingSelectorFieldRefusal {
  return { ok: false, error: 'missing-field', field: 'selector' };
}
