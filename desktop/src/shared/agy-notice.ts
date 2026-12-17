// The notice before this computer's first Antigravity chat, and what Settings needs to know about YouCoded's plugin for Antigravity.
// Main decides and remembers (main/agy/reporter-plugin.ts); every screen draws the same words from here.

export interface AgyNotice {
  /** Nobody has accepted it on this computer yet: no Antigravity chat starts or reopens before that. */
  needed: boolean;
  /** YouCoded adds its plugin on this computer (not on Windows), so the notice names it. */
  plugin: boolean;
}

export const AGY_NOTICE_TITLE = 'About Antigravity chats';

/**
 * The notice, one sentence or two per paragraph. WHY "may read them": Google's Antigravity terms (read 2026-12-16) say "Google employees and
 * contractors may access, view, review and use Interactions". "People working for Google" covers both. Check the terms again before changing it.
 */
export function agyNoticeWords(plugin: boolean): string[] {
  return [
    "Antigravity chats go to Google, under Google's terms. People working for Google may read them.",
    ...(plugin ? ['YouCoded adds a small plugin to Antigravity that reports progress back to YouCoded.'] : []),
  ];
}

/** `installed` / `enabled` are null when Antigravity could not be asked: "unknown" must not read as "not installed". */
export interface AgyReporterStatus { accepted: boolean; installed: boolean | null; enabled: boolean | null }
/** `detail` is what went wrong in Antigravity's own words, or ours when it never ran. */
export type AgyReporterResult = { ok: true } | { ok: false; reason: 'not-accepted' | 'not-on-windows' | 'old-antigravity' | 'failed'; detail?: string };
