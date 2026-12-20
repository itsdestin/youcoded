// The notice before this computer's first Antigravity chat, and what Settings needs to know about YouCoded's plugin for Antigravity.
// Main decides and remembers (main/agy/reporter-plugin.ts); every screen draws the same words from here.

export interface AgyNotice {
  /** Nobody has accepted it on this computer yet: no Antigravity chat starts or reopens before that. */
  needed: boolean;
  /** YouCoded adds its plugin on this computer, so the notice names it (every desktop system since Windows was switched on). */
  plugin: boolean;
}

/** Google's own page of terms, linked wherever the words below are shown. */
export const AGY_TERMS_PAGE = 'https://antigravity.google/terms';

export const AGY_NOTICE_TITLE = 'About Antigravity chats';

/**
 * The notice, one sentence or two per paragraph. `plugin` undefined = the computer has not said yet: then the plugin is named. WHY "may read them": Google's Antigravity terms (read 2026-12-16) say "Google employees and
 * contractors may access, view, review and use Interactions". "People working for Google" covers both. Check the terms again before changing it.
 */
export function agyNoticeWords(plugin: boolean | undefined): string[] {
  return [
    "Antigravity chats go to Google, under Google's terms. People working for Google may read them.",
    // WHY (Destin, after-walkthrough Q-notice-line = "add"): Google's own advice in the same terms (read 2026-12-18): "Please don't submit
    // confidential information or any data you wouldn't want a reviewer to see". Plain words, same meaning.
    "Don't share anything confidential, or anything you wouldn't want a reviewer to see.",
    ...(plugin !== false ? ['YouCoded adds a small plugin to Antigravity that reports progress back to YouCoded.'] : []),
  ];
}

/** Installing Antigravity (main/agy/install.ts). `error` = the installer's own words. `notice: 'required'` = the first-use notice must be
 *  accepted first (installing accepts Google's terms); `plugin` = its words name the plugin. */
export interface AgyInstallResult { success: boolean; error?: string; notice?: 'required'; plugin?: boolean }

/** `installed` / `enabled` are null when Antigravity could not be asked: "unknown" must not read as "not installed". */
export interface AgyReporterStatus {
  accepted: boolean; installed: boolean | null; enabled: boolean | null; /** YouCoded adds none on this computer. Never set while reporter-plugin.ts INSTALL_ON_WINDOWS is on (every desktop); a too-old Antigravity is `oldAntigravity`, not this. Kept for that switch. */ notHere?: true;
  /** The last check found this Antigravity version, too old for the plugin (needs AGY_PLUGIN_OLDEST), and it could not be updated from here. */
  oldAntigravity?: string;
  /** With oldAntigravity: the person switched Antigravity's own updates off (AGY_CLI_DISABLE_AUTO_UPDATE), so no update will come by itself. */
  updatesOff?: true;
}
/** The oldest Antigravity the plugin works with (main/agy/reporter-plugin.ts OLDEST_AGY). */
export const AGY_PLUGIN_OLDEST = '1.5.30';
/** `detail` is what went wrong in Antigravity's own words, or ours when it never ran. */
export type AgyReporterResult = { ok: true } | { ok: false; reason: 'not-accepted' | 'not-on-windows' | 'old-antigravity' | 'failed'; detail?: string };
