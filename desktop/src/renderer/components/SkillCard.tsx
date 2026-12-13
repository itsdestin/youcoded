import React, { useRef } from 'react';
import type { SkillEntry } from '../../shared/types';
import FavoriteStar from './marketplace/FavoriteStar';
import { CARD_LEVEL_1 } from './ui';
import { Tooltip } from './ui';
import { isFirstPartyPluginName } from '../../shared/first-party-plugin';

interface FavoriteProps {
  filled: boolean;
  onToggle: () => void;
}

interface PluginBadgeProps {
  name: string;
  onClick: () => void;
}

interface Props {
  skill: SkillEntry;
  onClick: (skill: SkillEntry) => void;
  /** When provided, a corner favorite star overlays the card. */
  favorite?: FavoriteProps;
  /** When provided, replaces the generic YC/Plugin/Prompt source tag with
   *  a clickable pill showing the parent plugin's marketplace displayName.
   *  Clicking routes the user to that plugin's detail page. Skills with
   *  no matching marketplace plugin fall back to the source tag. */
  pluginBadge?: PluginBadgeProps;
  /** One plain line saying why this skill can't be started in this chat. Greys the card (the same look an unavailable
   *  command card has), shows the line under the description, and the card no longer does anything when pressed. */
  unavailable?: string;
}

// Change 23: every badge this card renders is an IDENTITY badge — "YC",
// "Prompt", "Plugin", or a plugin's display name. None of them is a status, so
// none of them earns a status color. They all collapse to the one accent pill
// the design review approved (the blue-status alternative was offered and not
// taken). This retires the last raw #4CAF50 / #f0ad4e hexes in this file; the
// only reason they differed before was that the map grew one key at a time.
const IDENTITY_BADGE =
  'bg-accent/15 text-accent border border-accent/30';

const typeLabels: Record<string, string> = {
  prompt: 'Prompt',
  plugin: 'Plugin',
};

// Bare icon-only entry point to the same plugin detail page as PluginBadge
// (below) — sits in the card's top-right corner, left of the favorite star,
// so the marketplace link is reachable without reading the bottom-row text
// pill. Same stopPropagation reasoning as PluginBadge.
function MarketplaceIconButton({ onClick }: { onClick: () => void }) {
  return (
    <Tooltip text="Show marketplace detail page">
      <button
        type="button"
        onClick={(e) => { e.stopPropagation(); onClick(); }}
        // WHY hover:bg-edge, no resting fill (GM-1): the card under it is now the
        // first-level card and is already `inset` while hovered, so the icon's own
        // hover steps one rung further (the panel → inset → edge ladder).
        className="p-1 rounded-md text-fg-dim hover:text-fg hover:bg-edge transition-colors"
      >
        <svg width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M13.5 21v-7.5a.75.75 0 0 1 .75-.75h3a.75.75 0 0 1 .75.75V21m-4.5 0H2.36m11.14 0H18m0 0h3.64m-1.39 0V9.349M3.75 21V9.349m0 0a3.001 3.001 0 0 0 3.75-.615A2.993 2.993 0 0 0 9.75 9.75c.896 0 1.7-.393 2.25-1.016a2.993 2.993 0 0 0 2.25 1.016c.896 0 1.7-.393 2.25-1.016a3.001 3.001 0 0 0 3.75.614m-16.5 0a3.004 3.004 0 0 1-.621-4.72l1.189-1.19A1.5 1.5 0 0 1 5.378 3h13.243a1.5 1.5 0 0 1 1.06.44l1.19 1.189a3 3 0 0 1-.621 4.72M6.75 18h3.75a.75.75 0 0 0 .75-.75V13.5a.75.75 0 0 0-.75-.75H6.75a.75.75 0 0 0-.75.75v3.75c0 .414.336.75.75.75Z" />
        </svg>
      </button>
    </Tooltip>
  );
}

