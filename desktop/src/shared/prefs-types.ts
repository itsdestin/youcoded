// Shapes of the small per-install preference stores both doors serve (saved folders, session defaults, model modes).
import type { ModelChoice } from '../renderer/components/model/ModelPicker';

/** One row of ~/.claude/youcoded-folders.json. */
export interface SavedFolder {
  path: string;
  nickname: string;
  addedAt: number;
  // Local-only; a synced project's lives in the project registry.
  description?: string | null;
  // Set by "Add a project" on a synced project removed from every device's lists, so this computer lists it again (the
  // removed marker is per project, not per device).
  readded?: true;
  // When a session last started here (ms), for ordering by last use. Absent folders sit below the used ones.
  lastUsedAt?: number;
}

/** A row of the new-session folder picker: a saved folder, or a synced project shown beside them. */
export interface PickerFolder extends SavedFolder {
  exists: boolean;
  managed?: true;
  /** This is the person's home folder (where a new install starts), not a project. */
  home?: true;
}

/** ~/.claude/youcoded-defaults.json over the built-in defaults. */
export interface SessionDefaults {
  skipPermissions: boolean;
  model: string;
  projectFolder: string;
  // One default across every provider. Optional: older installs have only `model`, the fallback, kept in step on a Claude pick.
  startModel?: ModelChoice;
  startModelLabel?: { provider: string; model: string };
  /** The permission-override block; merged key by key on every save. */
  permissionOverrides?: Record<string, unknown>;
}

/** ~/.claude/youcoded-model-modes.json: the /fast and /effort state. */
/** A damaged saved file the app replaced: Claude Code's settings, or one of YouCoded's own by file name. */
export type DamagedFileNotice = { backupPath: string } | { file: string; copyPath: string };

export interface ModelModes {
  fast: boolean;
  effort: string;
}
