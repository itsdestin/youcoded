// Bundled plugins are marketplace plugins that ship with YouCoded and cannot be uninstalled through the UI; a
// missing one is reinstalled silently on launch. This is the only copy of the list (Android runs this backend);
// if you change it, also update docs/PITFALLS.md.

export const PAGES_PLUGIN_ID = 'wecoded-pages-plugin';

export const BUNDLED_PLUGIN_IDS = [
  'wecoded-themes-plugin',
  'wecoded-marketplace-publisher',
  'youcoded-chatsearch',
  // YouCoded Pages: the /page-builder skill behind Make a page and Edit in chat.
  'wecoded-pages-plugin',
] as const;

/** The built-ins for this device. WHY no page builder on an iPhone: Pages are not offered there (App Store rule), so
 *  neither its screens nor its chats' models get a way to build one. `os` is the phone backend's hostOs(). */
export function bundledPluginIdsFor(os: 'android' | 'ios' | null): string[] {
  return BUNDLED_PLUGIN_IDS.filter((id) => !(os === 'ios' && id === PAGES_PLUGIN_ID));
}

export const BUNDLED_REASON =
  'Bundled with YouCoded — required for theme customization, publishing, conversation search, and building pages.';

export function isBundledPlugin(id: string): boolean {
  return (BUNDLED_PLUGIN_IDS as readonly string[]).includes(id);
}

/** The skills and commands the built-ins bring, by the name typed after "/". */
const BUNDLED_SKILLS: Record<string, string> = {
  'theme-builder': 'wecoded-themes-plugin',
  'marketplace-publisher': 'wecoded-marketplace-publisher',
  'publish-to-marketplace': 'wecoded-marketplace-publisher',
  chatsearch: 'youcoded-chatsearch',
  'page-builder': PAGES_PLUGIN_ID,
};

/** `name` or `plugin:name` of a built-in's skill: one that is missing has not been downloaded yet. */
export function isBundledSkill(typed: string): boolean {
  const [first, second] = typed.split(':');
  const name = second ?? first;
  return Object.hasOwn(BUNDLED_SKILLS, name) && (second === undefined || BUNDLED_SKILLS[name] === first);
}
