// Your library: Favorites, Installed, Updates. Shares MarketplaceProvider with MarketplaceScreen; do not
// fork the context, install/uninstall must mutate one source of truth.

import { usePhoneLayout } from '../../hooks/use-phone-layout';
import React, { useCallback, useEffect, useMemo, useState } from "react";
import { useMarketplace } from "../../state/marketplace-context";
import { useEscClose } from "../../hooks/use-esc-close";
import { ScreenBand } from "../ScreenBand";
import { LibraryIcon, MarketplaceIcon } from "../screen-icons";
import { Button, EmptyState, ErrorState, ScreenError, LoadingState, SegmentedTabs, SegmentedTabLabel, PluginIcon, PaletteIcon, SettingRow } from "../ui";
import { announceFailed } from "../../utils/announce";
import MarketplaceCard from "../marketplace/MarketplaceCard";
import { withStoreNames } from "../marketplace/store-names";
import { askToMakeSkill } from "../marketplace/ask-assistant";
import WallpaperBackdrop from "../WallpaperBackdrop";
import MarketplaceGrid from "../marketplace/MarketplaceGrid";
import MarketplaceDetailOverlay, {
  type DetailTarget,
} from "../marketplace/MarketplaceDetailOverlay";
import type { SkillEntry } from "../../../shared/types";
import { plainMessage } from "../../utils/ipc-error";
import { useScreenOpen, ScreenMark } from '../../shoot-mode';
import { setList, useLists } from '../../state/lists-store';
import { useUpdates } from '../../state/updates-store';
import UpdateAll from '../marketplace/UpdateAll';
import { BugReportPopup, type ReportContext } from '../development/BugReportPopup';

interface Props {
  onExit(): void;
  // The band (ScreenBand) carries the app's Settings button, so the screen needs Settings' state.
  settingsOpen: boolean;
  onToggleSettings: () => void;
  settingsBadge?: boolean;
  settingsDangerBadge?: boolean;
  // Symmetric with MarketplaceScreen's onOpenLibrary.
  onOpenMarketplace?(): void;
  // Threaded through to the detail overlay so users can share/QR from Library.
  onOpenShareSheet?(skillId: string): void;
  onOpenThemeShare?(themeSlug: string): void;
  // Set by the youcoded:open-library event.
  initialTab?: 'skills' | 'themes' | 'updates';
}

