// Full-screen marketplace destination. Wallpaper reads through; chrome,
// hero, rails, and grid compose on top with theme-driven glass tokens.
//
// Mode switch:
//   discovery — no chips/search active → hero + rails + bottom grid
//   search    — any chip or search active → filtered grid only

import { usePhoneLayout } from '../../hooks/use-phone-layout';
import { useCallback, useMemo, useRef, useState, useEffect } from "react";
import { useChunkedReveal } from "../../hooks/use-chunked-reveal";
import { useMarketplace } from "../../state/marketplace-context";
import MarketplaceHero from "./MarketplaceHero";
import MarketplaceFilterBar, {
  type FilterState, type TypeChip, emptyFilter, isActive,
} from "./MarketplaceFilterBar";
import { catalogType } from "../../../shared/catalog-types";
import MarketplaceRail from "./MarketplaceRail";
import MarketplaceCard from "./MarketplaceCard";
import MarketplaceGrid from "./MarketplaceGrid";
import MarketplaceDetailOverlay, { type DetailTarget } from "./MarketplaceDetailOverlay";
import WallpaperBackdrop from "../WallpaperBackdrop";
import InstallingFooterStrip from "./InstallingFooterStrip";
import { showMaker, useHiddenMakers } from "../../state/hidden-makers";
import MarketplaceAuthChip from "./MarketplaceAuthChip";
import { Button, Dialog, EmptyState, ErrorState, LoadingState, ScreenError, SettingRow } from "../ui";
import { useMarketplaceStats } from "../../state/marketplace-stats-context";
import { plainMessage } from "../../utils/ipc-error";
import { ScreenBand } from "../ScreenBand";
import { LibraryIcon, MarketplaceIcon } from "../screen-icons";
import { useEscClose } from "../../hooks/use-esc-close";
import { useCurrentPlatform, deviceNoun } from "../../platform";
import { platformDisplayName } from "../../../shared/platform-display";
import type { SkillEntry } from "../../../shared/types";
import type { ThemeRegistryEntryWithStatus } from "../../../shared/theme-marketplace-types";
import { useScreenOpen, ScreenMark } from '../../shoot-mode';

// Integrations carry their catalog metadata plus live installed/connected state
// (type and detail page: IntegrationDetailOverlay.tsx since the 2026-10-04 redesign).
import { IntegrationDetailOverlay, type IntegrationCardItem } from "./IntegrationDetailOverlay";
import { announceFailed } from '../../utils/announce';
import { startedHere } from '../../state/screen-place'; // a chat started here counts as going to it (screen-place.ts)

// Integration icons live in the marketplace repo at integrations/icons/,
// referenced via raw.githubusercontent.com. Pre-built once at module scope
// rather than per-render inside the map callback.
const INTEGRATION_MARKETPLACE_BRANCH = 'master';
const INTEGRATION_ICON_BASE = `https://raw.githubusercontent.com/itsdestin/wecoded-marketplace/${INTEGRATION_MARKETPLACE_BRANCH}/integrations`;

// Photo-only build: which practice-marketplace item each `marketplace/detail/<kind>` screen
// opens (dev/workbench/screens/marketplace.ts names the screens). '' is the plain screen.
const SHOOT_DETAIL_IDS: Record<string, string> = {
  '': 'civic-report',
  bundle: 'superpowers',
  member: 'superpowers/brainstorming',
  caution: 'browser-use',
  connection: 'mcp-registry/io.github.modelcontextprotocol/filesystem',
  install: 'browser-use',
  // Plugin off-switch: an installed plugin YouCoded turned off (an installed-list entry only).
  'turned-off': 'tab-tidy',
};

interface Props {
  onExit(): void;
  // The band across the top (ScreenBand) carries the app's Settings button, as
  // Projects and Pages do, so the screen needs Settings' state (App.tsx owns it).
  settingsOpen: boolean;
  onToggleSettings: () => void;
  settingsBadge?: boolean;
  settingsDangerBadge?: boolean;
  // Phase 2 redesign — jump to Your library without round-tripping through
  // the command drawer. Optional so the screen still renders standalone.
  onOpenLibrary?(): void;
  // ShareSheet (link/QR) is owned by App.tsx so it layers above this screen.
  // Threaded down to the detail overlay via these callbacks.
  onOpenShareSheet?(skillId: string): void;
  onOpenThemeShare?(themeSlug: string): void;
  initialTypeChip?: TypeChip;
  // When set, open the given plugin's detail overlay on mount. Set by
  // App.tsx's openMarketplaceDetail; cleared via onDetailConsumed after
  // consumption so re-entering the marketplace doesn't re-trigger the overlay.
  initialDetailId?: string;
  onDetailConsumed?: () => void;
}

