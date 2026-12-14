// Your library — management destination. Favorites + Installed + Updates.
// Shares MarketplaceProvider with MarketplaceScreen (per design doc — do
// not fork the context; install/uninstall must mutate one source of truth).

import { usePhoneLayout } from '../../hooks/use-phone-layout';
import React, { useCallback, useMemo, useState, useEffect } from "react";
import { useMarketplace } from "../../state/marketplace-context";
import { useEscClose } from "../../hooks/use-esc-close";
import { ScreenBand } from "../ScreenBand";
import { LibraryIcon, MarketplaceIcon } from "../screen-icons";
import { Button, EmptyState, ErrorState, ScreenError, LoadingState, SegmentedTabs, SegmentedTabLabel, PluginIcon, PaletteIcon } from "../ui";
import MarketplaceCard from "../marketplace/MarketplaceCard";
import WallpaperBackdrop from "../WallpaperBackdrop";
import MarketplaceGrid from "../marketplace/MarketplaceGrid";
import MarketplaceDetailOverlay, {
  type DetailTarget,
} from "../marketplace/MarketplaceDetailOverlay";
import type { SkillEntry } from "../../../shared/types";
import { plainMessage } from "../../utils/ipc-error";
import { useScreenOpen, ScreenMark } from '../../shoot-mode';

interface Props {
  onExit(): void;
  // The band across the top (ScreenBand) carries the app's Settings button, as
  // Projects and Pages do, so the screen needs Settings' state (App.tsx owns it).
  settingsOpen: boolean;
  onToggleSettings: () => void;
  settingsBadge?: boolean;
  settingsDangerBadge?: boolean;
  // Jump to the marketplace destination. Matches MarketplaceScreen's
  // onOpenLibrary — symmetric navigation between the two top-level views.
  onOpenMarketplace?(): void;
  // Threaded through to the detail overlay so users can share/QR from Library.
  onOpenShareSheet?(skillId: string): void;
  onOpenThemeShare?(themeSlug: string): void;
  // Context-aware default tab — set by youcoded:open-library event (Task 5.1).
  initialTab?: 'skills' | 'themes' | 'updates';
}

