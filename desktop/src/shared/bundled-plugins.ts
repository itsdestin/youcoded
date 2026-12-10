// Bundled plugins are marketplace plugins that ship with YouCoded and cannot
// be uninstalled through the UI. On every launch, if a bundled plugin is
// missing from ~/.claude/plugins/installed_plugins.json, the app reinstalls
// it silently.
//
// This is the only copy of the list: Android runs this same backend, so there
// is no Kotlin twin to keep in sync. If you change the list, also update docs/PITFALLS.md.

export const BUNDLED_PLUGIN_IDS = [
  'wecoded-themes-plugin',
  'wecoded-marketplace-publisher',
  'youcoded-chatsearch',
  // YouCoded Pages (Phase 1, 2026-09-17): the /page-builder skill behind Make a page and
  // Edit in chat. Bundled so a page can be built without a marketplace visit.
  'wecoded-pages-plugin',
] as const;

export const BUNDLED_REASON =
  'Bundled with YouCoded — required for theme customization, publishing, conversation search, and building pages.';

export function isBundledPlugin(id: string): boolean {
  return (BUNDLED_PLUGIN_IDS as readonly string[]).includes(id);
}
