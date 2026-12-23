// One card for skills, themes, plugins and integrations (the latter via iconUrl). Every card
// wears the shared outline: no accent-coloured borders.

import { isOwnSkill } from './own-skill';
import { announceFailed } from '../../utils/announce';
import { memo, useId, useState } from "react";
import type { SkillEntry, SkillComponents } from "../../../shared/types";
import type { ThemeRegistryEntryWithStatus } from "../../../shared/theme-marketplace-types";
import { useMarketplaceStats } from "../../state/marketplace-stats-context";
import { useMarketplace, installTrackingKey } from "../../state/marketplace-context";
import InstallFavoriteCorner, { OFFLINE_INSTALL } from "./InstallFavoriteCorner";
import { useNetworkOnline } from "../../hooks/useNetworkOnline";
import UpdateButton from "./UpdateButton";
import { ScanBadge, AuthorBadge } from "./TrustBadges";
import { useUnsupportedOn } from './unsupported-plugins';
import { capabilityLine } from "./CapabilityList";
import { ChipRow, CountChip, ThumbsChip } from "./FactChips";
import { Button, Callout, Chip, Pill } from "../ui";
import { THEME_PREVIEW_FRAME } from "../appearance/ThemeCard";
import { CATALOG_TYPE_LABEL, isInstallableSource } from "../../../shared/catalog-types";
import { Tooltip } from '../ui';

type MarketplaceCardEntry =
  | { kind: "skill"; entry: SkillEntry }
  | { kind: "theme"; entry: ThemeRegistryEntryWithStatus };

interface Props {
  item: MarketplaceCardEntry;
  // Takes the card's own id (bare skill id or `theme:<slug>`) so a list can hand every
  // memoized card the SAME onOpen.
  onOpen(id: string): void;
  installed?: boolean;
  updateAvailable?: boolean;
  iconUrl?: string;
  /** Integrations run their own flow through onOpen: no corner affordance. */
  suppressCorner?: boolean;
  /** Explicit status pill replacing Installed/Update/Installing, for integration states. */
  statusBadge?: {
    text: string;
    tone: 'ok' | 'warn' | 'err' | 'neutral' | 'locked';
  };
  /** Clickable pill naming the parent plugin; opens its detail page. */
  pluginBadge?: {
    name: string;
    onClick: () => void;
  };
  /** Horizontal list row for narrow viewports. */
  compact?: boolean;
}

// Status colours are hardcoded on purpose: green/amber/red mean the same in every theme.
const STATUS_TONE_CLASS: Record<'ok' | 'warn' | 'err' | 'neutral' | 'locked', string> = {
  // Tint and outline carry the state; the words stay the text colour.
  ok: 'bg-green-500/15 text-fg-2 border border-green-500/30',
  warn: 'bg-amber-500/15 text-fg-2 border border-amber-500/30',
  err: 'bg-red-500/15 text-fg-2 border border-red-500/30',
  neutral: 'bg-inset text-fg-2 border border-edge',
  // "Not for this platform": theme tokens, and distinct from `neutral`.
  locked: 'bg-inset/50 text-fg-dim border border-edge',
};

function componentSummary(c: SkillComponents | null | undefined): string | null {
  if (!c) return null;
  const parts: string[] = [];
  if (c.skills.length) parts.push(`${c.skills.length} skill${c.skills.length > 1 ? "s" : ""}`);
  if (c.commands.length) parts.push(`${c.commands.length} command${c.commands.length > 1 ? "s" : ""}`);
  if (c.hooks.length || c.hasHooksManifest) parts.push(`${c.hooks.length || "manifest"} hook${c.hooks.length === 1 ? "" : "s"}`);
  if (c.agents.length) parts.push(`${c.agents.length} agent${c.agents.length > 1 ? "s" : ""}`);
  if (c.mcpServers.length || c.hasMcpConfig) parts.push("MCP");
  return parts.join(" · ") || null;
}

