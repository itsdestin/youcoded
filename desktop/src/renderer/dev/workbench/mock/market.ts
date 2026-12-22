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

// Community theme packs, vendored so the workbench never opens a socket (§2).
// The four builtins need nothing — theme-context.tsx imports them directly.
// @ts-ignore TS1343 — Vite rewrites import.meta.glob at build time.
const themeRaw = import.meta.glob('../fixtures/themes/*/manifest.json', {
  query: '?raw', import: 'default', eager: true,
}) as Record<string, string>;

// Asset URLs, resolved by Vite. `?url` gives a real servable path, which is the
// whole point: a pack's manifest references its assets RELATIVELY
// ("assets/pattern.svg"), and theme-asset-resolver.ts would turn that into a
// theme-asset:// URI — an Electron custom protocol a browser tab cannot load,
// so every pattern, mascot and wallpaper rendered broken. Rewriting the relative
// paths to Vite URLs before the resolver sees them makes the pack render exactly
// as it does in the app. (The resolver passes root-absolute paths through
// unchanged — that is the contract its docblock always claimed.)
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

/** Deep-walks a parsed manifest and swaps every relative asset reference for its
 *  Vite URL. Walks values rather than string-replacing the raw JSON so a path
 *  appearing inside custom_css or a nested mascot map is handled the same way. */
function withResolvedAssets(value: unknown, urls: Record<string, string>): unknown {
  if (typeof value === 'string') {
    // Exact match first (the common case), then substring for custom_css blocks
    // that embed url(assets/…) inside a larger declaration.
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
      // A corrupt vendored manifest should surface as theme-context's own
      // validation warning, not as a crash inside the mock.
      return [slug, raw];
    }
  }),
);