export default function LibraryScreen({
  onExit, settingsOpen, onToggleSettings, settingsBadge, settingsDangerBadge, onOpenMarketplace, onOpenShareSheet, onOpenThemeShare, initialTab,
}: Props) {
  // The phone's one page surface (globals.css → "The phone page surface"), as every other tab.
  const phonePage = usePhoneLayout();
  const mp = useMarketplace();
  const { rereadInstalled } = mp;
  useEffect(() => { rereadInstalled?.(); }, [rereadInstalled]);

  // What a tab shows INSTEAD of its sections while it has nothing real to show.
  // installedSkills and themeEntries are [] both while loading and after a failed load, so say which instead of
  // "Nothing installed yet". Once a tab has rows, a later failed refresh leaves them up: stale rows are real.
  const loadGate = (hasRows: boolean, what: 'plugins' | 'themes'): React.ReactNode | null => {
    if (hasRows) return null;
    // The theme list can fail on its own.
    const failure = what === 'themes' ? (mp.error ?? mp.themesError) : mp.error;
    if (failure) {
      return (
        // Nothing to show, so the full-screen error; the raw reason goes under Details.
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

  // ESC and Android back call onExit. LIFO, so a nested overlay closes first.
  useEscClose(true, onExit);

  const installedSkills = useMemo(() => withStoreNames(mp.installedSkills, mp.skillEntries), [mp.installedSkills, mp.skillEntries]);

  const favSet = useMemo(() => new Set(mp.favorites), [mp.favorites]);
  const themeFavSet = useMemo(() => new Set(mp.themeFavorites), [mp.themeFavorites]);

  const lists = useLists();
  const cautions = useUpdates().filter((u) => u.caution);
  const ownVersions = Object.entries(mp.packages ?? {}).filter(([, pkg]) => !!pkg.basedOn);
  const [removing, setRemoving] = useState<string | null>(null);
  const [report, setReport] = useState<ReportContext | null>(null);

  // Count items that have updates available (skills + themes combined).
  const updateCount = useMemo(
    () => Object.values(mp.updateAvailable).filter(Boolean).length,
    [mp.updateAvailable],
  );

  // themeEntries is the whole registry; count only installed ones.
  const installedThemeCount = useMemo(
    () => mp.themeEntries.filter(t => t.installed).length,
    [mp.themeEntries],
  );

  // Empty-state CTA for the Installed sections. undefined when the screen was
  // mounted without a marketplace destination, so EmptyState renders no button.
  const browseAction = onOpenMarketplace
    ? { label: 'Browse the Marketplace', onClick: onOpenMarketplace }
    : undefined;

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

  // One id-taking handler (the card reports its own bare skill id or `theme:<slug>`). Cards still redraw here,
  // which is fine: tens of cards, not the Marketplace grid's thousands.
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

  // A list holds anything, installed or not.
  function renderListCard(item: SkillEntry | (typeof mp.themeEntries)[number]) {
    const isTheme = "slug" in item && !("id" in item);
    const installed = isTheme ? !!(item as any).installed : mp.installedSkills.some((s) => s.id === (item as SkillEntry).id || s.pluginName === (item as SkillEntry).id);
    return (
      <MarketplaceCard
        key={isTheme ? `theme:${(item as any).slug}` : (item as SkillEntry).id}
        item={isTheme ? { kind: "theme", entry: item as any } : { kind: "skill", entry: item as SkillEntry }}
        installed={installed}
        // Never "Update" beside an Install mark (the installed list can fail to load on its own).
        updateAvailable={installed && !!mp.updateAvailable[isTheme ? (item as any).slug : (item as SkillEntry).id]}
        onOpen={openLibraryEntry}
      />
    );
  }

  return (
    // Band on top stays put; only the body scrolls. data-tab-scope/data-tab-push: the pull-up tab bar hides the
    // part it rises over (PhoneTabBar pushParts); unmarked, the page shows through its glass.
    <div data-tab-scope data-swipe-away={phonePage ? '' : undefined} className={`fixed inset-0 z-40 flex flex-col${phonePage ? ' phone-page' : ''}`}>
      {!mp.loading && <ScreenMark name="library" />}
      {!mp.loading && tab === 'themes' && <ScreenMark name="library/themes" />}
      {/* Pinned to the outer wrapper so it stays put as content scrolls. */}
      <WallpaperBackdrop />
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
      {/* NO .scroll-mask here (listed in tests/scroll-mask.test.ts): a mask makes this a "backdrop root" and
          every frosted card inside stops blurring the wallpaper. */}
      <div data-tab-push className="relative flex-1 min-h-0 overflow-y-auto overflow-x-hidden flex flex-col [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
      {/* No h1 or exit: the band above names the screen and leaves it. */}
      {(onOpenMarketplace || tab === 'skills') && (
        <div className="flex items-center justify-end gap-2 px-3 sm:px-4 pt-3">
          {tab === 'skills' && (
            <BandButton onClick={askToMakeSkill}>Make your own</BandButton>
          )}
          {onOpenMarketplace && (
          <BandButton
            onClick={onOpenMarketplace}
            aria-label="Open marketplace"
            title="Marketplace"
          >
            {/* Wide: text. Narrow: storefront icon — symmetric with MarketplaceScreen's library bookmark. */}
            <span className="hidden sm:inline">Marketplace</span>
            <span className="sm:hidden inline-flex p-0.5" aria-hidden>
              <MarketplaceIcon className="w-4.5 h-4.5" />
            </span>
          </BandButton>
          )}
        </div>
      )}

      {/* A sticky pill switcher like Projects'. The Updates tab is appended to the array: a sibling would sit
          outside the tablist and drop out of arrow-key navigation. */}
      <div className="sticky top-0 z-10 bg-canvas px-4 py-2 border-b border-edge-dim">
        <SegmentedTabs
          aria-label="Library sections"
          variant="pill"
          value={tab}
          onChange={(id) => setTab(id as typeof tab)}
          tabs={[
            {
              id: 'skills',
              // "Plugins", not "Skills", across both switchers.
              label: <SegmentedTabLabel icon={<PluginIcon />} text="Plugins" count={mp.installedSkills.length} active={tab === 'skills'} />,
            },
            {
              id: 'themes',
              label: <SegmentedTabLabel icon={<PaletteIcon />} text="Themes" count={installedThemeCount} active={tab === 'themes'} />,
            },
            // Always present, so "am I up to date?" has a place to look.
            { id: 'updates', label: updateCount + cautions.length > 0 ? `Updates · ${updateCount + cautions.length}` : 'Updates' },
          ]}
        />
      </div>

      <div className="px-4 flex flex-col gap-8 pb-12 pt-4">

        {/* An unreadable update check hides every Update badge, which looks like "all up to date". */}
        {mp.packagesError && !mp.loading && (
          <ErrorState
            variant="inline"
            message="Couldn’t check for updates."
            details={plainMessage(mp.packagesError)}
            onRetry={() => { void mp.refresh(); }}
            onReportBug={() => setReport({ surface: 'Library', error: mp.packagesError ?? undefined })}
          />
        )}

        {/* Skill cards carry a plugin-name badge that opens the plugin's marketplace detail. */}
        {tab === 'skills' && (loadGate(mp.installedSkills.length > 0, 'plugins') ?? (
          <>
            <Section title="Favorites" empty="Star an installed plugin and it appears here.">
              {installedSkills.filter(s => favSet.has(s.id)).length > 0 && (
                <MarketplaceGrid>
                  {installedSkills.filter(s => favSet.has(s.id)).map(renderSkillCard)}
                </MarketplaceGrid>
              )}
            </Section>
            <Section title="Installed" empty="Nothing installed yet." action={browseAction}>
              {installedSkills.filter(s => !favSet.has(s.id)).length > 0 && (
                <MarketplaceGrid>
                  {installedSkills.filter(s => !favSet.has(s.id)).map(renderSkillCard)}
                </MarketplaceGrid>
              )}
            </Section>
          </>
        ))}

        {/* Themes tab — starred theme favorites first, then the rest. */}
        {/* Built-ins don't count as rows: they are always listed and would hide a failed theme load. */}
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

        {/* "Create your own" copies, with where each came from. */}
        {tab !== 'updates' && ownVersions.length > 0 && (
          <Section title="Your own versions" empty="">
            <div className="flex flex-col gap-2 px-1">
              {ownVersions.map(([id, pkg]) => (
                <SettingRow key={id} variant="item" title={pkg.name ?? id}
                  description={`Copied from: ${pkg.basedOn!.name}`}
                  onClick={mp.skillEntries.some((s) => s.id === pkg.basedOn!.id) ? () => openLibraryEntry(pkg.basedOn!.id) : undefined}
                  control={<Button variant="secondary" size="sm" onClick={(e) => { e.stopPropagation(); if (removing === `own:${id}`) { setRemoving(null); mp.uninstallSkill(id).catch((err) => announceFailed(`remove ${pkg.name ?? id}`, err)); } else setRemoving(`own:${id}`); }}>{removing === `own:${id}` ? 'Really remove?' : 'Remove'}</Button>}
                />
              ))}
            </div>
          </Section>
        )}

        {/* The person's own lists, on every tab but Updates. */}
        {tab !== 'updates' && Object.entries(lists ?? {}).map(([name, ids]) => {
          const items = ids.flatMap<SkillEntry | (typeof mp.themeEntries)[number]>((key) => (key.startsWith('theme:')
            ? mp.themeEntries.filter((t) => `theme:${t.slug}` === key)
            : mp.skillEntries.filter((s) => s.id === key)));
          return (
            <Section key={name} title={name} empty="Nothing in this list yet."
              header={(
                <Button variant="secondary" size="sm"
                  // Twice: a list is hand-made and there is no undo.
                  onClick={() => { if (removing === name) { setRemoving(null); void setList(name, null); } else setRemoving(name); }}>
                  {removing === name ? 'Really remove?' : 'Remove list'}
                </Button>
              )}>
              {items.length > 0 && <MarketplaceGrid>{items.map(renderListCard)}</MarketplaceGrid>}
              {/* Entries the store no longer shows stay removable rather than vanishing. */}
              {ids.length > items.length && (
                <p className="text-xs text-fg-dim px-1">
                  {ids.length - items.length} no longer shown in the marketplace.{' '}
                  <button type="button" className="underline hover:text-fg" onClick={() => { void setList(name, ids.filter((key) => items.some((i) => ('slug' in i && !('id' in i) ? `theme:${i.slug}` : (i as SkillEntry).id) === key))); }}>Remove</button>
                </p>
              )}
            </Section>
          );
        })}

        {/* Updates tab — all update-available items (skills + themes) in one list. */}
        {tab === 'updates' && cautions.length > 0 && (
          <Section title="Needs attention" empty="">
            <div className="flex flex-col gap-2 px-1">
              {cautions.map((c) => (
                <SettingRow key={c.id} variant="item" title={c.name} description="Now marked Caution. Open it to read why."
                  onClick={() => openLibraryEntry(c.id)} />
              ))}
            </div>
          </Section>
        )}
        {tab === 'updates' && (
          <Section title="Updates available" empty="Everything is up to date." header={updateCount > 1 ? <UpdateAll /> : undefined}>
            {updateCount > 0 && (
              <MarketplaceGrid>
                {/* Plugin rows, not installed skills: a skill's id is often "plugin:skill" and matched nothing. */}
                {[
                  ...mp.skillEntries.filter(s => !!mp.updateAvailable[s.id]),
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
      <BugReportPopup open={!!report} onClose={() => setReport(null)} context={report ?? undefined} />
      </div>
    </div>
  );
}

// panel-glass stays as a className override: without it the chip is opaque over wallpaper themes.
function BandButton(props: React.ComponentProps<typeof Button>) {
  return <Button variant="secondary" size="lg" type="button" className="panel-glass py-1" {...props} />;
}

function Section({ title, empty, action, header, children }: {
  title: string;
  empty: string;
  // Sits at the right of the title ("Update all").
  header?: React.ReactNode;
  // Optional button under the empty message (Installed sections offer "Browse
  // the Marketplace"; Favorites sections have nothing to offer, so none).
  action?: { label: string; onClick: () => void };
  children?: React.ReactNode;
}) {
  // `{cond && <Grid/>}` passes `false`, which Children.count still counts; toArray + filter counts real elements.
  const hasContent = React.Children.toArray(children).filter(Boolean).length > 0;
  return (
    <section>
      {/* text-base, matching the Projects view's TabHeading. */}
      <div className="flex flex-wrap items-start justify-between gap-2 px-1 mb-2">
        <h2 className="text-base font-medium text-fg">{title}</h2>
        {header}
      </div>
      {hasContent ? children : <EmptyState message={empty} action={action} />}
    </section>
  );
}