export default function LibraryScreen({
  onExit, settingsOpen, onToggleSettings, settingsBadge, settingsDangerBadge, onOpenMarketplace, onOpenShareSheet, onOpenThemeShare, initialTab,
}: Props) {
  // The phone's one page surface (globals.css → "The phone page surface"), as every other tab.
  const phonePage = usePhoneLayout();
  const mp = useMarketplace();

  // What a tab shows INSTEAD of its sections while it has nothing real to show.
  // WHY (error inventory 2026-09-10, false message 15): installedSkills and themeEntries
  // are [] both before marketplace-context's fetchAll finishes and after it fails, and the
  // sections' empty state cannot tell either from a real "nothing installed" — so a failed
  // or unfinished load told someone with plugins "Nothing installed yet." A running load
  // now says so; a failed one names the reason and offers Retry. Once a tab HAS rows, a
  // later failed refresh leaves them on screen: stale rows are still real rows, and
  // swapping them for an error would hide things the user can see are installed.
  const loadGate = (hasRows: boolean, what: 'plugins' | 'themes'): React.ReactNode | null => {
    if (hasRows) return null;
    // The theme list can fail on its own without failing the whole load (code review F4).
    const failure = what === 'themes' ? (mp.error ?? mp.themesError) : mp.error;
    if (failure) {
      return (
        // WHY ScreenError (gt-r1#B-3): the tab has nothing to show, so it gets the full-screen
        // error; the raw reason moves under Details instead of after a colon in the sentence.
        <ScreenError
          title={`Your installed ${what} couldn't load`}
          message="Nothing was removed."
          details={plainMessage(failure)}
          onRetry={() => { void mp.refresh(); }}
        />
      );
    }
    if (mp.loading) return <LoadingState what={`your ${what}`} />;
    return null;
  };
  const [detail, setDetail] = useState<DetailTarget | null>(null);
  // Tab state — defaults to 'skills' if no initialTab provided.
  const [tab, setTab] = useState<'skills' | 'themes' | 'updates'>(initialTab ?? 'skills');
  useScreenOpen('library/themes', () => setTab('themes')); // photo-only build: `shoot` opens it by name

  // Register with the dismissal stack — ESC (desktop) and hardware back
  // (Android) both call onExit. LIFO with any nested overlay so the overlay
  // closes first (detail popup), then the screen.
  useEscClose(true, onExit);

  const favSet = useMemo(() => new Set(mp.favorites), [mp.favorites]);
  const themeFavSet = useMemo(() => new Set(mp.themeFavorites), [mp.themeFavorites]);

  // Count items that have updates available (skills + themes combined).
  const updateCount = useMemo(
    () => Object.values(mp.updateAvailable).filter(Boolean).length,
    [mp.updateAvailable],
  );

  // Installed-theme count for the Themes segment — themeEntries holds the whole
  // registry, so filter to what is actually installed (mirrors the Installed
  // themes section below).
  const installedThemeCount = useMemo(
    () => mp.themeEntries.filter(t => t.installed).length,
    [mp.themeEntries],
  );

  // Empty-state CTA for the Installed sections. undefined when the screen was
  // mounted without a marketplace destination, so EmptyState renders no button.
  const browseAction = onOpenMarketplace
    ? { label: 'Browse the Marketplace', onClick: onOpenMarketplace }
    : undefined;

  // If the user is on the updates tab and updates drop to zero, fall back to skills.
  useEffect(() => {
    if (tab === 'updates' && updateCount === 0) setTab('skills');
  }, [tab, updateCount]);

  // ── per-item render helpers ────────────────────────────────────────────────

  // Plugin-name lookup for the skill-card badge. Skills whose pluginName
  // resolves to a marketplace entry get a clickable pill that jumps to
  // that plugin's detail overlay. Skills without a matching registry
  // entry fall back to MarketplaceCard's generic source tag.
  const pluginDisplayNames = useMemo(() => {
    const m = new Map<string, string>();
    for (const entry of mp.skillEntries) {
      m.set(entry.id, entry.displayName);
    }
    return m;
  }, [mp.skillEntries]);

  // WHY one id-taking handler (render-cost consolidation 2026-09-18): every
  // MarketplaceCard caller now opens a card the same way, mirroring
  // MarketplaceScreen's `openEntry` — the card reports its OWN id (bare skill
  // id, or `theme:<slug>`), which is exactly what routes it. This does NOT
  // make the card's memo hold here: the `item`/`pluginBadge` objects below are
  // still built per render, and the card reads marketplace context itself, so
  // Your library redraws its cards on every re-render. That is deliberate —
  // these lists are tens of cards, not the thousands the Marketplace grid
  // windows; stabilising them would buy nothing a user could feel.
  const openLibraryEntry = useCallback((id: string) => {
    setDetail(id.startsWith("theme:") ? { kind: "theme", slug: id.slice("theme:".length) } : { kind: "skill", id });
  }, []);

  function renderSkillCard(s: SkillEntry) {
    const pluginId = s.pluginName;
    const pluginName = pluginId ? pluginDisplayNames.get(pluginId) : undefined;
    const pluginBadge = pluginId && pluginName
      ? { name: pluginName, onClick: () => setDetail({ kind: "skill", id: pluginId }) }
      : undefined;
    return (
      <MarketplaceCard
        key={s.id}
        item={{ kind: "skill", entry: s }}
        installed
        updateAvailable={!!mp.updateAvailable[s.id]}
        pluginBadge={pluginBadge}
        onOpen={openLibraryEntry}
      />
    );
  }

  function renderThemeCard(t: (typeof mp.themeEntries)[number]) {
    return (
      <MarketplaceCard
        key={`theme:${t.slug}`}
        item={{ kind: "theme", entry: t }}
        installed
        updateAvailable={!!mp.updateAvailable[t.slug]}
        onOpen={openLibraryEntry}
      />
    );
  }

  // Unified card for the Updates tab — handles both skills and themes.
  function renderMixedCard(item: SkillEntry | (typeof mp.themeEntries)[number]) {
    const isTheme = "slug" in item && !("id" in item);
    const kind = isTheme ? "theme" : "skill";
    return (
      <MarketplaceCard
        key={kind === "theme" ? `theme:${(item as any).slug}` : (item as SkillEntry).id}
        item={
          kind === "theme"
            ? { kind: "theme", entry: item as any }
            : { kind: "skill", entry: item as SkillEntry }
        }
        installed
        updateAvailable
        onOpen={openLibraryEntry}
      />
    );
  }

  return (
    // WHY flex column with the band on top (H-1/H-5): the band stays put while only
    // the body under it scrolls, like Projects and Pages.
    // data-tab-scope + data-tab-push (the scroller below): the phone's pull-up tab bar hides the part of the page it
    // rises over (PhoneTabBar pushParts). Unmarked, the page showed through the bar's glass (Destin's iPhone, 2026-12-13).
    <div data-tab-scope className={`fixed inset-0 z-40 flex flex-col${phonePage ? ' phone-page' : ''}`}>
      {!mp.loading && <ScreenMark name="library" />}
      {!mp.loading && tab === 'themes' && <ScreenMark name="library/themes" />}
      {/* Pre-blurred wallpaper as a non-scrolling backdrop — pinned to the
          fixed outer wrapper so it stays put as content scrolls. */}
      {/* On a phone the page surface (globals.css) is the one background every tab has; the wallpaper copy is the wide screens'. */}
      {!phonePage && <WallpaperBackdrop />}
      <ScreenBand
        settingsOpen={settingsOpen}
        onToggleSettings={onToggleSettings}
        settingsBadge={settingsBadge}
        settingsDangerBadge={settingsDangerBadge}
        active={null}
        icon={<LibraryIcon />}
        title={<span className="truncate">Your library</span>}
        onBack={onExit}
      />
      {/* NO .scroll-mask here — a deliberate exception to the one scroll fade (listed in
          tests/scroll-mask.test.ts): the tab pill and cards are frosted glass (.layer-surface). A mask would make this scroller a "backdrop root",
          so every frosted card inside would stop blurring the wallpaper (measured 2026-10-15: the
          hero and filter bar showed the wallpaper sharp through them on Meadow Mist). The fade
          here needs a masked wallpaper copy laid over the page (the chat's ChatEdgeFade) — an
          open question for Destin, not decided here. */}
      <div data-tab-push className="relative flex-1 min-h-0 overflow-y-auto overflow-x-hidden flex flex-col [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
      {/* WHY no h1 or exit here (decisions "Full-screen titles", H-1; "Way back to
          chat", H-5): the band above names the screen, centred with its icon, and
          leaves by its light "Esc · Back to chat" (final-review#FV-6), like Projects and Pages. The
          jump to the Marketplace stays as this screen's own tool, at the right. */}
      {onOpenMarketplace && (
        <div className="flex items-center justify-end gap-2 px-3 sm:px-4 pt-3">
          {/* panel-glass and the tighter py-1 stay as className overrides (spec
              decision 69) — glass re-tiers translucency on wallpaper themes, so a
              naive migration would leave this chip opaque over the wallpaper. */}
          <Button
            variant="secondary"
            size="lg"
            type="button"
            onClick={onOpenMarketplace}
            className="panel-glass py-1"
            aria-label="Open marketplace"
            title="Marketplace"
          >
            {/* Wide: text. Narrow: storefront icon — symmetric with MarketplaceScreen's library bookmark. */}
            <span className="hidden sm:inline">Marketplace</span>
            <span className="sm:hidden inline-flex p-0.5" aria-hidden>
              <MarketplaceIcon className="w-4.5 h-4.5" />
            </span>
          </Button>
        </div>
      )}

      {/* Tab row — sticky so it stays visible while scrolling content.
          UI review P-2 #2: the Library adopts the Projects header switcher —
          one rounded-full pill of icon + label + count segments — so the two
          top-level browsing screens share a single switcher shape. The pill
          look itself lives in SegmentedTabs (variant="pill"); this file only
          supplies the segment contents. The Updates tab is conditional, so it
          is appended to the array rather than rendered as a sibling — otherwise
          it would sit outside the tablist and drop out of arrow-key navigation. */}
      <div className="sticky top-0 z-10 bg-canvas px-4 py-2 border-b border-edge-dim">
        <SegmentedTabs
          aria-label="Library sections"
          variant="pill"
          value={tab}
          onChange={(id) => setTab(id as typeof tab)}
          tabs={[
            {
              id: 'skills',
              // "Plugins", not "Skills" — Destin unified the word across both switchers (2026-08-27).
              label: <SegmentedTabLabel icon={<PluginIcon />} text="Plugins" count={mp.installedSkills.length} active={tab === 'skills'} />,
            },
            {
              id: 'themes',
              label: <SegmentedTabLabel icon={<PaletteIcon />} text="Themes" count={installedThemeCount} active={tab === 'themes'} />,
            },
            ...(updateCount > 0 ? [{ id: 'updates', label: `Updates · ${updateCount}` }] : []),
          ]}
        />
      </div>

      <div className="px-4 flex flex-col gap-8 pb-12 pt-4">

        {/* WHY (error inventory 2026-09-10, Marketplace row 10): when the update check could not be
            read, every Update badge disappears, which looks like "all up to date". Say so instead. */}
        {mp.packagesError && !mp.loading && (
          <ErrorState
            variant="inline"
            message={`Couldn't check for updates: ${plainMessage(mp.packagesError)}`}
            onRetry={() => { void mp.refresh(); }}
          />
        )}

        {/* Skills tab — starred favorites first, then the rest. Each skill
             card carries a plugin-name badge that jumps to the parent
             plugin's marketplace detail overlay. */}
        {tab === 'skills' && (loadGate(mp.installedSkills.length > 0, 'plugins') ?? (
          <>
            <Section title="Favorites" empty="Star an installed plugin and it appears here.">
              {mp.installedSkills.filter(s => favSet.has(s.id)).length > 0 && (
                <MarketplaceGrid>
                  {mp.installedSkills.filter(s => favSet.has(s.id)).map(renderSkillCard)}
                </MarketplaceGrid>
              )}
            </Section>
            <Section title="Installed" empty="Nothing installed yet." action={browseAction}>
              {mp.installedSkills.filter(s => !favSet.has(s.id)).length > 0 && (
                <MarketplaceGrid>
                  {mp.installedSkills.filter(s => !favSet.has(s.id)).map(renderSkillCard)}
                </MarketplaceGrid>
              )}
            </Section>
          </>
        ))}

        {/* Themes tab — starred theme favorites first, then the rest. */}
        {/* WHY built-ins don't count as rows here: they are always in the list, even when
            the theme list failed to load — counting them would hide that failure behind six
            cards and leave downloaded themes silently missing. */}
        {tab === 'themes' && (loadGate(mp.themeEntries.some(t => t.installed && !t.isBuiltin), 'themes') ?? (
          <>
            <Section title="Favorite themes" empty="Star an installed theme and it appears here.">
              {mp.themeEntries.filter(t => t.installed && themeFavSet.has(t.slug)).length > 0 && (
                <MarketplaceGrid>
                  {mp.themeEntries.filter(t => t.installed && themeFavSet.has(t.slug)).map(renderThemeCard)}
                </MarketplaceGrid>
              )}
            </Section>
            <Section title="Installed themes" empty="No themes installed yet." action={browseAction}>
              {mp.themeEntries.filter(t => t.installed && !themeFavSet.has(t.slug)).length > 0 && (
                <MarketplaceGrid>
                  {mp.themeEntries.filter(t => t.installed && !themeFavSet.has(t.slug)).map(renderThemeCard)}
                </MarketplaceGrid>
              )}
            </Section>
          </>
        ))}

        {/* Updates tab — all update-available items (skills + themes) in one list. */}
        {tab === 'updates' && (
          <Section title="Updates available" empty="Nothing to update.">
            {[
              ...mp.installedSkills.filter(s => !!mp.updateAvailable[s.id]),
              ...mp.themeEntries.filter(t => !!mp.updateAvailable[t.slug]),
            ].length > 0 && (
              <MarketplaceGrid>
                {[
                  ...mp.installedSkills.filter(s => !!mp.updateAvailable[s.id]),
                  ...mp.themeEntries.filter(t => !!mp.updateAvailable[t.slug]),
                ].map(renderMixedCard)}
              </MarketplaceGrid>
            )}
          </Section>
        )}
      </div>

      {detail && (
        <MarketplaceDetailOverlay
          target={detail}
          onClose={() => setDetail(null)}
          onOpenShareSheet={onOpenShareSheet}
          onOpenThemeShare={onOpenThemeShare}
        />
      )}
      </div>
    </div>
  );
}

function Section({ title, empty, action, children }: {
  title: string;
  empty: string;
  // Optional button under the empty message (Installed sections offer "Browse
  // the Marketplace"; Favorites sections have nothing to offer, so none).
  action?: { label: string; onClick: () => void };
  children?: React.ReactNode;
}) {
  // Bug fix (UI review P-2 #1): every call site passes `{cond && <Grid/>}`,
  // and when `cond` is false that child is the literal `false` — which
  // React.Children.count STILL counts as 1. So `hasContent` was always true
  // and the empty state had never rendered on any theme since this file was
  // written. toArray() drops null/undefined/boolean children, so filtering it
  // counts only real elements.
  const hasContent = React.Children.toArray(children).filter(Boolean).length > 0;
  return (
    <section>
      {/* WHY 16px (text-base), not 18px: the full-screen group heading, matching the Projects view's TabHeading (projects-view-2#PV2-2; redesign backlog 14). */}
      <h2 className="text-base font-medium text-fg px-1 mb-2">{title}</h2>
      {hasContent ? children : <EmptyState message={empty} action={action} />}
    </section>
  );
}
