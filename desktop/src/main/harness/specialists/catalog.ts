// Reads the specialist-definition folders (personal, Claude Code user and project)
// and hands out a merged roster per cwd. Re-checked before every root turn, so no
// file watchers. Staleness is a per-FILE name:mtime:size fingerprint (a directory
// mtime does not change when a file is edited); Settings Refresh re-reads regardless.
// Cached cwds are never dropped: several conversations share one.
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { NativeHome } from '../../native-home';
import {
  loadClaudeCodeDefinition,
  isUntouchedStarter,
  loadPersonalDefinition,
  STARTER_FILE_CONTENTS,
  STARTER_FILE_NAME,
  type DefinitionLoad,
} from './definition-files';
import { listSpecialists, type SpecialistDefinition, type SpecialistRoster } from './registry';
import { MAX_OFFERED_SPECIALISTS } from './limits';
// The one CatalogSnapshot -> SpecialistsListResult mapping, shared by the Electron
// handler and the remote-server case.
import type { SpecialistsListResult } from '../../../shared/types';

type SpecialistSource = 'builtin' | 'personal' | 'claude-code'; // claude-code covers BOTH CC folders; `path` tells them apart

export interface CatalogEntry {
  definition: SpecialistDefinition;
  source: SpecialistSource; // === definition.source
  path?: string;
  warnings: string[];
  offered: boolean;
  fullDescription?: string;
}

// A parse failure or id collision: listed in Settings, never offered.
export interface SkippedFile {
  path: string;
  source: 'personal' | 'claude-code';
  error: string;
}

export interface CatalogSnapshot {
  entries: CatalogEntry[];
  skipped: SkippedFile[];
  folders: { personal: string; claudeUser: string; project?: string };
}

export interface SpecialistCatalogOpts {
  home?: NativeHome; // absent → no personal source (host tests)
  claudeUserDir?: string | null; // default ~/.claude/agents; null → off
}

// Loaded, before `offered` is decided (that needs every source at once).
export type RawEntry = Omit<CatalogEntry, 'offered'>;

interface SourceState {
  entries: RawEntry[];
  skipped: SkippedFile[];
  // undefined = never read; it never equals a fingerprint, so first use loads.
  fingerprint: string | undefined;
}

function emptySourceState(): SourceState {
  return { entries: [], skipped: [], fingerprint: undefined };
}

// Plain-English "who already has this id" phrase for the collision error,
// keyed by the source that WON the id first.
const WHERE_TAKEN: Record<SpecialistSource, string> = {
  builtin: 'a built-in specialist',
  personal: 'a file in your specialists folder',
  'claude-code': 'another Claude Code agent file',
};

/**
* Pure collision + cap resolution over entries in load order (built-ins, personal,
* CC user, CC project). The FIRST id wins, never shadowing: a cloned repo's
* worker.md must not silently replace the built-in Worker, and a user's own files
* must not lose to a repo.
*/
export function resolveOffered(
  builtins: SpecialistDefinition[],
  personal: RawEntry[],
  claudeUser: RawEntry[],
  project: RawEntry[],
): { entries: CatalogEntry[]; skipped: SkippedFile[] } {
  const entries: CatalogEntry[] = [];
  const skipped: SkippedFile[] = [];
  const takenBy = new Map<string, SpecialistSource>();

  for (const def of builtins) {
    takenBy.set(def.id, 'builtin');
    entries.push({ definition: def, source: 'builtin', warnings: [], offered: true });
  }

  const addGroup = (raw: RawEntry[], skippedSource: 'personal' | 'claude-code') => {
    for (const r of raw) {
      const id = r.definition.id;
      const heldBy = takenBy.get(id);
      if (heldBy !== undefined) {
        skipped.push({
          path: r.path ?? '',
          source: skippedSource,
          error: `"${id}" is already the name of ${WHERE_TAKEN[heldBy]} — rename this file's name/id`,
        });
        continue;
      }
      takenBy.set(id, r.source);
      entries.push({ ...r, offered: false }); // cap decided in the pass below, once every source is in
    }
  };
  addGroup(personal, 'personal');
  addGroup(claudeUser, 'claude-code');
  addGroup(project, 'claude-code');

  // The first MAX_OFFERED_SPECIALISTS non-built-ins are offered; the rest are listed
  // with a warning, never silently cut.
  let offeredCount = 0;
  for (const e of entries) {
    if (e.source === 'builtin') continue; // built-ins are always offered, don't count toward the cap
    if (offeredCount < MAX_OFFERED_SPECIALISTS) {
      e.offered = true;
      offeredCount++;
    } else {
      e.warnings = [
        ...e.warnings,
        `not offered to the assistant — more than ${MAX_OFFERED_SPECIALISTS} specialists are defined for this folder; remove or move some`,
      ];
    }
  }

  return { entries, skipped };
}

