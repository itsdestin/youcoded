// What the Claude Code install reports while it runs. Shared between main and renderer; keep free of Node/Electron imports.
//
// WHY (Install on Start redesign, 2026-12-09): the official installer prints nothing the app can read while it downloads, so
// the screen could only say "Installing...". The download itself is a file that grows in ~/.claude/downloads, so main watches
// that file and pushes these. Nothing here is ever guessed: a number the app cannot see is null, and the screen then shows an
// unmoving-number-free bar instead of inventing one.
export interface ClaudeInstallProgress {
  /** True from the moment an install starts until it ends (either way). A false frame tells every screen to forget the rest. */
  running: boolean;
  /** Bytes of the download seen on disk so far, or null when no download file has been seen yet. */
  receivedBytes: number | null;
  /** Size the download will reach, from the release's own manifest, or null when that could not be read. */
  totalBytes: number | null;
}

/** The "nothing seen yet" frame (also what a screen holds before the first push). */
export const NO_INSTALL_PROGRESS: ClaudeInstallProgress = { running: false, receivedBytes: null, totalBytes: null };
