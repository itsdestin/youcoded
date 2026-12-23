// Turns a raw space-sync error into a plain summary for the Sync card (raw text stays behind "Show details").
// Unknown stays unknown: never invent a cause.

export interface SpaceSyncErrorSummary {
  /** A leftover git lock from an interrupted write; reapStaleLocks clears it. */
  interrupted: boolean;
  summary: string;
}

// Specific phrases, so unrelated errors are not called self-healing.
const INTERRUPTED_MARKERS = [
  'index.lock',
  'unable to create',      // index or ref locks
  'another git process',   // git's follow-on line
  'could not complete',
];

export function summarizeSpaceSyncError(raw: string | null | undefined, errorCode?: string): SpaceSyncErrorSummary {
  // 'github-auth' messages are already plain language: pass through. Gate on the code, never the prose.
  if (errorCode === 'github-auth' && raw) {
    return { interrupted: false, summary: raw };
  }
  // Corruption codes: repair runs once per app launch (engine.ts healedSpaces), so "will keep retrying" would be
  // false; restarting is the remedy. repair() writes only under .youcoded/.
  if (errorCode === 'repo-corrupt') {
    return {
      interrupted: false,
      summary:
        'Sync’s internal records got damaged — usually from a crash or power loss. ' +
        'Your files are safe. Restart the app and sync will repair itself automatically.',
    };
  }
  if (errorCode === 'repo-repair-failed') {
    // Repair already failed this launch: never claim a retry will fix it.
    return {
      interrupted: false,
      summary:
        'Sync’s internal records got damaged, and the automatic repair couldn’t finish. ' +
        'Your files are safe. Restarting the app will try the repair again; if it keeps ' +
        'failing, report it from Settings → Help & feedback.',
    };
  }
  const text = (raw ?? '').toLowerCase();
  const interrupted = INTERRUPTED_MARKERS.some((m) => text.includes(m));

  if (interrupted) {
    return {
      interrupted: true,
      summary:
        'A previous sync was interrupted before it finished. It’s being cleaned up ' +
        'automatically and usually clears on its own within a few minutes.',
    };
  }

  return {
    interrupted: false,
    summary:
      'Sync hit an unexpected problem. It will keep trying automatically; if it ' +
      'keeps failing, report it from Settings → Help & feedback.',
  };
}
