// Full-screen marketplace. No chips or search = hero + rails + bottom grid; any = filtered grid only.

import { usePhoneLayout } from '../../hooks/use-phone-layout';
import { useCallback, useMemo, useRef, useState, useEffect } from "react";
import { useChunkedReveal } from "../../hooks/use-chunked-reveal";
import { useMarketplace } from "../../state/marketplace-context";
import MarketplaceHero from "./MarketplaceHero";
import { automaticRows, compareBy, isShowcased, topicsOf, type Rankable, type Topics } from "../../../shared/marketplace-finding";
import { partRef } from "../../../shared/plugin-parts";
import MarketplaceFilterBar, {
  type FilterState, type TypeChip, emptyFilter, isActive,
} from "./MarketplaceFilterBar";
import { catalogType, isInstallableSource } from "../../../shared/catalog-types";
import MarketplaceRail from "./MarketplaceRail";
import MarketplaceCard from "./MarketplaceCard";
import MarketplaceGrid from "./MarketplaceGrid";
import MarketplaceDetailOverlay, { type DetailTarget } from "./MarketplaceDetailOverlay";
import WallpaperBackdrop from "../WallpaperBackdrop";
import InstallingFooterStrip from "./InstallingFooterStrip";
import { showMaker, useHiddenMakers } from "../../state/hidden-makers";
import MarketplaceAuthChip from "./MarketplaceAuthChip";
import { Button, Callout, Dialog, EmptyState, ErrorState, LoadingState, ScreenError, SettingRow } from "../ui";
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
import { useUpdates } from "../../state/updates-store";
import UpdateCount from "./UpdateCount";
import { OPEN_MARKETPLACE_EVENT } from "../../state/raise-notice";
import MarketplacePages, { takePagesTabAsk, usePagesBrowse } from "./MarketplacePages";
import { pagesOffered } from "../pages/pages-offered";
import { PagesIcon } from "../pages/page-icons";
import { useDrawnSlot } from '../pages/sharing/share-drawing-tray';

import { IntegrationDetailOverlay, type IntegrationCardItem } from "./IntegrationDetailOverlay";
import { useNetworkOnline } from "../../hooks/useNetworkOnline";
import { announceFailed } from '../../utils/announce';

// Integration icons are served from the marketplace repo's integrations/icons/.
const INTEGRATION_MARKETPLACE_BRANCH = 'master';
const INTEGRATION_ICON_BASE = `https://raw.githubusercontent.com/itsdestin/wecoded-marketplace/${INTEGRATION_MARKETPLACE_BRANCH}/integrations`;

// Photo-only: which practice item each `marketplace/detail/<kind>` screen opens ('' = plain).
const SHOOT_DETAIL_IDS: Record<string, string> = {
  '': 'civic-report',
  bundle: 'superpowers',
  member: 'superpowers/brainstorming',
  caution: 'browser-use',
  connection: 'mcp-registry/io.github.modelcontextprotocol/filesystem',
  install: 'browser-use',
  // An installed plugin YouCoded turned off.
  'turned-off': 'tab-tidy',
};

type Listed =
  | { kind: "skill"; entry: SkillEntry; pluginBadge?: { name: string; onClick: () => void } }
  | { kind: "theme"; entry: ThemeRegistryEntryWithStatus };

interface Props {
  onExit(): void;
  // The top band carries the Settings button, so this needs App's settings state.
  settingsOpen: boolean;
  onToggleSettings: () => void;
  settingsBadge?: boolean;
  settingsDangerBadge?: boolean;
  onOpenLibrary?(): void;
  // ShareSheet is owned by App.tsx so it layers above this screen.
  onOpenShareSheet?(skillId: string): void;
  onOpenThemeShare?(themeSlug: string): void;
  initialTypeChip?: TypeChip;
  // Open this plugin's detail on mount; onDetailConsumed clears it so re-entry does not reopen.
  initialDetailId?: string;
  onDetailConsumed?: () => void;
  /** Opens the new-chat dialog with `initialInput` waiting in the message box, unsent. */
  onAskAssistant?(request: { title: string; subtitle: string; initialInput: string }): void;
}

