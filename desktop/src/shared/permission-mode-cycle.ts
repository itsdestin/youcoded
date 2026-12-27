import type { PermissionMode } from './types';

/**
 * The next mode when Claude Code's mode key (Shift+Tab) is pressed once. ONE function for the window that types the key and for the
 * computer that is told to type it by a watching device, so both name the same next mode.
 *
 * WHY shared (Mesh test rig): a mode step asked for from a watching device moved Claude Code's real mode to "normal" and the watcher's
 * chip said NORMAL, but the computer running the chat went on saying AUTO. Claude Code draws no footer for its plain mode, so the footer
 * reader (session-live.ts) has nothing to read; the computer has to name the step itself, with the same rule the window uses.
 * 'auto' is plan-gated: only in the cycle on Opus 4.7 1M (`canAuto`); 'bypass' only when the session was started with Skip permissions.
 */
export function nextPermissionMode(current: PermissionMode | 'unknown', opts: { canAuto: boolean; canBypass: boolean }): PermissionMode {
  const cycle: PermissionMode[] = ['normal', 'auto-accept', 'plan', ...(opts.canAuto ? ['auto' as PermissionMode] : []), ...(opts.canBypass ? ['bypass' as PermissionMode] : [])];
  // 'unknown' (or a mode not in this cycle) gives -1, which wraps to the first entry: cycling from an unknown state starts fresh.
  return cycle[(cycle.indexOf(current as PermissionMode) + 1) % cycle.length];
}