// See the file header. A missing or unreadable folder is ''.
function fingerprintDir(dir: string): string {
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return '';
  }
  const mdFiles = names.filter((n) => n.endsWith('.md')).sort();
  const parts: string[] = [];
  for (const name of mdFiles) {
    try {
      const st = fs.statSync(path.join(dir, name));
      parts.push(`${name}:${st.mtimeMs}:${st.size}`);
    } catch {
      // Deleted between readdir and stat: the marker still changes the fingerprint.
      parts.push(`${name}:gone`);
    }
  }
  return parts.join('|');
}

// Parses every .md in `dir`. Read errors become a SkippedFile with the real
// message; a missing folder is just empty.
function loadFolder(
  dir: string,
  source: 'personal' | 'claude-code',
  loader: (filePath: string, raw: string) => DefinitionLoad,
): { entries: RawEntry[]; skipped: SkippedFile[] } {
  const entries: RawEntry[] = [];
  const skipped: SkippedFile[] = [];
  let names: string[];
  try {
    names = fs.readdirSync(dir);
  } catch {
    return { entries, skipped };
  }
  const files = names.filter((n) => n.endsWith('.md')).sort();
  for (const name of files) {
    const filePath = path.join(dir, name);
    let raw: string;
    try {
      raw = fs.readFileSync(filePath, 'utf8');
    } catch (e: any) {
      skipped.push({ path: filePath, source, error: e?.message ?? String(e) });
      continue;
    }
    if (source === 'personal' && isUntouchedStarter(raw)) continue;
    const result = loader(filePath, raw);
    if (!result.ok) {
      skipped.push({ path: filePath, source, error: result.error });
      continue;
    }
    entries.push({
      definition: result.value.definition,
      source,
      path: filePath,
      warnings: result.value.warnings,
      fullDescription: result.value.fullDescription,
    });
  }
  return { entries, skipped };
}

export class SpecialistCatalog {
  private readonly home?: NativeHome;
  private readonly personalDir: string;
  private readonly claudeUserDir: string | null;

  // Personal and CC user folders are shared across cwds; the project folder is per cwd.
  private globals: { personal: SourceState; claudeUser: SourceState } = {
    personal: emptySourceState(),
    claudeUser: emptySourceState(),
  };
  private projects = new Map<string, SourceState>();

  constructor(opts?: SpecialistCatalogOpts) {
    this.home = opts?.home;
    // Shown in Settings even when this instance does not read it.
    this.personalDir = path.join(this.home?.root ?? path.join(os.homedir(), '.youcoded'), 'specialists');
    this.claudeUserDir =
      opts?.claudeUserDir === null ? null : (opts?.claudeUserDir ?? path.join(os.homedir(), '.claude', 'agents'));
  }

  private refreshPersonal(): boolean {
    if (!this.home) return false; // no personal source configured (host tests)
    const fp = fingerprintDir(this.personalDir);
    if (fp === this.globals.personal.fingerprint) return false;
    const { entries, skipped } = loadFolder(this.personalDir, 'personal', loadPersonalDefinition);
    this.globals.personal = { entries, skipped, fingerprint: fp };
    return true;
  }

  private refreshClaudeUser(): boolean {
    if (this.claudeUserDir === null) return false;
    const dir = this.claudeUserDir;
    const fp = fingerprintDir(dir);
    if (fp === this.globals.claudeUser.fingerprint) return false;
    // The user's own folder, so a grant may travel across projects.
    const { entries, skipped } = loadFolder(dir, 'claude-code',
      (f, raw) => loadClaudeCodeDefinition(f, raw, 'user'));
    this.globals.claudeUser = { entries, skipped, fingerprint: fp };
    return true;
  }