export default function MarketplaceScreen({
  onExit, settingsOpen, onToggleSettings, settingsBadge, settingsDangerBadge, onOpenLibrary, onOpenShareSheet, onOpenThemeShare, initialTypeChip, initialDetailId, onDetailConsumed, onAskAssistant,
}: Props) {
  const phonePage = usePhoneLayout();
  const mp = useMarketplace();
  const updates = useUpdates();
  // Without community totals the chips vanish, which reads as "nobody installed anything", so
  // a load error is shown.
  const stats = useMarketplaceStats();
  // The strips are one line each, so the raw reason goes to the log.
  useEffect(() => { if (mp.registryError) console.warn('[marketplace] refresh failed:', plainMessage(mp.registryError)); }, [mp.registryError]);
  useEffect(() => { if (stats.error) console.warn('[marketplace] counts failed to load:', plainMessage(stats.error)); }, [stats.error]);
  const statsFailed = !!stats.error && Object.keys(stats.plugins).length === 0 && Object.keys(stats.themes).length === 0;
  // Offline, one line says so and the per-part errors it would explain stay hidden.
  const offline = !useNetworkOnline();
  const wasOffline = useRef(false);
  const currentPlatform = useCurrentPlatform();
  const isPhoneDevice = deviceNoun() === 'phone';
  const [filter, setFilter] = useState<FilterState>(() => {
    const f = emptyFilter();
    if (initialTypeChip) f.type = initialTypeChip;
    return f;
  });
  const [detail, setDetail] = useState<DetailTarget | null>(null);
  // Photo-only build: a DRAWN pages-sharing design can fill the area under the band. Always null in the real app (share-drawing-tray.ts).
  const drawn = useDrawnSlot('marketplace');
  const withPages = pagesOffered();
  const [pagesAsked] = useState(takePagesTabAsk);
  const [onPages, setOnPages] = useState(() => pagesAsked && withPages);
  const pages = usePagesBrowse(withPages);
  // Back online: read again what failed or was held back while offline.
  useEffect(() => {
    if (offline) { wasOffline.current = true; return; }
    if (!wasOffline.current) return;
    wasOffline.current = false;
    void mp.refresh();
    void stats.refresh();
    pages.retry();
  }, [offline]); // eslint-disable-line react-hooks/exhaustive-deps
  useScreenOpen('marketplace/pages', () => setOnPages(true));
  // Asked for while this screen is already open (Pages raised over it on a phone).
  useEffect(() => {
    const onAsk = () => { if (takePagesTabAsk() && withPages) setOnPages(true); };
    window.addEventListener(OPEN_MARKETPLACE_EVENT, onAsk);
    return () => window.removeEventListener(OPEN_MARKETPLACE_EVENT, onAsk);
  }, [withPages]);
  // Photo-only: `shoot` opens a tab, search or detail by name.
  useScreenOpen('marketplace/skills', () => setFilter({ ...emptyFilter(), type: 'plugin' }));
  useScreenOpen('marketplace/refresh-failed', () => { setFilter({ ...emptyFilter(), type: 'plugin' }); void mp.refresh(); });
  useScreenOpen('marketplace/themes', () => setFilter({ ...emptyFilter(), type: 'theme' }));
  useScreenOpen('marketplace/search', () => setFilter({ ...emptyFilter(), query: 'civic' }));
  // Photo-only: `detailScreen` is the mark the popup carries, one per kind of detail page.
  const [detailScreen, setDetailScreen] = useState<string | undefined>(undefined);
  useScreenOpen('marketplace/detail', (sub) => {
    setDetailScreen(sub ? `marketplace/detail/${sub}` : undefined);
    setDetail({ kind: 'skill', id: SHOOT_DETAIL_IDS[sub ?? ''] ?? 'civic-report' });
    // `install` presses Install, to show the practice backend's failing and slow states.
    if (sub === 'install') mp.installSkill(SHOOT_DETAIL_IDS.install).catch(() => undefined);
  }, Object.keys(SHOOT_DETAIL_IDS).filter(Boolean));
  useScreenOpen('marketplace/theme-detail', (sub) => {
    setDetailScreen(sub ? `marketplace/theme-detail/${sub}` : undefined);
    // `builtin`: a theme that ships in the app (Apply only).
    setDetail({ kind: 'theme', slug: sub === 'builtin' ? 'youcoded-night' : sub === 'not-installed' || sub === 'install' ? 'cotton-candy-sky' : 'meadow-mist' });
    if (sub === 'install') mp.installTheme('cotton-candy-sky').catch(() => undefined);
  }, ['not-installed', 'install', 'builtin']);
  const [integrations, setIntegrations] = useState<IntegrationCardItem[]>([]);
  // Integrations are not in mp.skillEntries, so they have their own detail overlay.
  const [integrationDetail, setIntegrationDetail] = useState<IntegrationCardItem | null>(null);
  useScreenOpen('marketplace/integration-detail', () => {
    const match = integrations.find((it) => it.slug === 'google-workspace') ?? integrations[0];
    if (match) setIntegrationDetail(match);
  });
  // The post-install command is shown to copy, and "Open new setup session" puts it in a new chat's message box unsent:
  // typing it into a starting terminal raced the CLI's boot and left blank sessions.
  const [setupHint, setSetupHint] = useState<{ slug: string; displayName: string; command: string } | null>(null);
  const [hintDismissed, setHintDismissed] = useState(false);

  // Opens once, then tells the parent to clear its state.
  useEffect(() => {
    if (initialDetailId) {
      setDetail({ kind: "skill", id: initialDetailId });
      onDetailConsumed?.();
    }
  }, [initialDetailId, onDetailConsumed]);

  // A missing namespace (older backend) just leaves the rail empty.
  useEffect(() => {
    const api = window.claude.integrations;
    if (!api?.list) return;
    api.list().then((items: IntegrationCardItem[]) => setIntegrations(items || []))
       .catch(() => setIntegrations([]));
  }, []);

  // Returns the fresh list so the open detail page (which holds its own copy) can update;
  // null = could not read, and the caller says so.
  const refreshIntegrations = async (): Promise<IntegrationCardItem[] | null> => {
    try {
      const items: IntegrationCardItem[] = (await window.claude.integrations.list()) || [];
      setIntegrations(items);
      setIntegrationDetail((prev) => (prev ? items.find((it) => it.slug === prev.slug) ?? prev : prev));
      return items;
    } catch (e) {
      console.warn('[marketplace] integrations list refresh failed:', e);
      return null;
    }
  };

  const isIntegrationBlocked = (item: IntegrationCardItem): boolean =>
    !!(currentPlatform && item.platforms && item.platforms.length > 0 && !item.platforms.includes(currentPlatform as any));
  const integrationStatusBadge = (item: IntegrationCardItem): { text: string; tone: 'ok' | 'warn' | 'err' | 'neutral' | 'locked' } => {
    // Platform lock overrides state. A still-unknown platform (null) is not blocked, to avoid a flash.
    if (currentPlatform && item.platforms && item.platforms.length > 0 && !item.platforms.includes(currentPlatform as any)) {
      // WHY sentence case in the string: the pill applies no uppercase. A phone says "this device"
      // because "macOS only" reads as a fact about someone else's computer.
      return { text: isPhoneDevice ? "Can't run on this device" : `${platformDisplayName(item.platforms[0])} only`, tone: 'locked' };
    }
    if (item.status === 'planned') return { text: 'Coming soon', tone: 'neutral' };
    if (item.status === 'deprecated') return { text: 'Deprecated', tone: 'neutral' };
    const s = item.state;
    if (s.error) return { text: 'Error', tone: 'err' };
    if (s.connected) return { text: 'Connected', tone: 'ok' };
    if (s.installed) return { text: 'Needs sign-in', tone: 'warn' };
    return { text: 'Not installed', tone: 'neutral' };
  };

  // WHY the ordinary new-chat dialog: it starts on the person's own model, and the command waits unsent in the
  // message box. A session created here opened a Claude Code chat they may have no sign-in for, with nothing typed.
  const openSetupChat = (displayName: string, command: string) => onAskAssistant?.({
    title: `Set up ${displayName}`,
    subtitle: 'Pick which model runs the setup. The command waits in the message box until you send it.',
    initialInput: command,
  });

  const showSetupHint = (item: IntegrationCardItem, command: string) => {
    setHintDismissed(false);
    setSetupHint({ slug: item.slug, displayName: item.displayName, command });
  };

  const installIntegration = async (item: IntegrationCardItem) => {
    if (item.status !== "available") return;
    let result: any;
    try { result = await window.claude.integrations.install(item.slug); }
    catch (e) { announceFailed(`install ${item.displayName}`, e); return; }
    // A refused install is recorded by main and shows on the detail page after the re-read.
    if ((await refreshIntegrations()) === null) announceFailed('refresh the integrations list');
    if (result?.postInstallCommand) showSetupHint(item, result.postInstallCommand);
  };

  const connectIntegration = async (item: IntegrationCardItem) => {
    let result: any;
    try { result = await window.claude.integrations.connect(item.slug); }
    catch (e) { announceFailed(`connect ${item.displayName}`, e); return; }
    // Main does not record a refused connect, so it is said here.
    if (result?.error) announceFailed(`connect ${item.displayName}`, result.error);
    if ((await refreshIntegrations()) === null) announceFailed('refresh the integrations list');
    if (result?.postInstallCommand) {
      // The new-chat box can be closed without using it, so the page keeps the command too.
      showSetupHint(item, result.postInstallCommand);
      openSetupChat(item.displayName, result.postInstallCommand);
    }
  };

  const uninstallIntegration = async (item: IntegrationCardItem) => {
    try { await window.claude.integrations.uninstall(item.slug); }
    catch (e) { announceFailed(`uninstall ${item.displayName}`, e); return false; }
    if ((await refreshIntegrations()) === null) announceFailed('refresh the integrations list');
    setSetupHint((prev) => (prev?.slug === item.slug ? null : prev));
    return true;
  };

  // ESC and Android back exit. An open detail overlay registers later, so it closes first.
  useEscClose(true, onExit);
  // A search or picked filter is one layer above the screen: the first press clears it. The kind the screen
  // was opened on is where clearing returns, so it is never a press of its own.
  const restFilter = { ...emptyFilter(), type: filter.type === initialTypeChip ? initialTypeChip ?? null : null };
  useEscClose(isActive(filter) && JSON.stringify(filter) !== JSON.stringify(restFilter), () => setFilter(restFilter));

  const mode: "discovery" | "search" = isActive(filter) ? "search" : "discovery";
  // Installed entries may be bare plugin ids or namespaced skills ("plugin:skill" with
  // pluginName); the bare one is dropped when skills are scanned, so match pluginName too.
  const installedIds = useMemo(() => {
    const ids = new Set<string>();
    for (const s of mp.installedSkills) {
      if (s.id) ids.add(s.id);
      if (s.pluginName) ids.add(s.pluginName);
    }
    return ids;
  }, [mp.installedSkills]);

  // A bundle member counts as installed when its bundle is: there is no per-item install.
  const isInstalled = (s: SkillEntry): boolean => {
    if (installedIds.has(s.id)) return true;
    const parent = s.catalog?.partOf?.id;
    if (!parent || !installedIds.has(parent)) return false;
    // A bundle installed in part holds only the parts it lists.
    const parts = mp.packages?.[parent]?.parts;
    return !parts || parts.includes(partRef(s) ?? '');
  };

  // One answer for every list: a rail, the grid and search results showed different marks.
  const marks = (item: Listed) => ({
    installed: item.kind === "skill" ? isInstalled(item.entry) : !!item.entry.installed,
    updateAvailable: !!mp.updateAvailable[item.kind === "skill" ? item.entry.id : item.entry.slug],
  });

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

  // Prefer the curated picks rail, else all rails. WHY both names: the registry is fetched live
  // and may still use the old title.
  const pickSlugs = useMemo(() => {
    const rails = mp.featured.rails || [];
    const named = rails.find((r) => ["editor's choice", "destin's picks"].includes(r.title.toLowerCase()));
    const source = named ? [named] : rails;
    return new Set(source.flatMap((r) => r.slugs));
  }, [mp.featured.rails]);

  // Below the quality bar stays findable: searching and "Show everything" reach the whole store.
  const [everything, setEverything] = useState(false);
  const factsOf = useCallback((item: Listed): Rankable & Topics => {
    if (item.kind === "theme") {
      const t = item.entry;
      const likes = stats.themes[t.slug];
      return { name: t.name, picked: pickSlugs.has(t.slug), checked: true, installs: likes?.installs, added: t.updated, jobs: [], areas: [], coding: false };
    }
    const e = item.entry;
    const st = stats.plugins[e.id];
    const votes = (st?.thumbs_up ?? 0) + (st?.thumbs_down ?? 0);
    return {
      name: e.displayName, picked: pickSlugs.has(e.id), builtByUs: e.catalog?.origin.tier === "youcoded",
      checked: e.catalog?.scan.status === "checked", installs: st?.installs ?? e.installs,
      rating: votes ? (st!.thumbs_up ?? 0) / votes : undefined, ratings: votes, added: e.publishedAt ?? e.updatedAt,
      ...topicsOf(e),
    };
  }, [stats.plugins, stats.themes, pickSlugs]);
  // Sorting asks for the same row's facts many times over ~4800 rows: work each out once.
  const facts = useMemo(() => {
    const cache = new WeakMap<object, Rankable & Topics>();
    return (item: Listed): Rankable & Topics => {
      let hit = cache.get(item.entry);
      if (!hit) cache.set(item.entry, hit = factsOf(item));
      return hit;
    };
  }, [factsOf]);
  const showcased = useCallback((s: SkillEntry) => isInstalled(s) || isShowcased(s, isInstallableSource(s), pickSlugs.has(s.id)), [installedIds, pickSlugs]);

  const filtered = useMemo(() => {
    if (mode !== "search") return { list: [] as Listed[], hidden: 0, otherAudience: 0 };
    const q = filter.query.trim().toLowerCase();
    const picksOnly = filter.view === "picks";
    // Typed words search the whole store; only the dropdowns narrow it.
    const narrowed = !q && !picksOnly;
    let hidden = 0;
    let otherAudience = 0;

    const skillPass = (s: SkillEntry): boolean => {
      // A type tab or typed search shows bundle members too; chips alone keep the grouped view.
      if (filter.type !== null) {
        if (filter.type === "theme") return false;
        if (catalogType(s.catalog) !== filter.type) return false;
      } else if (s.catalog?.partOf && !q) {
        return false;
      }
      if (picksOnly && !pickSlugs.has(s.id)) return false;
      const topics = topicsOf(s);
      if (filter.job && !topics.jobs.includes(filter.job)) return false;
      if (filter.area && !topics.areas.includes(filter.area)) return false;
      if (q) {
        const hay = `${s.displayName} ${s.description} ${s.tagline || ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      } else if (filter.audience !== "all" && filter.job !== "Coding tools" && topics.coding !== (filter.audience === "coding")) {
        if (filter.audience === "everyday") otherAudience += 1;
        return false;
      }
      if (narrowed && !showcased(s)) { hidden += 1; if (!everything) return false; }
      return true;
    };
    const themePass = (t: ThemeRegistryEntryWithStatus): boolean => {
      if (filter.type !== null && filter.type !== "theme") return false;
      if (picksOnly && !pickSlugs.has(t.slug)) return false;
      if (filter.job || filter.area) return false; // themes have no topics
      if (q) {
        const hay = `${t.name} ${t.description || ""}`.toLowerCase();
        if (!hay.includes(q)) return false;
      } else if (filter.audience === "coding") return false;
      return true;
    };

    const combined: Listed[] = [
      ...mp.skillEntries.filter(skillPass).map((entry) => ({
        kind: "skill" as const,
        entry,
        // WHY built here: a fresh `pluginBadge` object per render would defeat the card's memo.
        pluginBadge: entry.catalog?.partOf ? {
          name: `Part of ${entry.catalog.partOf.displayName}`,
          onClick: () => setDetail({ kind: "skill", id: entry.catalog!.partOf!.id }),
        } : undefined,
      })),
      ...mp.themeEntries.filter(themePass).map((entry) => ({ kind: "theme" as const, entry })),
    ];
    const compare = compareBy(filter.sort);
    combined.sort((a, b) => compare(facts(a), facts(b)));
    return { list: combined, hidden, otherAudience };
  }, [mode, filter, mp.skillEntries, mp.themeEntries, pickSlugs, facts, showcased, everything]);

  const open = (t: DetailTarget) => setDetail(t);

  // MarketplaceCard is memoized: every row needs this same onOpen. The card passes back its own
  // id (`theme:<slug>` for themes).
  const openEntry = useCallback((id: string) => {
    setDetail(id.startsWith("theme:") ? { kind: "theme", slug: id.slice("theme:".length) } : { kind: "skill", id });
  }, []);

  // Same for integrations: one stable handler that looks the item up by slug.
  const openIntegration = useCallback((slug: string) => {
    const match = integrations.find((it) => it.slug === slug);
    if (match) setIntegrationDetail(match);
  }, [integrations]);

  // Both chunked grids scroll this one container.
  const scrollRef = useRef<HTMLDivElement>(null);
  // WHY memoized: a fresh `item` object per render would redraw every card on each install click.
  const browse = useMemo(() => {
    const top = mp.skillEntries.filter((s) => !s.catalog?.partOf);
    const bar = top.filter((s) => showcased(s) && !topicsOf(s).coding).map((entry) => ({ kind: "skill" as const, entry }));
    const compare = compareBy("recommended");
    bar.sort((a, b) => compare(facts(a), facts(b)));
    const items = everything ? [...bar, ...top.filter((s) => !(showcased(s) && !topicsOf(s).coding)).map((entry) => ({ kind: "skill" as const, entry }))] : bar;
    return { items, hidden: top.length - bar.length, rows: automaticRows(bar, facts, Date.now()) };
  }, [mp.skillEntries, facts, showcased, everything]);
  // Reset on the filter's values only, never install state, so installing mid-scroll does not
  // collapse the list.
  const filterKey = JSON.stringify(filter);
  const explore = useChunkedReveal(browse.items, {
    resetKey: filterKey,
    rootRef: scrollRef,
    active: mode === "discovery",
    // This grid sits under the featured rows: 50 cards nobody could see were built on every open.
    firstChunk: 8,
  });
  const searchReveal = useChunkedReveal(filtered.list, {
    resetKey: filterKey,
    rootRef: scrollRef,
    active: mode === "search",
  });

  // Show loading/error only while nothing has loaded: `loading` also flips on every refresh.
  // Built-in themes are always listed, so they do not count as "loaded".
  const registryEmpty = mp.skillEntries.length === 0 && !mp.themeEntries.some(t => !t.isBuiltin);
  const registryState = registryEmpty && mp.loading
    ? <LoadingState what="the marketplace" />
    : registryEmpty && offline
      ? <EmptyState message="Nothing is saved to browse offline yet." />
    : registryEmpty && mp.error
      // Full-screen error when nothing loaded; the raw message goes under Details.
      ? <ScreenError title="The marketplace couldn't load" message="Your installed plugins and themes still work." details={mp.error} onRetry={() => { void mp.refresh(); }} />
      : null;

  return (
    // The band stays put while the body scrolls. data-tab-scope/data-tab-push let the phone tab
    // bar hide the part of the page it rises over.
    <div data-tab-scope data-swipe-away={phonePage ? '' : undefined} className={`fixed inset-0 z-40 flex flex-col${phonePage ? ' phone-page' : ''}`}>
      {/* Marked once the catalog loaded, so a picture never shows the spinner. */}
      {!mp.loading && <ScreenMark name="marketplace" />}
      {!mp.loading && !filter.query && filter.type === 'plugin' && <ScreenMark name="marketplace/skills" />}
      {!mp.loading && !filter.query && filter.type === 'theme' && <ScreenMark name="marketplace/themes" />}
      {!mp.loading && filter.query.trim() !== '' && <ScreenMark name="marketplace/search" />}
      {onPages && pages.browse.kind === 'ready' && <ScreenMark name="marketplace/pages" />}
      {/* Outside the scroller, so the wallpaper stays pinned. */}
      <WallpaperBackdrop />
      <ScreenBand
        settingsOpen={settingsOpen}
        onToggleSettings={onToggleSettings}
        settingsBadge={settingsBadge}
        settingsDangerBadge={settingsDangerBadge}
        // Lights the phone bar's Marketplace tab when Pages is hidden.
        active="marketplace"
        icon={<MarketplaceIcon />}
        title={<span className="truncate">Marketplace</span>}
        onBack={onExit}
      />
      {/* NO .scroll-mask here (a listed exception in tests/scroll-mask.test.ts): a mask makes this a
          "backdrop root", and the frosted hero, filter bar and cards stop blurring the wallpaper. */}
      {drawn}
      <div ref={scrollRef} data-tab-push className={`relative flex-1 min-h-0 overflow-y-auto overflow-x-hidden flex flex-col [scrollbar-width:none] [&::-webkit-scrollbar]:hidden${drawn ? ' hidden' : ''}`}>
      {/* Title and exit live in the band above; only this screen's own tools go here, sign-in first. */}
      <div className="flex items-center justify-between gap-2 px-3 sm:px-4 pt-3">
        <div className="flex items-center gap-2 min-w-0">
          <MarketplaceAuthChip />
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {/* panel-glass: without it this chip is opaque on wallpaper themes. */}
          {onOpenLibrary && (
            <Button
              variant="secondary"
              size="lg"
              type="button"
              onClick={onOpenLibrary}
              className="panel-glass py-1 relative"
              aria-label="Open your library"
              title="Your library"
            >
              <span className="hidden sm:inline">Your library</span>
              <span className="sm:hidden inline-flex p-0.5" aria-hidden>
                <LibraryIcon className="w-4.5 h-4.5" />
              </span>
              <UpdateCount count={updates.length} />
            </Button>
          )}
        </div>
      </div>

      {!onPages && mode === "discovery" && mp.featured.hero && mp.featured.hero.length > 0 && (
        <div className="px-3 sm:px-4">
          <MarketplaceHero
            slots={mp.featured.hero}
            lookup={(id) => skillById.get(id)}
            onOpen={(id) => open({ kind: "skill", id })}
          />
        </div>
      )}

      <div className="px-3 sm:px-4 mt-2">
        <MarketplaceFilterBar value={filter} onChange={setFilter} pagesTab={withPages ? {
          active: onPages, icon: <PagesIcon className="w-4 h-4" />, onPick: () => setOnPages(true), onLeave: () => setOnPages(false),
          count: pages.browse.kind === 'ready' && pages.browse.pages ? pages.browse.pages.length : null,
        } : undefined} />
      </div>
      {/* Our own refresh failed while an older list is showing (`registryError`, not `error`, which
          also covers installed-skills reads). */}
      {offline && (
        <div className="px-3 sm:px-4 mt-2">
          {/* The panel behind: on a wallpaper theme the notice's tint alone leaves its words on the picture. */}
          <div className="layer-surface">
            <Callout tone="info">You&apos;re offline. Browsing shows what was saved; installing needs the internet.</Callout>
          </div>
        </div>
      )}
      {!offline && !!mp.registryError && !registryEmpty && (
        <div className="px-3 sm:px-4 mt-2">
          <ErrorState variant="inline" message="Couldn't refresh the marketplace, so this list may be out of date." onRetry={() => { void mp.refresh(); }} />
        </div>
      )}
      {!offline && statsFailed && (
        <div className="px-3 sm:px-4 mt-2">
          <ErrorState variant="inline" message="Couldn't load the install and like counts, so they are hidden." onRetry={() => { void stats.refresh(); }} />
        </div>
      )}

      {/* Small gap: each rail's pt-3/pb-6 shadow buffers already space the sections. */}
      <div className="px-3 sm:px-4 mt-2 flex flex-col gap-2 pb-12">
        {onPages ? (
          <MarketplacePages browse={pages.browse} retry={pages.retry} query={filter.query} />
        ) : mode === "discovery" ? (
          <>
            {/* Integrations rail, above the curated rails: connecting is the highest-value setup step. */}
            {integrations.length > 0 && (
              <MarketplaceRail title="Connect your stuff" description="Bring your data in.">
                {/* Blocked cards go last (stable sort): an unusable card never leads the row. */}
                {[...integrations].sort((a, b) => Number(isIntegrationBlocked(a)) - Number(isIntegrationBlocked(b))).map((item) => {
                  const resolvedIcon = item.iconUrl ? `${INTEGRATION_ICON_BASE}/${item.iconUrl}` : undefined;

                  // A SkillEntry-shaped adapter for MarketplaceCard, which reads only name/description/id from
                  // it; hence the fake category and the double cast.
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

                  // `!` beats the rail's `[&>*]:w-[...]` child selector.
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
                      {...marks(item)}
                      onOpen={openEntry}
                    />
                  ))}
                </MarketplaceRail>
              );
            })}

            {/* Rows that fill themselves. Hand-picked rows stay above them. */}
            {browse.rows.map((row) => (
              <MarketplaceRail key={row.title} title={row.title}>
                {row.items.map((item) => (
                  <MarketplaceCard
                    key={item.entry.id}
                    item={item}
                    {...marks(item)}
                    onOpen={openEntry}
                  />
                ))}
              </MarketplaceRail>
            ))}

            {/* Every skill, chunked: a fixed cap would hide part of the catalog. No content-visibility:auto,
                its paint containment clips card glows. */}
            <section className="flex flex-col gap-2">
              {!registryEmpty && <h3 className="text-base font-medium text-fg px-1">Explore</h3>}
              {everything && <ShowEverything hidden={browse.hidden} everything onChange={setEverything} />}
              {registryState ?? (registryEmpty ? (
                <EmptyState
                  message="The marketplace has nothing to show right now."
                  action={{ label: "Try again", onClick: () => { void mp.refresh(); } }}
                />
              ) : (
                <MarketplaceGrid
                  sentinel={explore.hasMore && (
                    <div ref={explore.sentinelRef} className="col-span-full h-px" aria-hidden />
                  )}
                >
                  {/* Bundles and standalone items only. */}
                  {explore.visible.map((item) => (
                    <MarketplaceCard
                      key={item.entry.id}
                      item={item}
                      {...marks(item)}
                      onOpen={openEntry}
                    />
                  ))}
                </MarketplaceGrid>
              ))}
              {!everything && !explore.hasMore && <ShowEverything hidden={browse.hidden} everything={false} onChange={setEverything} />}
            </section>
          </>
        ) : (
          <section>
            {filtered.otherAudience > 0 && (
              <div className="flex justify-center pb-2">
                <Button variant="secondary" size="sm" onClick={() => setFilter({ ...filter, audience: "all" })}>
                  Include coding ({filtered.otherAudience} more)
                </Button>
              </div>
            )}
            {/* While nothing has loaded, show the registry state, not "no match". */}
            {registryState ?? (filtered.list.length === 0 ? (
              <>
                <EmptyState
                  message="Nothing matches those filters."
                  action={{ label: "Clear filters", onClick: () => setFilter(emptyFilter()) }}
                  // Keeps the second button beside the first when one follows.
                  className={onAskAssistant && filter.query.trim() ? 'pb-2' : ''}
                />
                {onAskAssistant && filter.query.trim() && (
                  <div className="flex justify-center">
                    <Button variant="secondary" size="sm" onClick={() => onAskAssistant({
                      title: 'Ask your assistant',
                      subtitle: 'Pick which model to ask. Your request waits in the message box until you send it.',
                      initialInput: `I searched the Marketplace for "${filter.query.trim()}" and found nothing. Can you help me with it yourself?`,
                    })}>Ask your assistant instead</Button>
                  </div>
                )}
                <ShowEverything hidden={filtered.hidden} everything={everything} onChange={setEverything} />
              </>
            ) : (
              <>
                {/* The whole match count, not just what is drawn. */}
                <h3 className="text-sm text-fg-dim px-1 mb-2">
                  {filtered.list.length} result{filtered.list.length === 1 ? "" : "s"}
                </h3>
                {everything && <ShowEverything hidden={filtered.hidden} everything onChange={setEverything} />}
                <MarketplaceGrid
                  sentinel={searchReveal.hasMore && (
                    <div ref={searchReveal.sentinelRef} className="col-span-full h-px" aria-hidden />
                  )}
                >
                  {searchReveal.visible.map((item) => (
                    <MarketplaceCard
                      key={item.kind === "skill" ? item.entry.id : `theme:${item.entry.slug}`}
                      item={item}
                      {...marks(item)}
                      // A member row names its bundle; the tag opens the bundle's page.
                      pluginBadge={item.kind === "skill" ? item.pluginBadge : undefined}
                      onOpen={openEntry}
                    />
                  ))}
                </MarketplaceGrid>
                {!everything && !searchReveal.hasMore && <ShowEverything hidden={filtered.hidden} everything={everything} onChange={setEverything} />}
              </>
            ))}
          </section>
        )}
        {/* Only once nothing is left to reveal, or the button would sit mid-page and jump down. */}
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
        // Same platform check as the card, so button, tooltip and pill agree.
        const blocked = !!(currentPlatform && integrationDetail.platforms && integrationDetail.platforms.length > 0 && !integrationDetail.platforms.includes(currentPlatform as any));
        const blockedName = blocked && integrationDetail.platforms ? platformDisplayName(integrationDetail.platforms[0]) : null;
        // Read from the entry, not only from the last Install or Connect: the command must survive closing the page.
        const { slug, displayName, state, setup, status } = integrationDetail;
        const pending = !blocked && status === 'available' && state.installed && !state.connected ? setup.postInstallCommand : undefined;
        const hint = hintDismissed ? null
          : setupHint?.slug === slug ? setupHint
          : pending ? { slug, displayName, command: pending } : null;
        return (
          <IntegrationDetailOverlay
            item={integrationDetail}
            onClose={() => { setSetupHint(null); setHintDismissed(false); setIntegrationDetail(null); }}
            onInstall={async () => {
              await installIntegration(integrationDetail);
              // Stay open: the setup-hint banner shows here.
            }}
            onConnect={async () => {
              await connectIntegration(integrationDetail);
            }}
            onUninstall={async () => {
              if (await uninstallIntegration(integrationDetail)) setIntegrationDetail(null);
            }}
            statusBadge={integrationStatusBadge(integrationDetail)}
            iconUrl={integrationDetail.iconUrl ? `${INTEGRATION_ICON_BASE}/${integrationDetail.iconUrl}` : undefined}
            platformBlocked={blocked}
            platformBlockedName={blockedName}
            setupHint={hint}
            onDismissSetupHint={() => setHintDismissed(true)}
            onOpenSetupSession={() => {
              if (hint) openSetupChat(displayName, hint.command);
            }}
          />
        );
      })()}

      {/* position:fixed, so placement here does not matter. */}
      <InstallingFooterStrip />
      </div>
    </div>
  );
}


/** The way below the quality bar: unchecked, barely described and not-installable listings. */
function ShowEverything({ hidden, everything, onChange }: { hidden: number; everything: boolean; onChange(next: boolean): void }) {
  if (hidden === 0) return null;
  return (
    <div className="flex justify-center pt-4">
      <Button variant="secondary" size="sm" onClick={() => onChange(!everything)}>
        {everything ? "Show the best only" : `Show everything (${hidden} more)`}
      </Button>
    </div>
  );
}

/**
 * The undo for "Hide everything from <maker>" (ReportItemButton.tsx). Draws nothing until
 * someone hides a maker.
 */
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
          {/* Keep the list open on this line after the last name is shown again. */}
          {hidden.length === 0 && <p className="text-sm text-fg-muted text-center py-2">Nothing hidden.</p>}
        </div>
      </Dialog>
    </div>
  );
}