export function createMarketMocks(ctx: MockContext) {
  const { studentSwitch, activeScenario } = ctx;
  // Settings → Appearance shows FAVOURITED themes plus the active one as a
  // fallback (ThemeScreen.tsx:111-117) — the full list lives behind "Browse all
  // themes". With no favourites the panel renders exactly one card, which reads
  // as "only one theme exists" rather than "you have not starred any". Seeding
  // favourites is what actually puts a choice in front of a reviewer.
  //
  // Held in the store so starring/unstarring in the panel behaves like the real
  // thing instead of snapping back on the next read.
  let favouriteThemes = ['midnight', 'dark', 'creme', 'halftone-dimension', 'meadow-mist'];
  const appearance = {
    getFavoriteThemes: async () => [...favouriteThemes],
    favoriteTheme: async (slug: string, favorited: boolean) => {
      favouriteThemes = favorited
        ? [...new Set([...favouriteThemes, slug])]
        : favouriteThemes.filter((s) => s !== slug);
      return [...favouriteThemes];
    },
    // Appearance prefs live in localStorage in the workbench (ThemeProvider
    // already persists there), so the IPC mirror is a no-op rather than a
    // second source of truth that could disagree with it. The one field it does answer is which default
    // this "install" is on (final review F1): the workbench is a new install, so a screen with no theme
    // chosen shows the YouCoded pair whatever keys an earlier run left in this browser.
    get: async () => ({ defaultTheme: 'youcoded' }),
    set: async () => true,
    broadcast: () => {},
    // ThemeProvider subscribes here for cross-window theme changes and applies
    // them LIVE (no reload). The landing page's embed uses that path: its theme
    // swatches call `__workbenchAppearanceSync({ theme })` on the iframe window
    // instead of reloading the app — a reload flashed the poster for a second.
    onSync: (cb: (prefs: unknown) => void) => { appearanceSyncSubs.add(cb); return () => { appearanceSyncSubs.delete(cb); }; },
  };
  const appearanceSyncSubs = new Set<(prefs: unknown) => void>();
  if (typeof window !== 'undefined') {
    (window as any).__workbenchAppearanceSync = (prefs: unknown) => { appearanceSyncSubs.forEach((f) => f(prefs)); return appearanceSyncSubs.size; };
  }
  // `theme` is absent from useIpc.ts entirely, so NONE of this is
  // compiler-checked — the contract test is the only guard. Typed as a plain
  // object rather than Ns<'theme'> because there is no 'theme' key on
  // Window['claude'] to index; that is an exception, not an oversight.
  //
  // FIDELITY GAP, stated rather than hidden (spec §4): theme-asset-resolver.ts
  // rewrites a pack's asset paths to `theme-asset://<slug>/<path>`, an Electron
  // custom protocol. A browser tab has no such scheme, so Halftone Dimension's
  // pattern, mascots and icons render as broken images here — colors, radii,
  // fonts and the glass cascade are all faithful. Making assets load would mean
  // teaching theme-asset-resolver.ts a second scheme, which is a production
  // change for a dev-only gain; left undone deliberately.
  // `?marketplace=empty` keeps the registry-less state reachable (the Marketplace
  // and Library empty states are real surfaces too); default is the sampled
  // registry in fixtures/marketplace/registry.ts.
  let marketplaceListCalls = 0;
  const marketplaceEmpty = typeof location !== 'undefined'
    && new URLSearchParams(location.search).get('marketplace') === 'empty';
  // Marketplace detail states nobody could photograph before (marketplace-detail friction,
  // proposal 10 — five review rounds never saw them):
  //   ?install=fail   every plugin / theme install answers a failure with a reason
  //   ?install=slow   every install takes two minutes, so "Installing…" can be seen
  //   ?mpUpdate=1     the installed Civic Report and Meadow Mist are older than the listing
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
    // Registry themes with their installed flag — what the Marketplace's Themes
    // tab, Library › Themes and the theme-favourites strip read.
    // A plain nested object: withCatchAll wraps object-valued members itself, so
    // `theme.marketplace.detail` (unimplemented) still resolves `[]` instead of
    // throwing synchronously inside marketplace-context's Promise.all.
    marketplace: {
      list: async () => (marketplaceEmpty ? [] : MARKETPLACE_THEMES.map((t) => ({ ...t }))),
      // Only the practice failure / slow install is hand-written; a normal install keeps
      // falling through to the catch-all, exactly as before.
      ...(installMode ? { install: async () => (await installGate()) ?? { ok: true } } : {}),
      // Real implementations for ThemeShareSheet's two mount-time calls: left to
      // the catch-all, both resolve `[]` (truthy), and `previewPath.replace(...)`
      // on an array crashes the dialog on open (found opening `marketplace/theme-share`).
      generatePreview: async () => null,
      resolvePublishState: async () => ({ kind: 'draft' }),
    },
  };
  // WHY these four and not the whole `skills` namespace: marketplace-context's
  // fetchAll (state/marketplace-context.tsx) awaits exactly listMarketplace,
  // list, getFavorites and getFeatured (+ marketplace.getPackages + the theme
  // list above); every other skills channel keeps the catch-all `[]`. Before
  // 2026-08-25 all of these answered `[]`, so Marketplace/Library/skills drawer
  // rendered empty in the workbench and were unreviewable in any theme.
  let skillFavourites: string[] = studentSwitch ? ['civic-report'] : ['civic-report', 'superpowers'];
  // Installed set + packages map are per-page state, so skills.install below
  // can add to them (fixtures stay pristine — every shim starts from the copy).
  // Student mode drops the developer bundles (Superpowers' "Dispatching
  // Parallel Agents", the marketplace publisher) from the drawer: the skills
  // drawer opens on camera in the marketplace beat.
  const DEVELOPER_BUNDLES = ['superpowers', 'wecoded-marketplace-publisher'];
  // Plugin off-switch: the turned-off practice plugin (Tab Tidy) appears only under ?turnedOff=1,
  // so every other Library picture stays exactly as it was (its screens: screens/marketplace.ts).
  const turnedOffSwitch = typeof location !== 'undefined' && new URLSearchParams(location.search).get('turnedOff') === '1';
  let installedSkills: Record<string, unknown>[] = INSTALLED_SKILLS
    .filter((s) => !studentSwitch || !DEVELOPER_BUNDLES.includes(s.pluginName))
    .filter((s) => turnedOffSwitch || !('blocked' in s))
    .map((s) => ({ ...s }));
  // `?skillStates=1` (waiting-notice T5): a short list with one skill whose prompt is plain words (greyed in a built-in chat),
  // one whose instructions can't be read (greyed in every chat), and two that share the name "Review" (the "which one?" question).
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
  // Quick chips are a STATEFUL mock, not a canned read: the editor writes
  // through setChips on every add/remove/reorder/edit, so a read-only fixture
  // would make every mutation appear to do nothing. Mirrors the real store's
  // defaults so the composer row and the editor agree — QuickChips no longer
  // carries a hardcoded fallback list to paper over an empty answer here.
  let chipList: { skillId?: string; label: string; prompt: string }[] = [
    { skillId: 'journaling-assistant', label: 'Journal', prompt: "let's journal" },
    { skillId: 'claudes-inbox', label: 'Inbox', prompt: 'check my inbox' },
    { label: 'Git Status', prompt: "run git status and summarize what's changed" },
    { label: 'Review PR', prompt: 'review the latest PR on this repo' },
    { label: 'Fix Tests', prompt: 'run the tests and fix any failures' },
    { skillId: 'encyclopedia-librarian', label: 'Briefing', prompt: 'brief me on ' },
    { label: 'Draft Text', prompt: 'help me draft a text to ' },
  ];
  // WHY: the public demo and student scenes introduce everyday uses, not code
  // jargon. Keep the internal practice scenario's full developer shortcuts.
  if (studentSwitch || activeScenario === 'site') chipList = chipList.filter((c) => !/Git Status|Review PR|Fix Tests/.test(c.label));
  const skills = {
    getChips: async () => chipList.map((c) => ({ ...c })),
    setChips: async (next: { skillId?: string; label: string; prompt: string }[]) => {
      chipList = next.map((c) => ({ ...c }));
    },
    // Marketplace overhaul (2026-08-27): every bundle gets its catalog block
    // (type / origin / scan / capabilities), and the list also carries the
    // member rows (skills, specialists, tools INSIDE bundles) plus a few
    // standalone items — the shape the real catalog will return once built.
    // WHY the stress branch (render-cost plan, Task 0 step 2b): `?stressRows=`
    // must reach the Marketplace too, or the DOM-size sweep measures ~60 cards
    // and a whole-list render looks cheap.
    // `?mpRefresh=fail`: the FIRST load works and every later one rejects, so a refresh that fails over an older list can be photographed.
    listMarketplace: async () => (marketplaceListCalls++ > 0 && typeof location !== 'undefined' && new URLSearchParams(location.search).get('mpRefresh') === 'fail'
      ? Promise.reject(new Error('The registry did not answer'))
      : marketplaceEmpty ? []
      : activeScenario === 'stress' ? buildStressCatalog(MARKETPLACE_PLUGINS, stressRowCount())
      : buildCatalog(MARKETPLACE_PLUGINS)),
    list: async () => (marketplaceEmpty ? [] : installedSkills.map((s) => ({ ...s }))),
    // Promo (marketplace beat): Install STICKS for the page's lifetime. Before
    // this both channels fell to the catch-all, so the detail button flashed
    // "Installing…" and snapped back to Install, the drawer's Installed list
    // never changed and no chip appeared — the beat had nothing to show.
    // The three surfaces that read the result all re-fetch after the call
    // (marketplace-context installSkill → fetchAll + refreshDrawerSkills; the
    // composer's QuickChips read skills.getChips), so mutating the three lists
    // here is enough. The catalog is untouched: star ratings stay what they are.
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
    // WHY: the real file viewer needs a scrolling file for visual review; this
    // dev-only id is local to the fake backend and never reads or writes disk.
    readComponent: async (target: { pluginId: string }) => target.pluginId === 'ui-guide-preview'
      ? { source: 'local', content: ['# Using this skill', '', 'A sample file inside a Marketplace plugin.',
        ...Array.from({ length: 18 }, (_, i) => `## Section ${i + 1}\nThis section has instructions and context. Scroll to compare the file text passing beneath the popup header and reaching the last line.`),
        '## End of file', 'You have reached the last line of this sample file.'].join('\n\n') }
      : [],
  };
  // Integrations (the Marketplace's Integrations rail and its detail popup). WHY hand-written
  // (2026-10-04): the catch-all's `[]` meant the integration detail popup could never open in
  // the workbench, so it was never reviewed. Install/connect/uninstall flip the fixture's state
  // so the popup's buttons show their real next state; `connect` hands back the setup command
  // the way the real handler does, so the "finish setup" notice can be seen too.
  let integrationList: WorkbenchIntegration[] = marketplaceEmpty ? [] : WORKBENCH_INTEGRATIONS.map((i) => ({ ...i, state: { ...i.state } }));
  // `?integration=failed` (small-fixes-1): Google Workspace's install failed, the way the real
  // installer records it (installed false, the reason in `error`) — so the integration page's
  // failure notice and its Try again can be photographed.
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