  private refreshProject(cwd: string): boolean {
    const dir = path.join(cwd, '.claude', 'agents');
    const fp = fingerprintDir(dir); // read-only — NEVER mkdir's inside a user's repo
    const existing = this.projects.get(cwd);
    if (existing && existing.fingerprint === fp) return false;
    // <cwd>/.claude/agents ships inside a repo the user may not have written, and ids
    // collide across repos, so grants here stay pinned to this work dir.
    const { entries, skipped } = loadFolder(dir, 'claude-code',
      (f, raw) => loadClaudeCodeDefinition(f, raw, 'project'));
    this.projects.set(cwd, { entries, skipped, fingerprint: fp });
    return true;
  }

  /**
  * Re-reads any source that changed or was never read; true if the roster changed.
  * Called on create/resume and before every root turn. Without `cwd` only the two
  * global sources are read.
  */
  async ensureFresh(cwd?: string): Promise<boolean> {
    // Check every source: `||` between the calls would short-circuit.
    const personalChanged = this.refreshPersonal();
    const claudeUserChanged = this.refreshClaudeUser();
    const projectChanged = cwd !== undefined ? this.refreshProject(cwd) : false;
    return personalChanged || claudeUserChanged || projectChanged;
  }

  /** Unconditional re-read of all three sources (Settings Refresh / specialists:list). */
  async reload(cwd?: string): Promise<void> {
    this.globals.personal = emptySourceState();
    this.globals.claudeUser = emptySourceState();
    if (cwd !== undefined) this.projects.delete(cwd);
    await this.ensureFresh(cwd); // one read path — reload is just "forget, then ensureFresh"
  }

  private computeResolved(cwd?: string): { entries: CatalogEntry[]; skipped: SkippedFile[] } {
    const project = cwd !== undefined ? this.projects.get(cwd) : undefined;
    const { entries, skipped: collisionSkipped } = resolveOffered(
      listSpecialists(),
      this.globals.personal.entries,
      this.globals.claudeUser.entries,
      project?.entries ?? [],
    );
    return {
      entries,
      skipped: [
        ...this.globals.personal.skipped,
        ...this.globals.claudeUser.skipped,
        ...(project?.skipped ?? []),
        ...collisionSkipped,
      ],
    };
  }

  /**
  * SYNC: reads the in-memory arrays at call time, not a copy taken here. Call
  * ensureFresh(cwd) at least once first.
  */
  roster(cwd: string): SpecialistRoster {
    return {
      list: () => this.computeResolved(cwd).entries.filter((e) => e.offered).map((e) => e.definition),
      resolve: (id: string) => {
        const found = this.computeResolved(cwd).entries.find((e) => e.offered && e.definition.id === id);
        return found?.definition;
      },
    };
  }

  /** For specialists:list — every entry (offered or not) and every skipped file, plus the three folder paths. */
  snapshot(cwd?: string): CatalogSnapshot {
    const { entries, skipped } = this.computeResolved(cwd);
    return {
      entries,
      skipped,
      folders: {
        personal: this.personalDir,
        claudeUser: this.claudeUserDir ?? '',
        project: cwd !== undefined ? path.join(cwd, '.claude', 'agents') : undefined,
      },
    };
  }

  /** Creates the personal folder with the starter file the first time only, then re-reads the personal source. */
  async ensurePersonalFolder(): Promise<void> {
    if (!this.home) return; // no personal source configured (host tests) — nothing to create
    // Keyed on the FOLDER: keyed on the file, a deleted example came back on the next visit to Settings.
    const created = await fs.promises.mkdir(this.personalDir, { recursive: true });
    if (created !== undefined) {
      await this.home.ensureTextFile(path.join('specialists', STARTER_FILE_NAME), STARTER_FILE_CONTENTS);
    }
    // Re-read even if the folder already existed, so callers see current contents.
    this.globals.personal = emptySourceState();
    this.refreshPersonal();
  }
}

export function toListResult(snapshot: CatalogSnapshot): SpecialistsListResult {
  return {
    definitions: snapshot.entries.map((e) => ({
      id: e.definition.id,
      displayName: e.definition.displayName,
      description: e.definition.description,
      charter: e.definition.charter,
      allowedTools: e.definition.allowedTools,
      modelPreference: e.definition.modelPreference,
      source: e.source,
      // From the definition, not re-derived from `path`: one authority for grant width.
      grantScope: e.definition.grantScope,
      path: e.path,
      warnings: e.warnings,
      offered: e.offered,
      // A built-in's own `description` is written for the assistant; Settings shows the plain line.
      fullDescription: e.fullDescription ?? e.definition.plainDescription,
    })),
    skipped: snapshot.skipped,
    folders: snapshot.folders,
  };
}