export default function MarketplaceScreen({
  onExit, settingsOpen, onToggleSettings, settingsBadge, settingsDangerBadge, onOpenLibrary, onOpenShareSheet, onOpenThemeShare, initialTypeChip, initialDetailId, onDetailConsumed,
}: Props) {
  // The phone's one page surface (globals.css → "The phone page surface"), as every other tab.
  const phonePage = usePhoneLayout();
  const mp = useMarketplace();
  // Card #134: the install / like / vote chips vanish when the community totals fail to load, which
  // read as "nobody has installed anything". `stats.error` is only reported when nothing is on screen to
  // show instead (the context keeps totals it already had).
  const stats = useMarketplaceStats();
  // Destin: the two strips are one thin line each, so the raw reason is not shown; it is logged once per failure so it is not lost.
  useEffect(() => { if (mp.registryError) console.warn('[marketplace] refresh failed:', plainMessage(mp.registryError)); }, [mp.registryError]);
  useEffect(() => { if (stats.error) console.warn('[marketplace] counts failed to load:', plainMessage(stats.error)); }, [stats.error]);
  const statsFailed = !!stats.error && Object.keys(stats.plugins).length === 0 && Object.keys(stats.themes).length === 0;
  const currentPlatform = useCurrentPlatform();
  const isPhoneDevice = deviceNoun() === 'phone';
  const [filter, setFilter] = useState<FilterState>(() => {
    const f = emptyFilter();
    if (initialTypeChip) f.type = initialTypeChip;
    return f;
  });
  const [detail, setDetail] = useState<DetailTarget | null>(null);
  // Photo-only build: `shoot` opens a tab, a search, or a detail by name. Fixture ids from the
  // practice marketplace: the civic-report skill and the meadow-mist theme.
  useScreenOpen('marketplace/skills', () => setFilter({ ...emptyFilter(), type: 'plugin' }));
  useScreenOpen('marketplace/refresh-failed', () => { setFilter({ ...emptyFilter(), type: 'plugin' }); void mp.refresh(); });
  useScreenOpen('marketplace/themes', () => setFilter({ ...emptyFilter(), type: 'theme' }));
  useScreenOpen('marketplace/search', () => setFilter({ ...emptyFilter(), query: 'civic' }));
  // WHY one screen per KIND of detail page (2026-10-04, detail-page redesign): the page
  // reads differently for a bundle, a member skill, an item the check flagged, a listing
  // that cannot be installed from here, a theme not yet installed and an integration —
  // and only the plain-plugin and installed-theme pages could be photographed before.
  // `detailScreen` tells the popup which name to mark itself with (shoot proves a screen
  // by its mark); it is only ever set here, so outside the photo-only build it stays unset.
  const [detailScreen, setDetailScreen] = useState<string | undefined>(undefined);
  useScreenOpen('marketplace/detail', (sub) => {
    setDetailScreen(sub ? `marketplace/detail/${sub}` : undefined);
    setDetail({ kind: 'skill', id: SHOOT_DETAIL_IDS[sub ?? ''] ?? 'civic-report' });
    // `install`: press Install on an item that is not installed, so the practice backend's
    // ?install=fail / ?install=slow states (an install that fails, one still running) show.
    if (sub === 'install') mp.installSkill(SHOOT_DETAIL_IDS.install).catch(() => undefined);
  }, Object.keys(SHOOT_DETAIL_IDS).filter(Boolean));
  useScreenOpen('marketplace/theme-detail', (sub) => {
    setDetailScreen(sub ? `marketplace/theme-detail/${sub}` : undefined);
    // `builtin`: a theme that ships in the app — Apply only, no Uninstall / like / share.
    setDetail({ kind: 'theme', slug: sub === 'builtin' ? 'youcoded-night' : sub === 'not-installed' || sub === 'install' ? 'cotton-candy-sky' : 'meadow-mist' });
    if (sub === 'install') mp.installTheme('cotton-candy-sky').catch(() => undefined);
  }, ['not-installed', 'install', 'builtin']);
  const [integrations, setIntegrations] = useState<IntegrationCardItem[]>([]);
  // Integration click-to-expand — mirrors the plugin detail-overlay pattern
  // but renders IntegrationDetailOverlay (below) because integrations aren't
  // in mp.skillEntries and need their own action wiring via handleIntegration.
  const [integrationDetail, setIntegrationDetail] = useState<IntegrationCardItem | null>(null);
  // Photo-only build: the integration popup, on the fixture that still needs signing in.
  useScreenOpen('marketplace/integration-detail', () => {
    const match = integrations.find((it) => it.slug === 'google-workspace') ?? integrations[0];
    if (match) setIntegrationDetail(match);
  });
  // After an install/connect that returns a postInstallCommand, we show an
  // inline "run this command to finish setup" banner in the detail overlay
  // rather than auto-typing into a new session. Auto-typing raced the CLI's
  // boot time and often landed before Claude was ready, leaving a blank
  // setup session. Manual copy-and-paste is boring but always works.
  const [setupHint, setSetupHint] = useState<{ slug: string; displayName: string; command: string } | null>(null);

  // Open a specific plugin's detail overlay when App.tsx navigates here via
  // openMarketplaceDetail (e.g. from a CommandDrawer plugin-name badge click).
  // Fires once, then signals back to clear the parent's state so re-entering
  // the marketplace manually doesn't re-open the overlay.
  useEffect(() => {
    if (initialDetailId) {
      setDetail({ kind: "skill", id: initialDetailId });
      onDetailConsumed?.();
    }
  }, [initialDetailId, onDetailConsumed]);

  // Fetch integrations on mount. Non-blocking — if the namespace is missing
  // (older app version) the catch keeps the rail empty without warning.
  useEffect(() => {
    const api = (window as any).claude.integrations;
    if (!api?.list) return;
    api.list().then((items: IntegrationCardItem[]) => setIntegrations(items || []))
       .catch(() => setIntegrations([]));
  }, []);

  // Card #134 round 4: returns the fresh list (or null if it could not be read) so the open detail page can show the NEW state
  // — it holds its own copy, so a failed install's recorded error never reached it. A list that cannot be read is said so by the
  // caller, because the screen may then be out of date.
  const refreshIntegrations = async (): Promise<IntegrationCardItem[] | null> => {
    try {
      const items: IntegrationCardItem[] = (await (window as any).claude.integrations.list()) || [];
      setIntegrations(items);
      setIntegrationDetail((prev) => (prev ? items.find((it) => it.slug === prev.slug) ?? prev : prev));
      return items;
    } catch (e) {
      console.warn('[marketplace] integrations list refresh failed:', e);
      return null;
    }
  };

  // Compute the status-pill text/tone for an integration. Mirrors the
  // semantics the retired IntegrationCard.statusLabel() helper had — without
  // it, integrations would fall back to MarketplaceCard's generic "Installed"
  // badge and lose the connected/needs-auth/error/deprecated nuance.
  const isIntegrationBlocked = (item: IntegrationCardItem): boolean =>
    !!(currentPlatform && item.platforms && item.platforms.length > 0 && !item.platforms.includes(currentPlatform as any));
  const integrationStatusBadge = (item: IntegrationCardItem): { text: string; tone: 'ok' | 'warn' | 'err' | 'neutral' | 'locked' } => {
    // Platform lock overrides everything — if the user can't install, the
    // connected/needs-auth state is moot. When platform is still resolving
    // (null) treat as "not blocked" to avoid a transient grey badge flash.
    if (currentPlatform && item.platforms && item.platforms.length > 0 && !item.platforms.includes(currentPlatform as any)) {
      // WHY sentence case (labels batch): this pill's uppercase CSS is gone,
      // so its own text must already be sentence case, not Title Case.
      // WHY a phone says "Can't run on this device" (2026-11-01 phone test, #20): "macOS only" on a phone reads as a
      // fact about someone else's computer; the phone user just needs to know this one is not for them.
      return { text: isPhoneDevice ? "Can't run on this device" : `${platformDisplayName(item.platforms[0])} only`, tone: 'locked' };
    }
    if (item.status === 'planned') return { text: 'Coming soon', tone: 'neutral' };
    if (item.status === 'deprecated') return { text: 'Deprecated', tone: 'neutral' };
    const s = item.state;
    if (s.error) return { text: 'Error', tone: 'err' };
    if (s.connected) return { text: 'Connected', tone: 'ok' };
    if (s.installed) return { text: 'Needs auth', tone: 'warn' };
    return { text: 'Not installed', tone: 'neutral' };
  };

  // Create an empty Sonnet session named "Set up X" and land on it. User then
  // runs the setup command themselves. Intentionally NOT auto-typing the
  // command — that path was timing-fragile and frequently no-op'd against a
  // still-booting CLI.
  const openSetupSession = async (displayName: string) => {
    // Card #134 round 4: a refused/failed create used to do nothing — the marketplace stayed as it was with no word. Only a real
    // failure speaks: a result without an id, or a rejection.
    try {
      const info = await startedHere<any>((window as any).claude.session.create({
        name: `Set up ${displayName}`,
        cwd: "",
        skipPermissions: false,
        model: "claude-sonnet-4-6",
      }));
      if (info?.id) onExit();
      else announceFailed('open a setup session', (info as { error?: unknown } | undefined)?.error);
    } catch (e) {
      announceFailed('open a setup session', e);
    }
  };

  const installIntegration = async (item: IntegrationCardItem) => {
    if (item.status !== "available") return;
    let result: any;
    try { result = await (window as any).claude.integrations.install(item.slug); }
    catch (e) { announceFailed(`install ${item.displayName}`, e); return; }
    // A refused install is recorded by main and shows on the detail page ("Couldn't install" + Try again) once the list is re-read.
    if ((await refreshIntegrations()) === null) announceFailed('refresh the integrations list');
    if (result?.postInstallCommand) {
      setSetupHint({ slug: item.slug, displayName: item.displayName, command: result.postInstallCommand });
    }
  };

  const connectIntegration = async (item: IntegrationCardItem) => {
    let result: any;
    try { result = await (window as any).claude.integrations.connect(item.slug); }
    catch (e) { announceFailed(`connect ${item.displayName}`, e); return; }
    // Unlike install, main does NOT record a refused connect anywhere the page reads, so it is said here.
    if (result?.error) announceFailed(`connect ${item.displayName}`, result.error);
    if ((await refreshIntegrations()) === null) announceFailed('refresh the integrations list');
    if (result?.postInstallCommand) {
      setSetupHint({ slug: item.slug, displayName: item.displayName, command: result.postInstallCommand });
    }
  };

  const uninstallIntegration = async (item: IntegrationCardItem) => {
    try { await (window as any).claude.integrations.uninstall(item.slug); }
    catch (e) { announceFailed(`uninstall ${item.displayName}`, e); return false; }
    if ((await refreshIntegrations()) === null) announceFailed('refresh the integrations list');
    // Clear any setup hint for this slug — the command's moot now.
    setSetupHint((prev) => (prev?.slug === item.slug ? null : prev));
    return true;
  };

  // Register with the dismissal stack. ESC (desktop) and hardware back
  // (Android) both call onExit — same path as the on-screen close button.
  // LIFO with MarketplaceDetailOverlay: when an overlay is open over the
  // grid, its useEscClose entry sits above this one and gets dismissed first.
  useEscClose(true, onExit);

  const mode: "discovery" | "search" = isActive(filter) ? "search" : "discovery";
  // Marketplace cards match by the marketplace entry id (always the bare
  // plugin id, e.g. "wecoded-themes-plugin"). Installed-skills entries
  // can be either:
  //   - bare plugin-level placeholders ({id: "wecoded-themes-plugin"})
  //   - namespaced individual skills ({id: "wecoded-themes-plugin:theme-builder",
  //     pluginName: "wecoded-themes-plugin"})
  // The provider's pluginsWithScannedSkills filter (skill-provider.ts) intentionally drops the bare placeholder when
  // any individual skill is scanned, to avoid a duplicate card in the
  // command drawer. So for ANY plugin that ships at least one skill, the
  // marketplace card would never see a matching id and would forever show
  // "Install" even after a successful install. Matching pluginName too
  // bridges the two id shapes.
  const installedIds = useMemo(() => {
    const ids = new Set<string>();
    for (const s of mp.installedSkills) {
      if (s.id) ids.add(s.id);
      if (s.pluginName) ids.add(s.pluginName);
    }
    return ids;
  }, [mp.installedSkills]);

  // Overhaul: a row that lives inside a bundle is installed when its bundle
  // is — the installer still works in bundles until per-item install ships.
  const isInstalled = (s: SkillEntry): boolean =>
    installedIds.has(s.id) || (!!s.catalog?.partOf && installedIds.has(s.catalog.partOf.id));

  const skillById = useMemo(() => {
    const m = new Map<string, SkillEntry>();
    for (const s of mp.skillEntries) m.set(s.id, s);
    return m;
  }, [mp.skillEntries]);

  const themeBySlug = useMemo(() => {
    const m = new Map<string, ThemeRegistryEntryWithStatus>();
    for (const t of mp.themeEntries) m.set(t.slug, t);
    return m;
  }, [mp.themeEntries]);

  // Set of slugs that count as "Featured picks" — prefer the curated rail in
  // the registry for tight scoping; fall back to the union of all rails so the
  // chip still does something if the rail gets renamed again.
  // WHY both names (Destin, 2026-12-13: rename "Destin's picks" to "Editor's Choice"): the registry is fetched live, so
  // this build may read either title while the rename rolls out.
  const pickSlugs = useMemo(() => {
    const rails = mp.featured.rails || [];
    const named = rails.find((r) => ["editor's choice", "destin's picks"].includes(r.title.toLowerCase()));
    const source = named ? [named] : rails;
    return new Set(source.flatMap((r) => r.slugs));
  }, [mp.featured.rails]);

  // Search-mode filtered list — union of skills + themes that pass the chips.
  const filtered = useMemo(() => {
    if (mode !== "search") return [];
    const q = filter.query.trim().toLowerCase();
    const picksOnly = filter.view === "picks";

    const skillPass = (s: SkillEntry): boolean => {
      // Overhaul (decision #1): grouped when browsing, split when looking for
      // something specific. A type tab shows every row of that kind, members
      // of bundles included; a typed search shows members too (typing "pdf"
      // must find the pdf skill, not the 19-skill bundle around it); chips
      // alone (a vibe, "New") keep the grouped view — bundles, no members.
      if (filter.type !== null) {
        if (filter.type === "theme") return false;
        if (catalogType(s.catalog) !== filter.type) return false;
      } else if (s.catalog?.partOf && !q) {
        return false;
      }
      // "Featured picks" chip: hard filter against the curated slug set so the
      // chip actually narrows results instead of just reordering them.
      if (picksOnly && !pickSlugs.has(s.id)) return false;
      if (filter.vibe && !(s.lifeArea || []).includes(filter.vibe)) return false;
      if (q) {
        const hay = `${s.displayName} ${s.description} ${s.tagline || ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    };
    const themePass = (t: ThemeRegistryEntryWithStatus): boolean => {
      if (filter.type !== null && filter.type !== "theme") return false;
      if (picksOnly && !pickSlugs.has(t.slug)) return false;
      if (filter.vibe) return false; // themes have no lifeArea (yet)
      if (q) {
        const hay = `${t.name} ${t.description || ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    };

    const skills = mp.skillEntries.filter(skillPass);
    const themes = mp.themeEntries.filter(themePass);

    const combined: Array<
      | { kind: "skill"; entry: SkillEntry; pluginBadge?: { name: string; onClick: () => void } }
      | { kind: "theme"; entry: ThemeRegistryEntryWithStatus }
    > = [
      ...skills.map((entry) => ({
        kind: "skill" as const,
        entry,
        // Fix round 1 (review finding #1): built ONCE per entry, here inside
        // this memo — the search grid used to build this object literal
        // inline in its .map() below, a fresh `pluginBadge` prop every render
        // (independent of the onOpen fix), so bundle-member rows never got
        // MarketplaceCard's memo benefit. `setDetail` (React's state setter)
        // is already stable, so this closure needs no dependency to stay put.
        pluginBadge: entry.catalog?.partOf ? {
          name: `Part of ${entry.catalog.partOf.displayName}`,
          onClick: () => setDetail({ kind: "skill", id: entry.catalog!.partOf!.id }),
        } : undefined,
      })),
      ...themes.map((entry) => ({ kind: "theme" as const, entry })),
    ];

    // Recency timestamp lives under different field names per entry type:
    // skills use `updatedAt`, themes use `updated`. Read both so the "New"
    // chip surfaces recent themes too instead of always sinking them.
    const recency = (item: typeof combined[number]): string =>
      item.kind === "skill" ? (item.entry.updatedAt || "") : (item.entry.updated || "");

    if (filter.view === "popular") {
      combined.sort((a, b) => (
        (b.kind === "skill" ? (b.entry.installs || 0) : 0) -
        (a.kind === "skill" ? (a.entry.installs || 0) : 0)
      ));
    } else if (filter.view === "new") {
      combined.sort((a, b) => recency(b).localeCompare(recency(a)));
    }
    return combined;
  }, [mode, filter, mp.skillEntries, mp.themeEntries, pickSlugs]);

  const open = (t: DetailTarget) => setDetail(t);

  // Task 8 (render-cost consolidation 2026-09-18): MarketplaceCard is memoized
  // now, so a chunked list must hand every row the SAME onOpen reference — a
  // fresh `() => open(...)` closure per row (the old shape) defeats the memo
  // on every render. The card reports its OWN id (its existing "theme:<slug>"
  // convention for themes, bare id for skills — see MarketplaceCard's `id`
  // local), so this one useCallback serves every row of both chunked grids.
  const openEntry = useCallback((id: string) => {
    setDetail(id.startsWith("theme:") ? { kind: "theme", slug: id.slice("theme:".length) } : { kind: "skill", id });
  }, []);

  // Fix round 1 (review finding #2, explicit instruction): the integrations
  // rail passed a fresh `() => setIntegrationDetail(item)` closure per row,
  // defeating MarketplaceCard's memo the same way an unstable onOpen did
  // everywhere else. MarketplaceCard reports its OWN id (skillLike.id below
  // is set to item.slug), so one id-taking handler that looks the integration
  // back up by slug covers every row. Depends on `integrations` (not `[]`)
  // because that's the only thing that legitimately changes this lookup —
  // an unrelated marketplace-context render (e.g. installingIds) does not.
  const openIntegration = useCallback((slug: string) => {
    const match = integrations.find((it) => it.slug === slug);
    if (match) setIntegrationDetail(match);
  }, [integrations]);

  // Task 8: both chunked grids (bottom catalog + search results) scroll the
  // SAME outer container (ref'd below) — draw-more triggers off it either way.
  const scrollRef = useRef<HTMLDivElement>(null);
  // The grouped "Explore everything" list, pre-wrapped into MarketplaceCard's
  // `item` shape ONCE here rather than inline in the .map() below. Fix round 1
  // (review finding #1): `item={{ kind: "skill", entry: s }}` inline built a
  // fresh object every render, so MarketplaceCard's memo (Task 8) never held —
  // every visible card redrew on every MarketplaceScreen render (e.g. every
  // install click, since the marketplace context value changes with
  // installingIds). Memoized here, keyed on mp.skillEntries, so `item`'s
  // identity (and useChunkedReveal's window) is stable per entry across
  // unrelated re-renders and only changes when the underlying catalog does.
  const exploreItems = useMemo(
    () => mp.skillEntries
      .filter((s) => !s.catalog?.partOf)
      .map((entry) => ({ kind: "skill" as const, entry })),
    [mp.skillEntries],
  );
  // resetKey is the filter's VALUES: while in discovery mode filter is always
  // the empty shape (isActive() is what flips `mode` to "search"), so this
  // never resets the explore grid mid-browse; it resets the search grid to
  // the top on every new query/chip. Deliberately NOT keyed on install state
  // (filter carries none), so installing an entry mid-scroll can't collapse
  // the window back to one chunk under the user.
  const filterKey = JSON.stringify(filter);
  const explore = useChunkedReveal(exploreItems, {
    resetKey: filterKey,
    rootRef: scrollRef,
    active: mode === "discovery",
  });
  const searchReveal = useChunkedReveal(filtered, {
    resetKey: filterKey,
    rootRef: scrollRef,
    active: mode === "search",
  });

  // P-1 #4: "Explore everything" used to render its heading over nothing while
  // the registry loaded — and forever if it couldn't be reached. Only the
  // nothing-loaded-yet case shows a state: fetchAll() flips `loading` on every
  // refresh (after each install/uninstall too), and swapping a populated grid
  // for a spinner each time would be a visible flash. The error text is
  // mp.error verbatim — the real message, never a guessed cause
  // (docs/error-message-standards.md). Retry re-runs the same fetch.
  // Built-in themes are always listed, loaded or not, so they don't count toward "loaded".
  const registryEmpty = mp.skillEntries.length === 0 && !mp.themeEntries.some(t => !t.isBuiltin);
  const registryState = registryEmpty && mp.loading
    ? <LoadingState what="the marketplace" />
    : registryEmpty && mp.error
      // WHY ScreenError (gt-r1#B-3): nothing on the screen loaded, so it gets the full-screen
      // error, and the raw message moves under Details (guide: machine words never in the sentence).
      ? <ScreenError title="The marketplace couldn't load" message="Your installed plugins and themes still work." details={mp.error} onRetry={() => { void mp.refresh(); }} />
      : null;

  return (
    // WHY flex column with the band on top (H-1/H-5): the band (ScreenBand) stays put
    // while only the body below it scrolls, like Projects and Pages.
    // data-tab-scope + data-tab-push (the scroller below): the phone's pull-up tab bar hides the part of the page it
    // rises over (PhoneTabBar pushParts). Unmarked, the page showed through the bar's glass (Destin's iPhone, 2026-12-13).
    <div data-tab-scope data-swipe-away={phonePage ? '' : undefined} className={`fixed inset-0 z-40 flex flex-col${phonePage ? ' phone-page' : ''}`}>
      {/* Marked once the catalog has loaded, so a picture never shows the spinner. */}
      {!mp.loading && <ScreenMark name="marketplace" />}
      {!mp.loading && !filter.query && filter.type === 'plugin' && <ScreenMark name="marketplace/skills" />}
      {!mp.loading && !filter.query && filter.type === 'theme' && <ScreenMark name="marketplace/themes" />}
      {!mp.loading && filter.query.trim() !== '' && <ScreenMark name="marketplace/search" />}
      {/* Pre-blurred wallpaper as a non-scrolling backdrop. Absolute-positioned
          inside the FIXED outer wrapper (not the inner scroll container) so it
          stays pinned to the viewport while content scrolls over it. */}
      <WallpaperBackdrop />
      <ScreenBand
        settingsOpen={settingsOpen}
        onToggleSettings={onToggleSettings}
        settingsBadge={settingsBadge}
        settingsDangerBadge={settingsDangerBadge}
        // Lights the phone bar's Marketplace tab where it has one (Pages hidden); nothing else reads 'marketplace'.
        active="marketplace"
        icon={<MarketplaceIcon />}
        title={<span className="truncate">Marketplace</span>}
        onBack={onExit}
      />
      {/* Scroll happens on the inner div. overflow-x-hidden suppresses any
          stray horizontal wiggle from rail cards / wallpaper transform. Ref'd
          for both chunked grids' useChunkedReveal (Task 8) — it's the one
          scrolling root either mode uses.
          NO .scroll-mask here — a deliberate exception to the one scroll fade (listed in
          tests/scroll-mask.test.ts): the page's hero, filter bar and cards are frosted glass (.layer-surface). A mask would make this scroller a "backdrop root",
          so every frosted card inside would stop blurring the wallpaper (measured 2026-10-15: the
          hero and filter bar showed the wallpaper sharp through them on Meadow Mist). The fade
          here needs a masked wallpaper copy laid over the page (the chat's ChatEdgeFade) — an
          open question for Destin, not decided here. */}
      <div ref={scrollRef} data-tab-push className="relative flex-1 min-h-0 overflow-y-auto overflow-x-hidden flex flex-col [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
      {/* WHY no title or exit here any more (decisions "Full-screen titles", H-1, and
          "Way back to chat", H-5): the screen names itself in the band above, centred
          with its icon, and leaves by the band's light "Esc · Back to chat" (FV-6) — the same
          band Projects and Pages use. What stays is the screen's own tools: sign-in
          first (the "no obvious way to sign in" fix keeps it the first thing seen) and
          the jump to Your library at the right. */}
      <div className="flex items-center justify-between gap-2 px-3 sm:px-4 pt-3">
        <div className="flex items-center gap-2 min-w-0">
          <MarketplaceAuthChip />
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {/* panel-glass and the tighter py-1 stay as className overrides (spec
              decision 69): glass re-tiers translucency on wallpaper themes, and
              dropping it in a naive migration would make this chip opaque. */}
          {onOpenLibrary && (
            <Button
              variant="secondary"
              size="lg"
              type="button"
              onClick={onOpenLibrary}
              className="panel-glass py-1"
              aria-label="Open your library"
              title="Your library"
            >
              {/* Wide: text label. Narrow: bookmark icon. */}
              <span className="hidden sm:inline">Your library</span>
              <span className="sm:hidden inline-flex p-0.5" aria-hidden>
                <LibraryIcon className="w-4.5 h-4.5" />
              </span>
            </Button>
          )}
        </div>
      </div>

      {mode === "discovery" && mp.featured.hero && mp.featured.hero.length > 0 && (
        <div className="px-3 sm:px-4">
          <MarketplaceHero
            slots={mp.featured.hero}
            lookup={(id) => skillById.get(id)}
            onOpen={(id) => open({ kind: "skill", id })}
          />
        </div>
      )}

      <div className="px-3 sm:px-4 mt-2">
        <MarketplaceFilterBar value={filter} onChange={setFilter} />
      </div>
      {/* N4 (Destin): the marketplace's OWN refresh failed while an older list is on screen (registryError, not `error`, which also carries a failed installed-skills read). The list stays usable; the strip says it may be
          out of date and offers Try again. `mp.error` is cleared when the next load starts and only set again on failure, so
          it disappears on the next successful refresh. A screen with NOTHING loaded gets the full-screen error instead. */}
      {!!mp.registryError && !registryEmpty && (
        <div className="px-3 sm:px-4 mt-2">
          <ErrorState variant="inline" message="Couldn't refresh the marketplace, so this list may be out of date." onRetry={() => { void mp.refresh(); }} />
        </div>
      )}
      {statsFailed && (
        <div className="px-3 sm:px-4 mt-2">
          <ErrorState variant="inline" message="Couldn't load the install and like counts, so they are hidden." onRetry={() => { void stats.refresh(); }} />
        </div>
      )}

      {/* Tightened section spacing: gap-2 between rails (was gap-6) lets the
          rail's pt-3/pb-6 shadow buffers carry the visual rhythm instead of
          stacking gap + buffer + buffer between every section. mt-2 above
          keeps the filter bar visually attached to the hero. */}
      <div className="px-3 sm:px-4 mt-2 flex flex-col gap-2 pb-12">
        {mode === "discovery" ? (
          <>
            {/* Integrations rail — purpose-built cards only. Never mixed with
                skill/theme cards. Rendered above the curated picks rail so
                users see OAuth-based connections (Gmail, Drive, etc.) before
                curated plugin rails — these are the highest-value setup step.
                Hidden when the catalog hasn't loaded. */}
            {integrations.length > 0 && (
              <MarketplaceRail title="Connect your stuff" description="Bring your data in.">
                {/* WHY blocked items go last (owner, 2026-11-01): a card you cannot use should never lead the row. Stable, so the
                    registry's own order still holds inside each group. */}
                {[...integrations].sort((a, b) => Number(isIntegrationBlocked(a)) - Number(isIntegrationBlocked(b))).map((item) => {
                  // Previously IntegrationCard resolved the icon path internally;
                  // now we pass a fully-resolved URL to MarketplaceCard's iconUrl
                  // prop. The base URL is hoisted to module scope (see
                  // INTEGRATION_ICON_BASE above) so it's not rebuilt per render.
                  const resolvedIcon = item.iconUrl ? `${INTEGRATION_ICON_BASE}/${item.iconUrl}` : undefined;

                  // Shape a SkillEntry-compatible value so MarketplaceCard's
                  // discriminated union is satisfied. Integrations go through
                  // handleIntegration (via onOpen) for install/connect — the
                  // corner affordance is suppressed. handleIntegration still
                  // receives the raw `item` (with state/status/setup fields),
                  // never this synthetic shape.
                  // `category` is typed as a narrow union that doesn't include
                  // 'integrations' — the double cast through `unknown` is the
                  // documented escape hatch for this discriminated-union adapter.
                  // MarketplaceCard only reads displayName/description/id from
                  // this entry for display, so the fake category never reaches
                  // any category-sensitive code path.
                  const skillLike = {
                    id: item.slug,
                    displayName: item.displayName,
                    description: item.tagline || '',
                    category: 'integrations',
                    prompt: `/${item.slug}`,
                    source: 'marketplace',
                    type: 'plugin',
                    visibility: 'published',
                  } as unknown as SkillEntry;

                  // Width caps at 360px on desktop but shrinks to 90vw on
                  // narrow screens (splitscreen / mobile) so a single card
                  // doesn't overflow the viewport. `!` needed because the
                  // rail's `[&>*]:w-[...]` child selector outranks a plain
                  // w- class by specificity — integration cards are wider
                  // than plugin/theme cards by design.
                  return (
                    <div key={item.slug} className="shrink-0 !w-[min(360px,90vw)]">
                      <MarketplaceCard
                        item={{ kind: "skill", entry: skillLike }}
                        installed={!!item.state.installed}
                        iconUrl={resolvedIcon}
                        suppressCorner
                        statusBadge={integrationStatusBadge(item)}
                        onOpen={openIntegration}
                      />
                    </div>
                  );
                })}
              </MarketplaceRail>
            )}

            {(mp.featured.rails || []).map((rail) => {
              const items = rail.slugs
                .map((slug) => {
                  const skill = skillById.get(slug);
                  if (skill) return { kind: "skill" as const, entry: skill };
                  const theme = themeBySlug.get(slug);
                  if (theme) return { kind: "theme" as const, entry: theme };
                  return null;
                })
                .filter(Boolean) as Array<{ kind: "skill"; entry: SkillEntry } | { kind: "theme"; entry: ThemeRegistryEntryWithStatus }>;
              if (items.length === 0) return null;
              return (
                <MarketplaceRail key={rail.title} title={rail.title} description={rail.description}>
                  {items.map((item) => (
                    <MarketplaceCard
                      key={item.kind === "skill" ? item.entry.id : `theme:${item.entry.slug}`}
                      item={item}
                      installed={item.kind === "skill" && installedIds.has(item.entry.id)}
                      updateAvailable={
                        item.kind === "skill"
                          ? !!mp.updateAvailable[item.entry.id]
                          : !!mp.updateAvailable[item.entry.slug]
                      }
                      // Fix round 1 (review finding #2): was a fresh
                      // `() => open(...)` closure per row — openEntry (Task 8's
                      // own stable handler) does the identical routing from the
                      // card's own id, so it's reused here instead of a new one.
                      onOpen={openEntry}
                    />
                  ))}
                </MarketplaceRail>
              );
            })}

            {/* Bottom catalog — denser surface; ALL skills in default sort,
                drawn 50 at a time as you scroll (Task 8, render-cost
                consolidation 2026-09-18). Previously slice(0, 48) capped this
                at 48 entries, which silently hid most of the marketplace as it
                grew; drawing every entry at once after that fix stalled at
                catalog-growth scale (~58,000 page elements at stress scale).
                content-visibility:auto (the alternative PITFALLS used to
                suggest here) is retired app-wide — its implicit contain:paint
                clips card box-shadow glows (globals.css, use-entry-folding.ts).
                The chunked window keeps every entry reachable by scrolling,
                same as the removed slice(0, 48) never did. */}
            <section className="flex flex-col gap-2">
              {/* WHY 16px (text-base), not 18px: the full-screen group heading, matching the Projects view's TabHeading (projects-view-2#PV2-2; redesign backlog 14). */}
              <h3 className="text-base font-medium text-fg px-1">Explore everything</h3>
              {/* P-1 #4: loading / unreachable state under the heading. */}
              {registryState ?? (
                <MarketplaceGrid
                  dense
                  sentinel={explore.hasMore && (
                    <div ref={explore.sentinelRef} className="col-span-full h-px" aria-hidden />
                  )}
                >
                  {/* Overhaul: the grouped view — bundles and standalone items
                      only. Rows that live inside a bundle are reached through
                      the type tabs, search, or the bundle's own page. */}
                  {explore.visible.map((item) => (
                    <MarketplaceCard
                      key={item.entry.id}
                      item={item}
                      installed={isInstalled(item.entry)}
                      updateAvailable={!!mp.updateAvailable[item.entry.id]}
                      onOpen={openEntry}
                    />
                  ))}
                </MarketplaceGrid>
              )}
            </section>
          </>
        ) : (
          <section>
            {/* P-1 #4: while nothing has loaded yet, the filtered list is empty
                for the wrong reason — show the registry state, not "no match". */}
            {registryState ?? (filtered.length === 0 ? (
              /* P-1 #3: ONE empty state with a way out. Previously "0 results"
                 and "Nothing matches those filters." rendered together, and
                 there was no button to clear the chips. */
              <EmptyState
                message="Nothing matches those filters."
                action={{ label: "Clear filters", onClick: () => setFilter(emptyFilter()) }}
              />
            ) : (
              <>
                {/* filtered.length, not searchReveal.visible.length — the
                    header counts the whole match set, not just what's drawn
                    so far (Task 8). */}
                <h3 className="text-sm text-fg-dim px-1 mb-2">
                  {filtered.length} result{filtered.length === 1 ? "" : "s"}
                </h3>
                <MarketplaceGrid
                  dense
                  sentinel={searchReveal.hasMore && (
                    <div ref={searchReveal.sentinelRef} className="col-span-full h-px" aria-hidden />
                  )}
                >
                  {searchReveal.visible.map((item) => (
                    <MarketplaceCard
                      key={item.kind === "skill" ? item.entry.id : `theme:${item.entry.slug}`}
                      item={item}
                      installed={item.kind === "skill" && isInstalled(item.entry)}
                      // Overhaul: a member row says which bundle it came from;
                      // the tag jumps to the bundle's page. Fix round 1: the
                      // badge object itself now comes off `item` (built once
                      // in the `filtered` memo above) instead of being
                      // rebuilt inline here every render.
                      pluginBadge={item.kind === "skill" ? item.pluginBadge : undefined}
                      onOpen={openEntry}
                    />
                  ))}
                </MarketplaceGrid>
              </>
            ))}
          </section>
        )}
        {/* WHY only once the list has nothing left to reveal (Destin, iPhone walkthrough: "a separate button all the way
            at the very bottom of the marketplace page"): the lists grow 50 at a time as you scroll, so a button drawn
            earlier would sit mid-page and jump down with every chunk. */}
        {(mode === "discovery" ? !explore.hasMore : !searchReveal.hasMore) && <HiddenMakersButton />}
      </div>

      {detail && (
        <MarketplaceDetailOverlay
          target={detail}
          screen={detailScreen}
          onClose={() => setDetail(null)}
          onNavigate={setDetail}
          onOpenShareSheet={onOpenShareSheet}
          onOpenThemeShare={onOpenThemeShare}
        />
      )}

      {integrationDetail && (() => {
        // Platform-block detection is shared with the card; compute it inline
        // so the detail header's disabled button and its tooltip agree with
        // the card's "macOS Only" pill.
        const blocked = !!(currentPlatform && integrationDetail.platforms && integrationDetail.platforms.length > 0 && !integrationDetail.platforms.includes(currentPlatform as any));
        const blockedName = blocked && integrationDetail.platforms ? platformDisplayName(integrationDetail.platforms[0]) : null;
        return (
          <IntegrationDetailOverlay
            item={integrationDetail}
            onClose={() => { setSetupHint(null); setIntegrationDetail(null); }}
            onInstall={async () => {
              await installIntegration(integrationDetail);
              // Keep the overlay open so the setup-hint banner (set inside
              // installIntegration when postInstallCommand is present) can
              // surface the "run this command" instructions to the user.
            }}
            onConnect={async () => {
              await connectIntegration(integrationDetail);
            }}
            onUninstall={async () => {
              // Stay on the page when the uninstall failed (the toast says so); close only when it worked.
              if (await uninstallIntegration(integrationDetail)) setIntegrationDetail(null);
            }}
            statusBadge={integrationStatusBadge(integrationDetail)}
            iconUrl={integrationDetail.iconUrl ? `${INTEGRATION_ICON_BASE}/${integrationDetail.iconUrl}` : undefined}
            platformBlocked={blocked}
            platformBlockedName={blockedName}
            setupHint={setupHint?.slug === integrationDetail.slug ? setupHint : null}
            onDismissSetupHint={() => setSetupHint(null)}
            onOpenSetupSession={() => {
              setSetupHint(null);
              setIntegrationDetail(null);
              void openSetupSession(integrationDetail.displayName);
            }}
          />
        );
      })()}

      {/* Docked footer — internally position:fixed, so its placement in the
          JSX tree doesn't affect viewport pinning. */}
      <InstallingFooterStrip />
      </div>
    </div>
  );
}


/** The undo for "Hide everything from <maker>" (ReportItemButton.tsx): a button at the very bottom of the marketplace,
 *  "Hidden makers (N)", opening the list with Show again beside each name. Draws nothing until someone hides a maker.
 *  WHY a button at the bottom (Destin picked it on the report-designs deck, 2026-12-13), not the line under the search
 *  bar build 17 tried ("no. bottom of page"). */
function HiddenMakersButton() {
  const hidden = useHiddenMakers();
  const [open, setOpen] = useState(false);
  if (hidden.length === 0 && !open) return null;
  return (
    <div className="flex justify-center pt-4">
      <Button variant="secondary" size="sm" onClick={() => setOpen(true)} disabled={hidden.length === 0}>
        Hidden makers ({hidden.length})
      </Button>
      <Dialog open={open} onClose={() => setOpen(false)} title="Hidden makers" size="prompt"
        noScreen="Appears only after a maker is hidden; MarketplaceScreen.test.tsx covers it">
        <p className="text-xs text-fg-dim mb-3">Their items don't show in the marketplace on this device.</p>
        <div className="flex flex-col gap-2">
          {hidden.map((maker) => (
            <SettingRow key={maker} variant="item" title={maker}
              control={<Button variant="secondary" size="sm" onClick={() => showMaker(maker)} aria-label={`Show items from ${maker} again`}>Show again</Button>} />
          ))}
          {/* The last name shown again leaves the list open on this line rather than vanishing under the finger. */}
          {hidden.length === 0 && <p className="text-sm text-fg-muted text-center py-2">Nothing hidden.</p>}
        </div>
      </Dialog>
    </div>
  );
}
