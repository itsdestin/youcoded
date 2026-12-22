// Remembered "Always allow" rules, per project slug, in ~/.youcoded/permissions.json. All writes go
// through NativeHome.mutateJson (file lock: dev and built app share this dir).
// nativeStoreSlug is frozen, not Claude Code's: re-keying would drop every remembered rule.
import { nativeStoreSlug } from '../slug-encoding';
import type { NativeHome } from '../native-home';
import { normalizeRule, sameRule, isCrossProjectRule, CROSS_PROJECT_SLUG } from '../../shared/permission-types';
import type { StoredProject, StoredRule } from '../../shared/permission-types';

const FILE = 'permissions.json';
// `cwd` and `grantedAt` are provenance for the management UI; the engine never reads them.
type PermEntry = { cwd?: string; rules: StoredRule[] };
// v2 adds `specialist` on rules; v1 files are valid as-is and every write stamps v:2.
type PermFile = { v: 1 | 2; projects: Record<string, PermEntry> };
const EMPTY: PermFile = { v: 2, projects: {} };

// Slug collisions: distinct paths can theoretically share rules (frozen convention; do not re-point
// at the Claude Code mirror). Rules accumulate without cap until pruned in the UI.

export class PermissionStore {
  constructor(private home: NativeHome) {}

  /** Rules applying at `cwd`: the cross-project bucket plus the project's own (isCrossProjectRule
   * decides the bucket). */
  async rulesFor(cwd: string): Promise<StoredRule[]> {
    const data = (this.home.readJson(FILE) as PermFile | null) ?? EMPTY;
    // Tolerate a wrong-shape file. normalizeRule: an old rule without `match` would otherwise be a
    // glob, turning "always allow this exact command" into a wildcard grant.
    return [
      ...(data.projects?.[CROSS_PROJECT_SLUG]?.rules ?? []),
      ...(data.projects?.[nativeStoreSlug(cwd)]?.rules ?? []),
    ].map(normalizeRule);
  }

  // Deduped. A cross-project rule goes in the reserved bucket, not under `cwd`.
  async remember(cwd: string, rule: StoredRule): Promise<void> {
    // The rule's own subject decides the bucket, so disk and bucket cannot disagree.
    const crossProject = isCrossProjectRule(rule);
    const slug = crossProject ? CROSS_PROJECT_SLUG : nativeStoreSlug(cwd);
    // Under the file lock, never a bare write.
    await this.home.mutateJson(FILE, (cur) => {
      const data = (cur as PermFile | null) ?? EMPTY;
      // A wrong-shape file rebuilds instead of throwing.
      const rules = data.projects?.[slug]?.rules ?? [];
      // Identity includes `specialist`, or a specialist grant would merge with a root one and leak
      // scope. grantedAt is excluded, so re-approving keeps the original date.
      const dup = rules.some((r) => sameRule(r, rule));
      if (!dup) rules.push({ ...rule, grantedAt: new Date().toISOString() });
      // Spread the entry to keep the recorded cwd (not recoverable from the slug). The cross-project
      // bucket is not a folder and records none.
      const entry = { ...(data.projects?.[slug] ?? {}), ...(crossProject ? {} : { cwd }), rules };
      return { ...data, v: 2, projects: { ...data.projects, [slug]: entry } };
    });
  }

  async list(): Promise<StoredProject[]> {
    const data = (this.home.readJson(FILE) as PermFile | null) ?? EMPTY;
    const projects = data.projects;
    // Object.entries(null) throws on a hand-edited file.
    if (!projects || typeof projects !== 'object') return [];
    return Object.entries(projects).map(([slug, entry]) => ({
      slug,
      // Absent, not undefined: the UI says it was never recorded rather than guess from the slug.
      ...(entry?.cwd !== undefined ? { cwd: entry.cwd } : {}),
      // Normalized: the UI must show what the engine evaluates, and round-trips into remove().
      rules: (entry?.rules ?? []).map(normalizeRule),
    }));
  }

  /**
   * Delete one rule, keyed by slug (the slug is lossy, so there is no cwd for legacy entries).
   * Returns whether anything matched. DISK ONLY: callers must use NativeSessionHost.revokeRule so a
   * running session's copy is dropped too.
   */
  async remove(slug: string, rule: StoredRule): Promise<boolean> {
    let hit = false;
    await this.home.mutateJson(FILE, (cur) => {
      const data = (cur as PermFile | null) ?? EMPTY;
      const entry = data.projects?.[slug];
      const rules = entry?.rules;
      // Nothing to remove: still write a well-shaped v2 file.
      if (!entry || !Array.isArray(rules)) return data.projects ? { ...data, v: 2 } : EMPTY;
      // Same identity as remember(): revoking one must not remove another specialist's rule.
      const kept = rules.filter((r) => {
        // sameRule normalizes both sides: without it pre-`match` rules would silently never be removed.
        const match = sameRule(r, rule);
        if (match) hit = true;
        return !match;
      });
      return { ...data, v: 2, projects: { ...data.projects, [slug]: { ...entry, rules: kept } } };
    });
    return hit;
  }

  async removeProject(slug: string): Promise<boolean> {
    let hit = false;
    await this.home.mutateJson(FILE, (cur) => {
      const data = (cur as PermFile | null) ?? EMPTY;
      const projects = data.projects;
      if (!projects || typeof projects !== 'object' || !(slug in projects)) {
        return projects ? { ...data, v: 2 } : EMPTY;
      }
      hit = true;
      // Omit rather than `delete`: never mutate mutateJson's input.
      const { [slug]: _dropped, ...rest } = projects;
      return { ...data, v: 2, projects: rest };
    });
    return hit;
  }
}
