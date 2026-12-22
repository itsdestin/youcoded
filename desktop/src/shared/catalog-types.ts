// What a catalog row carries so a listing can be judged BEFORE install. All under `SkillEntry.catalog`, optional
// so a registry without these fields keeps loading.
// "Who made it" (origin) and "what it does / was it checked" (capabilities + scan) stay separate on purpose: one
// merged score would hide the reason, which is what a non-technical user needs.

/** The browsable kinds of installable thing. Themes are a separate registry; commands and hooks only exist
 *  inside a plugin bundle. */
export type CatalogItemType = 'plugin' | 'skill' | 'specialist' | 'tool' | 'prompt';

export const CATALOG_ITEM_TYPES: readonly CatalogItemType[] = ['plugin', 'skill', 'specialist', 'tool', 'prompt'];

/** User-facing words (no jargon in menus): "Connection" = MCP server, "Specialist" = agent definition. */
export const CATALOG_TYPE_LABEL: Record<CatalogItemType, { one: string; many: string }> = {
  plugin: { one: 'Plugin', many: 'Plugins' },
  skill: { one: 'Skill', many: 'Skills' },
  specialist: { one: 'Specialist', many: 'Specialists' },
  tool: { one: 'Connection', many: 'Connections' },
  prompt: { one: 'Prompt', many: 'Prompts' },
};

/** Who published it. `youcoded` = shipped by us; `verified` = the publisher
 *  proved they own the name (MCP registry namespace / GitHub org match);
 *  `community` = anyone else. Mirrored-from is a source line, not a tier. */
export type OriginTier = 'youcoded' | 'verified' | 'community';

/** Result of the automated check on THIS version. `unchecked` is the honest
 *  default for freshly mirrored items — shown grey, never red. */
export type ScanStatus = 'checked' | 'caution' | 'unchecked';

/** What the item can do once installed, computed from its files (hooks,
 *  scripts, MCP config, declared secrets) — never self-declared by the author. */
export type CapabilityKind =
  | 'shell'    // runs commands on this computer
  | 'network'  // talks to a named host
  | 'secret'   // needs a token / API key
  | 'files'    // reads or writes files outside its own folder
  | 'auto'     // runs on its own (hooks) rather than when asked
  | 'adds';    // what it adds: "3 commands, 1 hook"

export interface Capability {
  kind: CapabilityKind;
  /** Plain-words line, e.g. "Runs commands on your computer". */
  label: string;
  /** Optional specifics, e.g. "api.github.com" or "GITHUB_TOKEN". */
  detail?: string;
}

/** Kinds worth a glyph on the card itself so they can be spotted while
 *  scrolling; `adds` and `files` only show on the detail page. */
export const RISKY_CAPABILITY_KINDS: readonly CapabilityKind[] = ['shell', 'network', 'secret', 'auto'];

export interface CatalogMeta {
  itemType: CatalogItemType;
  /** Set when this row is a member of a bundle (a skill inside a plugin).
   *  Grouped views hide members; type-filtered views and search show them. */
  partOf?: { id: string; displayName: string };
  origin: { tier: OriginTier; mirroredFrom?: string };
  /** `rules` = the scan rule-set version behind this verdict. Never rendered: the ingest reads it back
   *  (`/admin/catalog/shas`) so an improved scanner re-scans on the next run. */
  scan: { status: ScanStatus; checkedAt?: string; findings?: string[]; rules?: string };
  capabilities: Capability[];
  /** SPDX id, e.g. "MIT". Absent = unknown / all rights reserved. */
  license?: string;
  /** The exact upstream commit this listing was taken from (pinned). */
  sourceCommit?: string;
  // Git tree hash of the listing's own folder at sourceCommit; absent from older servers.
  sourceTree?: string;
  /** The listing's id in its upstream registry (reverse-DNS MCP name, Docker
   *  slug, …) — shown in the detail footer, used by the ingest to dedupe. */
  upstreamId?: string;
  /** GitHub stars at ingest time, where the source reports them (Docker's
   *  `metadata.githubStars`, our own repo lookups). Display and future ranking
   *  only — nothing hides a listing based on it. */
  stars?: number;
}

/** Type of an entry, defaulting to `plugin` for pre-overhaul registry rows. */
export function catalogType(meta: CatalogMeta | undefined): CatalogItemType {
  return meta?.itemType ?? 'plugin';
}

/** Can the app's installer take this row? True for plugins cloned from git (`local` / `url` / `git-subdir`) and
 *  for prompts whose text travels in the row. False for `mcp-registry` and `file` rows, which the installer
 *  rejects with "Unknown source type"; those show "Open source" instead. */
export function isInstallableSource(entry: { type?: string; sourceType?: string; prompt?: string }): boolean {
  if (entry.type === 'prompt') return typeof entry.prompt === 'string' && entry.prompt.trim().length > 0;
  return entry.sourceType === 'local' || entry.sourceType === 'url' || entry.sourceType === 'git-subdir';
}
