import { hasUpdate } from '../../../../shared/update-available';
import { stressRowCount } from '../scenarios';
import {
  MARKETPLACE_PLUGINS,
  MARKETPLACE_THEMES,
  INSTALLED_SKILLS,
  INSTALLED_PACKAGES,
  FEATURED,
} from '../fixtures/marketplace/registry';
import { buildCatalog, buildStressCatalog } from '../fixtures/marketplace/catalog';
import { WORKBENCH_INTEGRATIONS, type WorkbenchIntegration } from '../fixtures/marketplace/integrations';
import type { MockContext } from './context';

// Workbench fake: themes, skills, integrations and the marketplace.

// Community theme packs, vendored so no socket is opened.
// @ts-ignore TS1343 — Vite rewrites import.meta.glob at build time.
const themeRaw = import.meta.glob('../fixtures/themes/*/manifest.json', {
  query: '?raw', import: 'default', eager: true,
}) as Record<string, string>;

// A pack's relative asset paths would become theme-asset:// URIs, which a browser tab cannot load, so swap
// in Vite URLs before the resolver sees them (it passes root-absolute paths through).
// @ts-ignore TS1343 — Vite rewrites import.meta.glob at build time.
const themeAssets = import.meta.glob('../fixtures/themes/*/assets/**/*', {
  query: '?url', import: 'default', eager: true,
}) as Record<string, string>;

const slugOf = (path: string) => path.split('/fixtures/themes/')[1].split('/')[0];

/** `halftone-dimension` -> { 'assets/pattern.svg': '/…/pattern.svg', … } */
const ASSET_URLS: Record<string, Record<string, string>> = {};

for (const [path, url] of Object.entries(themeAssets)) {
  const slug = slugOf(path);
  const rel = path.split(`/fixtures/themes/${slug}/`)[1];
  (ASSET_URLS[slug] ??= {})[rel] = url;
}

/** Walks parsed values, not the raw JSON, so custom_css and nested mascot maps are covered. */
function withResolvedAssets(value: unknown, urls: Record<string, string>): unknown {
  if (typeof value === 'string') {
    // Exact match, then substring for custom_css url() declarations.
    if (urls[value]) return urls[value];
    let out = value;
    for (const [rel, url] of Object.entries(urls)) {
      if (out.includes(rel)) out = out.split(rel).join(url);
    }
    return out;
  }
  if (Array.isArray(value)) return value.map((v) => withResolvedAssets(v, urls));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value).map(([k, v]) => [k, withResolvedAssets(v, urls)]),
    );
  }
  return value;
}

const THEME_FIXTURES: Record<string, string> = Object.fromEntries(
  Object.entries(themeRaw).map(([path, raw]) => {
    const slug = slugOf(path);
    const urls = ASSET_URLS[slug] ?? {};
    try {
      return [slug, JSON.stringify(withResolvedAssets(JSON.parse(raw), urls))];
    } catch {
      // A corrupt manifest should surface as theme-context's warning, not crash the mock.
      return [slug, raw];
    }
  }),
);

