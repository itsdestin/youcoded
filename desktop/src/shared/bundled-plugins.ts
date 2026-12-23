// Bundled plugins are marketplace plugins that ship with YouCoded and cannot be uninstalled through the UI; a
// missing one is reinstalled silently on launch. This is the only copy of the list (Android runs this backend);
// if you change it, also update docs/PITFALLS.md.

export const BUNDLED_PLUGIN_IDS = [
  'wecoded-themes-plugin',
  'wecoded-marketplace-publisher',
  'youcoded-chatsearch',
  // YouCoded Pages: the /page-builder skill behind Make a page and Edit in chat.
  'wecoded-pages-plugin',
] as const;

export const BUNDLED_REASON =
  'Bundled with YouCoded — required for theme customization, publishing, conversation search, and building pages.';

export function isBundledPlugin(id: string): boolean {
  return (BUNDLED_PLUGIN_IDS as readonly string[]).includes(id);
}