function MarketplaceCard({ item, onOpen, installed, updateAvailable, iconUrl, suppressCorner, statusBadge, pluginBadge, compact }: Props) {
  const stats = useMarketplaceStats();
  const mp = useMarketplace();
  const offline = !useNetworkOnline();
  const kind = item.kind;
  // Same key builder as marketplace-context, or progress never matches.
  const installKey = kind === "theme"
    ? installTrackingKey("theme", item.entry.slug)
    : installTrackingKey("skill", item.entry.id);
  const isInstalling = mp.installingIds.has(installKey);
  const isFavorited =
    kind === "theme"
      ? mp.themeFavorites.includes(item.entry.slug)
      : mp.favorites.includes(item.entry.id);
  const isInstalled = !!installed;
  const isLocalTheme = item.kind === 'theme' && !!item.entry.isLocal;
  const localTooltipId = useId();
  const [iconFailed, setIconFailed] = useState(false);
  // Fall back when the preview fails to download.
  const [themePreviewFailed, setThemePreviewFailed] = useState(false);

  const toggleFavorite = () => {
    if (kind === "theme") mp.favoriteTheme(item.entry.slug, !isFavorited).catch((e) => announceFailed('change your favorites', e));
    else mp.setFavorite(item.entry.id, !isFavorited).catch((e) => announceFailed('change your favorites', e));
  };

  const install = () => {
    if (kind === "theme") mp.installTheme(item.entry.slug).catch(() => {});
    else mp.installSkill(item.entry.id).catch(() => {});
  };

  const id = item.kind === "skill" ? item.entry.id : `theme:${item.entry.slug}`;
  // mp.update() wants the bare id or slug.
  const updateId = item.kind === "skill" ? item.entry.id : item.entry.slug;
  // `turnedOff`: YouCoded disabled this plugin as unsafe. Derived here so every list shows it alike.
  const turnedOff = item.kind === "skill" && !!item.entry.blocked;
  // WHY no Update when turned off: updating would not switch it back on.
  const showUpdateAction = !!updateAvailable && !statusBadge && !isLocalTheme && !turnedOff;
  const pluginStats = item.kind === "skill" ? stats.plugins[item.entry.id] : undefined;
  const themeStats = item.kind === "theme" ? stats.themes[item.entry.slug] : undefined;
  // Theme downloads are counted under themes[slug], not plugins[].
  const installs = (item.kind === "theme" ? themeStats?.installs : pluginStats?.installs) ?? 0;
  const likes = themeStats?.likes ?? 0;
  const author = item.entry.author || "";
  const catalog = item.kind === "skill" ? item.entry.catalog : undefined;
  // A non-bundle kind gets its name in the byline ("Skill · Anthropic") so a
  // split view says what each card IS; bundles stay unlabeled like today.
  const typeLabel = catalog && catalog.itemType !== "plugin" ? CATALOG_TYPE_LABEL[catalog.itemType].one : null;
  // Task 21: a row the installer cannot take gets no Install affordance at all —
  // the detail overlay offers "Open source" instead. Themes are always
  // installable, so this only gates the skill side.
  // `!isInstalled` is load-bearing: an ALREADY-installed item is described by the
  // locally scanned entry, which carries no sourceType at all, and this must not
  // strip its favorite star (the corner's installed state) on that account.
  const unsupportedOn = useUnsupportedOn(item.kind === 'skill' ? item.entry : null);
  const notInstallable = kind === "skill" && !isInstalled && (!isInstallableSource(item.entry) || !!unsupportedOn);
  const corner = suppressCorner || notInstallable ? null : kind === "skill" ? (
    <InstallFavoriteCorner inline installed={isInstalled} installing={isInstalling} favorited={isFavorited} onInstall={install} onToggleFavorite={toggleFavorite} />
  ) : isInstalled ? (
    <InstallFavoriteCorner inline installed installing={isInstalling} favorited={isFavorited} onInstall={install} onToggleFavorite={toggleFavorite} />
  ) : null;
  const own = item.kind === 'skill' && isOwnSkill(item.entry);
  const capLine = catalog ? capabilityLine(catalog.capabilities) : null;
  // WHY one chip row right under the name (decisions "Item card chips", U-1: "all the chips
  // should be in the same row right below the name"; "Item card text order", CA-1: the footer
  // details become chips too; "Card chip row", G-9 refined by M2-1: one line that scrolls
  // sideways with the edge fade, never wrapping or clipping): trust, author, kind, contents and
  // the numbers, in the detail page's own row (FactChips) — they were a byline, a trust row and
  // a footer of plain grey words.
  const peekChip = item.kind === "skill" ? componentSummary(item.entry.components) : null;
  const factChips = (
    <>
      {catalog && <ScanBadge scan={catalog.scan} responsiveLabel />}
      {author && <AuthorBadge author={author} />}
      {own && <Chip>Made by you</Chip>}
      {typeLabel && <Chip>{typeLabel}</Chip>}
      {unsupportedOn && !isInstalled && <Chip>{unsupportedOn} only</Chip>}
      {peekChip && <Chip>{peekChip}</Chip>}
      {pluginStats && <ThumbsChip up={pluginStats.thumbs_up} down={pluginStats.thumbs_down} />}
      {installs > 0 && <CountChip n={installs} word="install" />}
      {likes > 0 && <CountChip n={likes} word="like" />}
    </>
  );
  const hasFactChips = !!(own || catalog || author || typeLabel || unsupportedOn || peekChip || pluginStats || installs > 0 || likes > 0);

  const title = item.kind === "skill" ? item.entry.displayName : item.entry.name;
  // The notice sits inside the card. Its click must not also open details.
  const turnedOffNotice = turnedOff ? (
    <div onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
      <Callout
        tone="danger"
        compact
        actions={
          <Button size="sm" onClick={() => { if (item.kind === "skill") mp.uninstallSkill(item.entry.pluginName ?? item.entry.id).catch(() => {}); }}>
            Remove
          </Button>
        }
      >
        Turned off because it was found to be unsafe.
      </Callout>
    </div>
  ) : null;
  const themePreviewUrl = item.kind === "theme" && !themePreviewFailed ? item.entry.preview : undefined;
  // Fallback for a preview that will not load: the theme's own colours.
  const themeTokens = item.kind === "theme" ? item.entry.previewTokens : undefined;
  // Top corners are the card radius less the 4px gap (even rim). 16:10 matches the 800x500
  // preview pictures so the whole window shows.
  const previewFrame = { aspectRatio: '16 / 10', borderRadius: 'calc(var(--radius-xl) - 4px) calc(var(--radius-xl) - 4px) var(--radius-sm) var(--radius-sm)' };
  const themeSwatches = item.kind === "theme" && themePreviewFailed && themeTokens && Object.keys(themeTokens).length > 0 ? (
    <Tooltip text={`${item.entry.name} colours — preview image unavailable`}>
      <div data-theme-swatches style={previewFrame} className={`m-1 mb-0 flex ${THEME_PREVIEW_FRAME}`}>
        {Object.entries(themeTokens).map(([name, color]) => (
          <span key={name} className="flex-1" style={{ background: color as string }} />
        ))}
      </div>
    </Tooltip>
  ) : null;
  const blurb = item.kind === "skill"
    ? (item.entry.tagline || item.entry.description || "")
    : (item.entry.description || "");

  const showIcon = !!iconUrl && !iconFailed;

  if (compact) {
    // Thumbnail only with a real image; no letter placeholder.
    const showThumbnail = showIcon || !!themePreviewUrl;

    // "Local" wins over Installed for local themes. An available update is a button, not a pill.
    const compactStatus: { text: string; tone: 'ok' | 'warn' | 'err' | 'neutral' | 'locked' } | null = turnedOff
      ? { text: 'Turned off', tone: 'err' }
      : statusBadge
      ? statusBadge
      : isLocalTheme
        ? { text: 'Local', tone: 'neutral' }
        : isInstalling
          ? { text: 'Installing…', tone: 'neutral' }
          : isInstalled
            ? { text: 'Installed', tone: 'neutral' }
            : null;

    return (
      <div
        role="button"
        tabIndex={0}
        onClick={() => onOpen(id)}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onOpen(id);
          }
        }}
        className="layer-surface card-raised flex flex-row items-center gap-3 p-3 text-left transition-colors hover:bg-inset focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
        data-marketplace-card={id}
        data-marketplace-card-compact="true"
      >
        {showThumbnail && (
          <div className="w-[52px] h-[52px] rounded-md shrink-0 overflow-hidden bg-inset flex items-center justify-center">
            {showIcon ? (
              <img src={iconUrl!} alt="" className="w-full h-full object-contain" onError={() => setIconFailed(true)} />
            ) : (
              <img src={themePreviewUrl!} alt="" className="w-full h-full object-cover" loading="lazy" onError={() => setThemePreviewFailed(true)} />
            )}
          </div>
        )}

        {/* min-w-0 is load-bearing for the truncate below. */}
        <div className="flex-1 min-w-0 flex flex-col gap-1">
          <div className="flex items-center gap-2 min-w-0">
            <h3 className="font-medium text-fg truncate">{title}</h3>
            {turnedOff && <Pill tone="danger">Turned off</Pill>}
            {!turnedOff && !showUpdateAction && compactStatus && (
              <span className={`shrink-0 text-3xs px-2 py-0.5 rounded-full ${STATUS_TONE_CLASS[compactStatus.tone]}`}>
                {compactStatus.text}
              </span>
            )}
          </div>
          {hasFactChips && <ChipRow>{factChips}</ChipRow>}
          {blurb && <p className="text-xs text-fg-2 line-clamp-2">{blurb}</p>}
          {turnedOffNotice}
        </div>

        {/* Inline install button (skills only) for one-tap install on touch; stopPropagation keeps
            the card from opening. */}
        <div className="shrink-0 flex flex-col items-end gap-1.5">
          {showUpdateAction && <UpdateButton id={updateId} kind={kind} />}
          {!suppressCorner && !notInstallable && kind === 'skill' && !isInstalled && !isInstalling && (
            <Tooltip text={offline ? OFFLINE_INSTALL : 'Install'}>
              <button
                type="button"
                onClick={(e) => { e.stopPropagation(); if (!offline) install(); }}
                aria-label="Install"
                aria-disabled={offline || undefined}
                className={`p-3 rounded-md transition-colors ${offline ? 'text-fg-faint cursor-default' : 'text-fg-dim hover:text-fg hover:bg-inset'}`}
              >
                <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                  <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
                  <polyline points="7 10 12 15 17 10" />
                  <line x1="12" y1="15" x2="12" y2="3" />
                </svg>
              </button>
            </Tooltip>
          )}
        </div>
      </div>
    );
  }

  return (
    <div
      role="button"
      tabIndex={0}
      onClick={() => onOpen(id)}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') {
          e.preventDefault();
          onOpen(id);
        }
      }}
      // hover-lift, not hover:scale: a tap on Android must not leave the card stuck raised.
      className="relative layer-surface card-raised text-left flex flex-col overflow-hidden hover-lift focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
      data-marketplace-card={id}
    >
      {/* Same framed preview as Appearance's theme cards. */}
      {themePreviewUrl && (
        <div style={previewFrame} className={`m-1 mb-0 shrink-0 ${THEME_PREVIEW_FRAME}`}>
          <img
            src={themePreviewUrl}
            alt=""
            loading="lazy"
            className="w-full h-full object-cover"
            onError={() => setThemePreviewFailed(true)}
          />
        </div>
      )}
      {themeSwatches}
      {/* Tighter on narrow so 2-3 rail tiles fit a phone. */}
      <div className="p-3 sm:p-4 flex flex-col gap-1.5 sm:gap-2 flex-1">
      <div className="flex items-start justify-between gap-2">
        <div className="flex items-start gap-2 sm:gap-3 min-w-0">
          {showIcon && (
            <div className="w-8 h-8 rounded-md shrink-0 overflow-hidden bg-inset flex items-center justify-center">
              <img
                src={iconUrl!}
                alt=""
                className="w-full h-full object-contain"
                onError={() => setIconFailed(true)}
              />
            </div>
          )}
          <div className="min-w-0">
            {/* Two lines on a phone: one line cut "Oracle AI Data Platform Work…" alike on three different plugins.
                Wider cards keep `truncate`: a one-line clamp breaks at a word and shows less of the name. */}
            <h3 className="font-medium text-fg text-sm sm:text-base max-sm:break-words max-sm:line-clamp-2 sm:truncate">{title}</h3>
            {isLocalTheme && (
              <div className="mt-1 inline-flex items-center gap-1 group relative">
                <span className="text-3xs px-2 py-0.5 rounded-full bg-accent/15 text-accent border border-accent/30">
                  Local
                </span>
                <button
                  type="button"
                  onClick={(e) => e.stopPropagation()}
                  onKeyDown={(e) => e.stopPropagation()}
                  className="text-fg-muted hover:text-fg-2 leading-none focus:outline-none focus-visible:ring-1 focus-visible:ring-accent rounded-full"
                  aria-label="What does Local mean?"
                  aria-describedby={localTooltipId}
                >
                  <svg width="12" height="12" viewBox="0 0 16 16" fill="currentColor" aria-hidden="true">
                    <circle cx="8" cy="8" r="7" fill="none" stroke="currentColor" strokeWidth="1.5" />
                    <text x="8" y="11" textAnchor="middle" fontSize="9" fontWeight="600" fill="currentColor">i</text>
                  </svg>
                </button>
                <div
                  id={localTooltipId}
                  role="tooltip"
                  className="pointer-events-none absolute top-full left-0 mt-1 w-64 z-20 opacity-0 group-hover:opacity-100 group-focus-within:opacity-100 transition-opacity layer-surface p-3 text-xs text-fg-2 leading-relaxed"
                >
                  Only on this device until you publish it from the theme's detail view. Deleting it removes the files permanently.
                </div>
              </div>
            )}
          </div>
        </div>
        {/* z-10 keeps the badge above the corner control. */}
        <div className="flex items-center gap-1 shrink-0">
        {turnedOff ? (
          <Pill tone="danger" className="relative z-10">Turned off</Pill>
        ) : statusBadge ? (
          <span
            className={`relative z-10 text-3xs shrink-0 px-2 py-0.5 rounded-full ${STATUS_TONE_CLASS[statusBadge.tone]}`}
          >
            {statusBadge.text}
          </span>
        ) : showUpdateAction ? (
          <UpdateButton id={updateId} kind={kind} />
        ) : (isInstalling || isInstalled) && (
          <span
            className={`relative z-10 text-3xs shrink-0 px-2 py-0.5 rounded-full ${
              isInstalling
                ? 'text-accent border border-accent/50 bg-accent/10 animate-pulse'
                : STATUS_TONE_CLASS.neutral
            }`}
          >
            {isInstalling ? 'Installing…' : 'Installed'}
          </span>
        )}
        {corner}
        </div>
      </div>
      {hasFactChips && <div className="flex min-w-0"><ChipRow>{factChips}</ChipRow></div>}
      {/* Two lines reserved so cards in a row keep the same shape. */}
      <p className="text-xs text-fg-2 line-clamp-2 min-h-[2rem]">{blurb}</p>
      {pluginBadge && (
        <Tooltip text={`Open ${pluginBadge.name}`}>
          <button
            type="button"
            onClick={(e) => { e.stopPropagation(); pluginBadge.onClick(); }}
            className="self-start text-3xs font-medium px-2 py-0.5 rounded-full shrink-0 bg-accent/10 text-accent border border-accent/30 hover:bg-accent/20 transition-colors truncate max-w-full"
          >
            {pluginBadge.name}
          </button>
        </Tooltip>
      )}
      {/* Only the risky capabilities, as words; full sentences are on the detail page. */}
      {capLine && <Tooltip text={capLine}>
        <p className="mt-auto hidden sm:block text-2xs text-fg-dim truncate">{capLine}</p>
      </Tooltip>}
      {turnedOffNotice && <div className="mt-auto">{turnedOffNotice}</div>}
      </div>
    </div>
  );
}

// WHY memo: the chunked grids pass stable `item` and `onOpen` (pinned in
// tests/MarketplaceScreen.test.tsx). Context changes still redraw the visible cards.
export default memo(MarketplaceCard);
