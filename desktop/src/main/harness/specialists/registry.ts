// Lookup surface for specialist definitions: by id, plus an enumeration.
import { BUILTIN_SPECIALISTS } from './builtins';

export interface SpecialistDefinition {
  id: string;                       // 'explorer' | 'worker' | 'reviewer' | 'researcher' | future file-based ids
  displayName: string;              // "Explorer"
  description: string;              // one-line, model-facing (Task tool enum docs)
  plainDescription?: string;        // built-ins: the line a person reads in Settings
  systemPrompt: string;             // definition body
  allowedTools: string[];           // native tool names; NEVER includes 'Task' (depth-by-omission)
  charter: 'read-only' | 'read-write';  // renders on the launch card; drives permission cap
  // Names a user-designated tier; the app never judges price or strength itself.
  modelPreference?: 'parent' | 'budget' | 'frontier';
  reportBudgetTokens: number;       // static half of the headroom-aware cap
  // A file-defined specialist's grant subject is scoped to its file, whose contents
  // can change without re-approval.
  source: 'builtin' | 'personal' | 'claude-code';
  // WHERE the defining file lives, which decides how wide an "Always allow" may be.
  // Passed in by the catalog, never inferred from `path` (a wrong guess widens a grant):
  //   'builtin' -> stable id    'user' -> every project    'project' -> that project only
  // NOT bash-grant-shapes' `GrantScope` (a Bash grant's width): do not merge them.
  grantScope: 'builtin' | 'user' | 'project';
  // SECURITY: hash of the definition file's bytes (absent for built-ins), part of the
  // permission subject, so widening the file invalidates a standing grant.
  fingerprint?: string;
}

const BY_ID = new Map<string, SpecialistDefinition>(BUILTIN_SPECIALISTS.map((d) => [d.id, d]));

export function resolveSpecialist(id: string): SpecialistDefinition | undefined {
  return BY_ID.get(id);
}

export function listSpecialists(): SpecialistDefinition[] {
  return BUILTIN_SPECIALISTS;
}

// What SpecialistCatalog.roster(cwd) returns; BUILTIN_ROSTER is the no-files case.
export interface SpecialistRoster {
  list(): SpecialistDefinition[];
  resolve(id: string): SpecialistDefinition | undefined;
}

export const BUILTIN_ROSTER: SpecialistRoster = { list: listSpecialists, resolve: resolveSpecialist };

/** The roster as a chat whose assistant has tools switched off sees it: the Task tool must not offer what no
 *  helper of this chat will get. */
export function withoutTools(roster: SpecialistRoster, blocked: ReadonlySet<string>): SpecialistRoster {
  if (!blocked.size) return roster;
  const cut = (s: SpecialistDefinition) => ({ ...s, allowedTools: s.allowedTools.filter((t) => !blocked.has(t)) });
  return {
    list: () => roster.list().map(cut),
    resolve: (id) => { const found = roster.resolve(id); return found && cut(found); },
  };
}