// Clickable plugin-name pill. Shared between the source tag and this pill so
// the click-to-plugin-detail affordance looks identical everywhere. stops
// propagation so the card's own onClick doesn't also fire.
function PluginBadge({ name, onClick }: PluginBadgeProps) {
  return (
    <Tooltip text={`Open ${name}`}>
      <button
        type="button"
        onClick={(e) => { e.stopPropagation(); onClick(); }}
        className={`text-4xs font-medium px-1 py-0.5 rounded-sm shrink-0 ${IDENTITY_BADGE} hover:bg-accent/25 transition-colors truncate max-w-[120px]`}
      >
        {name}
      </button>
    </Tooltip>
  );
}

// Fallback tag used when a skill has no marketplace plugin parent (self-
// authored skills, or bare skills outside any plugin).
function SourceTag({ skill }: { skill: SkillEntry }) {
  // WHY pluginName + bare id, not source: the legacy toolkit source value was
  // retired. "YC" used to mean exactly "first-party plugin found on disk with a
  // bare skill id" (scanner Pass 1). Skills from the installed-plugins list keep
  // a "plugin:skill" id and showed "Plugin" — requiring the bare id keeps that.
  const label = isFirstPartyPluginName(skill.pluginName) && !skill.id.includes(':')
    ? 'YC'
    : (typeLabels[skill.type] ?? 'Plugin');
  return (
    <span className={`text-4xs font-medium px-1 py-0.5 rounded-sm shrink-0 ${IDENTITY_BADGE}`}>
      {label}
    </span>
  );
}

// Latest handlers, read through a ref — the "RowMemo" pattern ResumeBrowser's
// RowMemo/rowActions.current uses. CommandDrawer.renderSkillCard rebuilds
// `onClick`/`favorite`/`pluginBadge` as fresh closures on every render (see
// CommandDrawer.tsx:167-192), so a naive default-compare memo would re-render
// every card on every chat-store dispatch (the v1.2.2 drawer flicker this
// file used to fix with a comparator that IGNORED handler identity — which
// meant a skipped render could go on calling a stale onToggle/onClick
// forever, since nothing ever refreshed it).
type Handlers = {
  onClick: (skill: SkillEntry) => void;
  onToggle?: () => void;
  onPluginClick?: () => void;
};

