import React, { useRef } from 'react';
import type { SkillEntry } from '../../shared/types';
import FavoriteStar from './marketplace/FavoriteStar';
import { CARD_LEVEL_1 } from './ui';
import { Tooltip } from './ui';
import { isOwnSkill } from './marketplace/own-skill';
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
  favorite?: FavoriteProps;
  /** Replaces the source tag with a pill linking to the parent plugin's detail page. */
  pluginBadge?: PluginBadgeProps;
  /** Why this skill can't start in this chat: greys the card and disables pressing. */
  unavailable?: string;
  /** Marked as the one Enter would pick from the message box. */
  highlighted?: boolean;
}

// Every badge here is identity, not status, so none gets a status colour.
const IDENTITY_BADGE =
  'bg-accent/15 text-accent border border-accent/30';

const typeLabels: Record<string, string> = {
  prompt: 'Prompt',
  plugin: 'Plugin',
};

// Corner icon to the same plugin detail page as PluginBadge.
function MarketplaceIconButton({ onClick }: { onClick: () => void }) {
  return (
    <Tooltip text="Show marketplace detail page">
      <button
        type="button"
        onClick={(e) => { e.stopPropagation(); onClick(); }}
        className="p-1 rounded-md text-fg-dim hover:text-fg hover:bg-edge transition-colors"
      >
        <svg width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}>
          <path strokeLinecap="round" strokeLinejoin="round" d="M13.5 21v-7.5a.75.75 0 0 1 .75-.75h3a.75.75 0 0 1 .75.75V21m-4.5 0H2.36m11.14 0H18m0 0h3.64m-1.39 0V9.349M3.75 21V9.349m0 0a3.001 3.001 0 0 0 3.75-.615A2.993 2.993 0 0 0 9.75 9.75c.896 0 1.7-.393 2.25-1.016a2.993 2.993 0 0 0 2.25 1.016c.896 0 1.7-.393 2.25-1.016a3.001 3.001 0 0 0 3.75.614m-16.5 0a3.004 3.004 0 0 1-.621-4.72l1.189-1.19A1.5 1.5 0 0 1 5.378 3h13.243a1.5 1.5 0 0 1 1.06.44l1.19 1.189a3 3 0 0 1-.621 4.72M6.75 18h3.75a.75.75 0 0 0 .75-.75V13.5a.75.75 0 0 0-.75-.75H6.75a.75.75 0 0 0-.75.75v3.75c0 .414.336.75.75.75Z" />
        </svg>
      </button>
    </Tooltip>
  );
}

// Stops propagation so the card's onClick does not also fire.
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

function SourceTag({ skill }: { skill: SkillEntry }) {
  // "YC" = first-party plugin with a bare skill id; a "plugin:skill" id shows "Plugin".
  const label = skill.source === 'project' ? 'This project'
    : isOwnSkill(skill) ? 'Made by you'
    : isFirstPartyPluginName(skill.pluginName) && !skill.id.includes(':')
    ? 'YC'
    : (typeLabels[skill.type] ?? 'Plugin');
  return (
    <span className={`text-4xs font-medium px-1 py-0.5 rounded-sm shrink-0 ${IDENTITY_BADGE}`}>
      {label}
    </span>
  );
}

// Latest handlers, read through a ref: CommandDrawer rebuilds them every render, and a memo
// comparator that ignored them would keep calling stale ones.
type Handlers = {
  onClick: (skill: SkillEntry) => void;
  onToggle?: () => void;
  onPluginClick?: () => void;
};

// Root is a <div role="button"> so the FavoriteStar <button> is not nested in a button.
// Handlers come through `handlersRef`, so a default shallow memo on data is safe: the
// unmemoized outer SkillCard refreshes the ref on every render.
function SkillCardImpl({ skill, handlersRef, hasFavorite, favoriteFilled, hasPluginBadge, pluginName, unavailable, highlighted }: {
  skill: SkillEntry;
  handlersRef: React.RefObject<Handlers>;
  hasFavorite: boolean;
  favoriteFilled: boolean;
  hasPluginBadge: boolean;
  pluginName?: string;
  unavailable?: string;
  highlighted?: boolean;
}) {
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
      // The card Enter would pick while the person types after "/".
      aria-current={highlighted || undefined}
      onClick={onCardClick}
      onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); onCardClick(); } }}
      // The first-level card, not the panel colour: the drawer itself is bg-panel.
      className={`relative ${CARD_LEVEL_1} p-3 text-left flex flex-col focus:outline-none focus-visible:ring-2 focus-visible:ring-accent ${highlighted ? 'ring-2 ring-accent ' : ''}${unavailable ? 'opacity-50 cursor-not-allowed' : 'card-interactive cursor-pointer'}`}
    >
      {(hasFavorite || hasPluginBadge) && (
        // Each icon has its own hover square: one shared pill read as a single button.
        <div className="absolute top-1.5 right-1.5 flex items-center gap-0.5">
          {hasPluginBadge && <MarketplaceIconButton onClick={onPluginClick} />}
          {hasFavorite && (
            <FavoriteStar size="sm" bg filled={favoriteFilled} onToggle={onFavoriteToggle} />
          )}
        </div>
      )}
      {/* Right padding keeps the name clear of the floating icons. */}
      <span className={`text-sm font-medium text-fg leading-tight ${hasFavorite && hasPluginBadge ? 'pr-10' : hasFavorite || hasPluginBadge ? 'pr-4' : ''}`}>{skill.displayName}</span>
      {/* mt-auto goes on the badge: a flex-1 description shows a cut third line. */}
      <span className="text-2xs text-fg-muted mt-1 leading-snug line-clamp-2">{skill.description}</span>
      {unavailable && <span className="text-2xs text-fg mt-1 leading-snug">{unavailable}</span>}
      <div className="mt-auto pt-2 self-start">{badge}</div>
    </div>
  );
}

const SkillCardMemo = React.memo(SkillCardImpl);

// Unmemoized on purpose: it keeps handlersRef current.
function SkillCard({ skill, onClick, favorite, pluginBadge, unavailable, highlighted }: Props) {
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
      highlighted={highlighted}
    />
  );
}

export default SkillCard;