export function createMarketMocks(ctx: MockContext) {
  const { studentSwitch, activeScenario } = ctx;
  // The panel lists only favourited themes plus the active one, so seed favourites. Held in the store so
  // starring sticks.
  let favouriteThemes = ['midnight', 'dark', 'creme', 'halftone-dimension', 'meadow-mist'];
  const appearance = {
    getFavoriteThemes: async () => [...favouriteThemes],
    favoriteTheme: async (slug: string, favorited: boolean) => {
      favouriteThemes = favorited
        ? [...new Set([...favouriteThemes, slug])]
        : favouriteThemes.filter((s) => s !== slug);
      return [...favouriteThemes];
    },
    // Appearance lives in localStorage here, so the IPC mirror is a no-op. It only answers the default theme:
    // a new install.
    get: async () => ({ defaultTheme: 'youcoded' }),
    set: async () => true,
    broadcast: () => {},
    // ThemeProvider applies cross-window changes live; the landing page's embed calls this to avoid a reload.
    onSync: (cb: (prefs: unknown) => void) => { appearanceSyncSubs.add(cb); return () => { appearanceSyncSubs.delete(cb); }; },
  };
  const appearanceSyncSubs = new Set<(prefs: unknown) => void>();
  if (typeof window !== 'undefined') {
    (window as any).__workbenchAppearanceSync = (prefs: unknown) => { appearanceSyncSubs.forEach((f) => f(prefs)); return appearanceSyncSubs.size; };
  }
  // `theme` is absent from useIpc.ts, so none of this is compiler-checked; the contract test is the only guard.
  // 
  // `?marketplace=empty` shows the empty states.
  let marketplaceListCalls = 0;
  const marketplaceEmpty = typeof location !== 'undefined'
    && new URLSearchParams(location.search).get('marketplace') === 'empty';
  // Practice states:
  //   ?install=fail   every install fails with a reason
  //   ?install=slow   installs take two minutes ("Installing…")
  //   ?mpUpdate=1     Civic Report and Meadow Mist are older than the listing
  const mpParams = typeof location !== 'undefined' ? new URLSearchParams(location.search) : new URLSearchParams();
  const installMode = mpParams.get('install');
  const mpUpdate = mpParams.get('mpUpdate') === '1';
  const INSTALL_FAILURE = { ok: false as const, error: "Couldn't download it: the source repository did not answer (workbench practice failure)." };
  const installGate = async (): Promise<typeof INSTALL_FAILURE | null> => {
    if (installMode === 'fail') return INSTALL_FAILURE;
    if (installMode === 'slow') await new Promise((r) => setTimeout(r, 120_000));
    return null;
  };
  const theme = {
    list: async () => Object.keys(THEME_FIXTURES),
    readFile: async (slug: string) => THEME_FIXTURES[slug] ?? '{}',
    onReload: (_cb: (slug: string) => void) => () => {},
    // Registry themes with their installed flag. A plain nested object: withCatchAll wraps it, so
    // `theme.marketplace.detail` still resolves.
    marketplace: {
      list: async () => (marketplaceEmpty ? [] : MARKETPLACE_THEMES.map((t) => ({ ...t }))),
      // Only the failure / slow install is hand-written.
      ...(installMode ? { install: async () => (await installGate()) ?? { ok: true } } : {}),
      // ThemeShareSheet's two mount calls: the catch-all's `[]` crashes the dialog at `previewPath.replace`.
      generatePreview: async () => null,
      resolvePublishState: async () => ({ kind: 'draft' }),
    },
  };
  // The four skills calls marketplace-context's fetchAll awaits; the rest stay with the catch-all.
  let skillFavourites: string[] = studentSwitch ? ['civic-report'] : ['civic-report', 'superpowers'];
  // Per-page copies so installs add to them and fixtures stay pristine. Student mode drops developer bundles.
  const DEVELOPER_BUNDLES = ['superpowers', 'wecoded-marketplace-publisher'];
  // The turned-off practice plugin appears only under ?turnedOff=1.
  const turnedOffSwitch = typeof location !== 'undefined' && new URLSearchParams(location.search).get('turnedOff') === '1';
  let installedSkills: Record<string, unknown>[] = INSTALLED_SKILLS
    .filter((s) => !studentSwitch || !DEVELOPER_BUNDLES.includes(s.pluginName))
    .filter((s) => turnedOffSwitch || !('blocked' in s))
    .map((s) => ({ ...s }));
  // `?skillStates=1`: one plain-words skill, one unreadable, and two sharing the name "Review".
  if (typeof location !== 'undefined' && new URLSearchParams(location.search).get('skillStates') === '1') {
    const base = { category: 'work', source: 'plugin', type: 'plugin', visibility: 'published', installedAt: '2026-08-01T12:00:00Z' };
    installedSkills = [
      ...installedSkills.slice(0, 2),
      { ...base, id: 'quick-journal', displayName: 'Quick Journal', description: 'Write a short entry about your day.', prompt: "let's journal" },
      { ...base, id: 'broken-notes', displayName: 'Broken Notes', description: 'Turn rough notes into a tidy summary.', prompt: '/broken-notes', unreadable: true },
      { ...base, id: 'alpha-tools:review', displayName: 'Review', description: 'Read a draft and point out what to fix.', prompt: '/alpha-tools:review', pluginName: 'alpha-tools' },
      { ...base, id: 'beta-tools:review', displayName: 'Review', description: 'Check a pull request before it merges.', prompt: '/beta-tools:review', pluginName: 'beta-tools' },
    ];
  }
  const installedPackages: Record<string, any> = JSON.parse(JSON.stringify(INSTALLED_PACKAGES));
  if (!turnedOffSwitch) delete installedPackages['tab-tidy'];
  // Quick chips are stateful: the editor writes through setChips.
  let chipList: { skillId?: string; label: string; prompt: string }[] = [
    { skillId: 'journaling-assistant', label: 'Journal', prompt: "let's journal" },
    { skillId: 'claudes-inbox', label: 'Inbox', prompt: 'check my inbox' },
    { label: 'Git Status', prompt: "run git status and summarize what's changed" },
    { label: 'Review PR', prompt: 'review the latest PR on this repo' },
    { label: 'Fix Tests', prompt: 'run the tests and fix any failures' },
    { skillId: 'encyclopedia-librarian', label: 'Briefing', prompt: 'brief me on ' },
    { label: 'Draft Text', prompt: 'help me draft a text to ' },
  ];
  // Public demo and student scenes use everyday shortcuts; the internal scenario keeps developer ones.
  if (studentSwitch || activeScenario === 'site') chipList = chipList.filter((c) => !/Git Status|Review PR|Fix Tests/.test(c.label));
  const lists: Record<string, string[]> = marketplaceEmpty ? {} : { 'For school': ['civic-report'] };
  const skills = {
    getChips: async () => chipList.map((c) => ({ ...c })),
    setChips: async (next: { skillId?: string; label: string; prompt: string }[]) => {
      chipList = next.map((c) => ({ ...c }));
    },
    // Every bundle gets its catalog block plus member and standalone rows. `?stressRows=` pads them.
    // `?mpRefresh=fail`: the first load works, later ones reject.
    listMarketplace: async () => (marketplaceListCalls++ > 0 && typeof location !== 'undefined' && new URLSearchParams(location.search).get('mpRefresh') === 'fail'
      ? Promise.reject(new Error('The registry did not answer'))
      : marketplaceEmpty ? []
      : activeScenario === 'stress' ? buildStressCatalog(MARKETPLACE_PLUGINS, stressRowCount())
      : buildCatalog(MARKETPLACE_PLUGINS)),
    list: async () => (marketplaceEmpty ? [] : installedSkills.map((s) => ({ ...s }))),
    // Install sticks for the page's life; the surfaces re-fetch, so mutating the three lists is enough.
    install: async (id: string) => {
      const gate = await installGate();
      if (gate) return gate;
      const plugin = MARKETPLACE_PLUGINS.find((p) => p.id === id);
      if (!plugin || installedSkills.some((s) => s.id === id || s.pluginName === id)) return { ok: true };
      const installedAt = new Date(1_756_900_000_000).toISOString();
      installedSkills = [...installedSkills, {
        id: plugin.id, displayName: plugin.displayName, description: plugin.description, category: plugin.category,
        prompt: `/${plugin.id}`, source: 'marketplace', pluginName: plugin.id, type: 'plugin',
        author: plugin.author, version: plugin.version, visibility: 'published', installedAt,
      }];
      installedPackages[plugin.id] = { version: plugin.version, source: 'marketplace', installedAt, removable: true, components: [], status: 'installed' };
      if (!chipList.some((c) => c.skillId === plugin.id || c.label === plugin.displayName)) {
        chipList = [...chipList, { skillId: plugin.id, label: plugin.displayName, prompt: `/${plugin.id} ` }];
      }
      return { ok: true };
    },
    uninstall: async (id: string) => {
      installedSkills = installedSkills.filter((s) => s.id !== id && s.pluginName !== id);
      delete installedPackages[id];
      chipList = chipList.filter((c) => c.skillId !== id);
      return { ok: true };
    },
    getFavorites: async () => [...skillFavourites],
    setFavorite: async (id: string, favorited: boolean) => {
      skillFavourites = favorited
        ? [...new Set([...skillFavourites, id])]
        : skillFavourites.filter((x) => x !== id);
      return [...skillFavourites];
    },
    // Same rule as the app, over the fixture records. The first one with an ability also asks.
    updates: async () => ({
      updates: buildCatalog(MARKETPLACE_PLUGINS)
        .filter((p) => installedPackages[p.id] && hasUpdate(p as any, installedPackages[p.id]))
        .map((p, i) => ({ id: p.id, name: p.displayName, kind: 'skill' as const, ...(i === 0 ? { changed: true, abilities: ['Connects to the internet'] } : {}) })),
    }),
    createOwn: async (id: string, name: string) => {
      const own = name.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-');
      installedPackages[own] = { version: '1.0.0', source: 'user', installedAt: new Date(1_756_900_000_000).toISOString(), removable: true, name, basedOn: { id, name: id, version: '1.0.0' }, components: [] };
      return { ok: true, id: own };
    },
    getLists: async () => ({ ...lists }),
    setList: async (name: string, ids: string[] | null) => {
      if (ids === null) delete lists[name]; else lists[name] = ids;
      return { ...lists };
    },
    getFeatured: async () => (marketplaceEmpty ? { hero: [], rails: [] } : JSON.parse(JSON.stringify(FEATURED))),
  };
  const marketplace = {
    getPackages: async () => {
      if (marketplaceEmpty) return {};
      const out = JSON.parse(JSON.stringify(installedPackages));
      if (mpUpdate) {
        out['civic-report'] = { ...out['civic-report'], version: '0.9.0' };
        out['theme:meadow-mist'] = { version: '0.0.1', source: 'marketplace', installedAt: '2026-08-01T12:00:00Z', removable: true, components: [], status: 'installed' };
      }
      return out;
    },
    // A scrolling file for the file viewer; fake ids never touch disk.
    readComponent: async (target: { pluginId: string }) => target.pluginId === 'ui-guide-preview'
      ? { source: 'local', content: ['# Using this skill', '', 'A sample file inside a Marketplace plugin.',
        ...Array.from({ length: 18 }, (_, i) => `## Section ${i + 1}\nThis section has instructions and context. Scroll to compare the file text passing beneath the popup header and reaching the last line.`),
        '## End of file', 'You have reached the last line of this sample file.'].join('\n\n') }
      : [],
  };
  // Integrations: without these the detail popup never opens. Buttons flip the fixture's state; `connect`
  // returns the setup command as the real handler does.
  let integrationList: WorkbenchIntegration[] = marketplaceEmpty ? [] : WORKBENCH_INTEGRATIONS.map((i) => ({ ...i, state: { ...i.state } }));
  // `?integration=failed`: an install failure as the installer records it (reason in `error`).
  const integrationFailed = mpParams.get('integration') === 'failed';
  const INTEGRATION_FAILURE = 'Plugin not found in marketplace: google-workspace (workbench practice failure)';
  if (integrationFailed) {
    integrationList = integrationList.map((i) => (i.slug === 'google-workspace'
      ? { ...i, state: { slug: i.slug, installed: false, connected: false, error: INTEGRATION_FAILURE } } : i));
  }
  const setIntegration = (slug: string, patch: Partial<WorkbenchIntegration['state']>) => {
    integrationList = integrationList.map((i) => (i.slug === slug ? { ...i, state: { ...i.state, ...patch } } : i));
  };
  const integrations = {
    list: async () => integrationList.map((i) => ({ ...i, state: { ...i.state } })),
    status: async (slug: string) => integrationList.find((i) => i.slug === slug)?.state ?? null,
    install: async (slug: string) => {
      if (integrationFailed) return { slug, installed: false, connected: false, error: INTEGRATION_FAILURE };
      setIntegration(slug, { installed: true });
      return { ok: true, postInstallCommand: integrationList.find((i) => i.slug === slug)?.setup.postInstallCommand };
    },
    connect: async (slug: string) => {
      setIntegration(slug, { connected: true });
      return { ok: true, postInstallCommand: integrationList.find((i) => i.slug === slug)?.setup.postInstallCommand };
    },
    uninstall: async (slug: string) => { setIntegration(slug, { installed: false, connected: false }); return { ok: true }; },
  };
  return { theme, appearance, skills, marketplace, integrations };
}