// Root is a <div role="button"> with `relative` so the FavoriteStar (itself a
// <button>) can sit inside without an outer wrapper distorting the drawer
// grid's flex sizing, and without nesting a button in a button. Content is
// uniform (displayName + description + badge), so no fixed height is needed —
// every tile is naturally the same shape.
//
// This card had a second `variant="marketplace"` branch until 2026-07-22. It
// was unreachable: CommandDrawer is the only importer and never passed the
// prop, and LibraryScreen's similarly-named renderSkillCard actually renders a
// MarketplaceCard. Deleted rather than migrated — MarketplaceCard owns the
// marketplace card. See spec §14.2.
//
// Reads every handler through `handlersRef` instead of taking them as props
// directly, so it is safe to memoize on DATA alone (skill/favoriteFilled/
// pluginName) with React's default shallow compare — no custom comparator.
// A skipped render still fires the newest handler: `handlersRef.current` is
// refreshed by the OUTER SkillCard below on every one of ITS renders, and the
// outer component is never memoized, so it runs on every CommandDrawer
// render even when this inner one is skipped.
function SkillCardImpl({ skill, handlersRef, hasFavorite, favoriteFilled, hasPluginBadge, pluginName, unavailable }: {
  skill: SkillEntry;
  handlersRef: React.RefObject<Handlers>;
  hasFavorite: boolean;
  favoriteFilled: boolean;
  hasPluginBadge: boolean;
  pluginName?: string;
  unavailable?: string;
}) {
  // WHY nothing happens on press (waiting-notice T5): the card stays visible and greyed with its reason, like a command
  // card that can't run here, instead of offering a start that can only come back as a notice.
  const onCardClick = () => { if (!unavailable) handlersRef.current.onClick(skill); };
  const onPluginClick = () => handlersRef.current.onPluginClick?.();
  const onFavoriteToggle = () => handlersRef.current.onToggle?.();
  const badge = hasPluginBadge && pluginName
    ? <PluginBadge name={pluginName} onClick={onPluginClick} />
    : <SourceTag skill={skill} />;

  return (
    <div
      role="button"
      tabIndex={0}
      aria-disabled={unavailable ? true : undefined}
      onClick={onCardClick}
      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onCardClick(); } }}
      // WHY CARD_LEVEL_1, not the raised panel card (final-review#GM-1, Destin: "the cards
      // no longer separate from the main background surface. in every other menu (settings,
      // etc) we explicitly made it so card separate from the background"): the drawer is
      // itself `bg-panel`, so a panel-coloured card was only an outline. The first-level
      // card is the one Settings uses on its panel, and the guide's Card levels rule
      // covers cards inside popups and side panes. Hover/press stay `card-interactive`.
      className={`relative ${CARD_LEVEL_1} p-3 text-left flex flex-col focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${unavailable ? 'opacity-50 cursor-not-allowed' : 'card-interactive cursor-pointer'}`}
    >
      {(hasFavorite || hasPluginBadge) && (
        // Each icon carries its OWN hover square — two distinct bare icons, not one
        // shared pill. (A single background behind both read as one button when
        // hovering the card — rejected 2026-09-06.) No resting fill (GM-1): on the
        // lighter first-level card a panel square read as a dark patch.
        <div className="absolute top-1.5 right-1.5 flex items-center gap-0.5">
          {hasPluginBadge && <MarketplaceIconButton onClick={onPluginClick} />}
          {hasFavorite && (
            <FavoriteStar size="sm" bg filled={favoriteFilled} onToggle={onFavoriteToggle} />
          )}
        </div>
      )}
      {/* WHY the right padding (Destin's phone test: "Marketplace Publisher" ran under its icons): the icons float over
          the card's top-right corner, so the name keeps clear of them and wraps instead. Two icons need about 40px past
          the card's own padding, one about 16px. */}
      <span className={`text-sm font-medium text-fg leading-tight ${hasFavorite && hasPluginBadge ? 'pr-10' : hasFavorite || hasPluginBadge ? 'pr-4' : ''}`}>{skill.displayName}</span>
      {/* WHY the badge takes the spare height (mt-auto), not the description: a description stretched by flex-1 showed
          a cut third line under its two-line limit whenever a neighbouring tile's longer name made the row taller. */}
      <span className="text-2xs text-fg-muted mt-1 leading-snug line-clamp-2">{skill.description}</span>
      {unavailable && <span className="text-2xs text-fg mt-1 leading-snug">{unavailable}</span>}
      <div className="mt-auto pt-2 self-start">{badge}</div>
    </div>
  );
}

// Default shallow compare (no custom comparator) is now SAFE: `handlersRef`
// is the SAME ref object on every render of the outer SkillCard below (only
// its `.current` mutates), and the rest are primitives/skill's own identity —
// exactly "data props only", as intended.
const SkillCardMemo = React.memo(SkillCardImpl);

// Outer, UNMEMOIZED wrapper — called fresh on every CommandDrawer render
// (like ResumeBrowser itself, which owns rowActions.current). Its only job is
// keeping handlersRef current so SkillCardMemo can skip re-rendering on data
// alone without ever risking a stale click handler.
function SkillCard({ skill, onClick, favorite, pluginBadge, unavailable }: Props) {
  const handlersRef = useRef<Handlers>({ onClick, onToggle: favorite?.onToggle, onPluginClick: pluginBadge?.onClick });
  handlersRef.current = { onClick, onToggle: favorite?.onToggle, onPluginClick: pluginBadge?.onClick };
  return (
    <SkillCardMemo
      skill={skill}
      handlersRef={handlersRef}
      hasFavorite={favorite != null}
      favoriteFilled={favorite?.filled ?? false}
      hasPluginBadge={pluginBadge != null}
      pluginName={pluginBadge?.name}
      unavailable={unavailable}
    />
  );
}

export default SkillCard;
