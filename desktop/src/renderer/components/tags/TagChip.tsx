import React, { useState } from 'react';
import './TagChip.css';
import type { TagRecord } from '../../../shared/tags';
import { tagColorCss } from '../../../shared/tags';

// A tag, in the session status pill's shape with a filled tag icon. The tag colour is only in
// icon, tint and border, never the word (fixed palette, unreadable on pale themes), blended
// with --fg so it works on dark and pale themes.

/** The × / + disc; sizes leave some pill above and below (15, 18, 26px pills). */
const DISC = { xs: 'w-2.5 h-2.5', sm: 'w-3 h-3', md: 'w-4 h-4' } as const;
// `disabled` is for the voice vocabulary chips, while a save runs.
export function ChipAction({ kind, label, onClick, size = 'sm', disabled = false }: { kind: 'remove' | 'add'; label: string; onClick: () => void; size?: keyof typeof DISC; disabled?: boolean }) {
  return (
    <button type="button" aria-label={`${kind === 'remove' ? 'Remove' : 'Add'} ${label}`} disabled={disabled}
      onClick={(e) => { e.stopPropagation(); onClick(); }}
      className={`${DISC[size]} shrink-0 inline-flex items-center justify-center rounded-full text-fg-2 hover:text-fg bg-edge-dim hover:bg-edge transition-colors disabled:opacity-50 disabled:cursor-not-allowed`}>
      <svg viewBox="0 0 12 12" className={size === 'md' ? 'w-2 h-2' : 'w-1.5 h-1.5'} fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" aria-hidden>
        {kind === 'remove' ? <path d="M3 3l6 6M9 3l-6 6" /> : <path d="M6 2.5v7M2.5 6h7" />}
      </svg>
    </button>
  );
}

/**
 * Icon and word as ONE line: separate boxes round to device pixels separately and sit a pixel
 * apart. The line is trimmed to the letters; see TagChip.css.
 */
export function TagWord({ label, size, iconClass = '', iconStyle }: { label: string; size: 12 | 14 | 16; iconClass?: string; iconStyle?: React.CSSProperties }) {
  const caps = /\p{Lu}/u.test(label);
  return (
    <span className={`tag-line ${caps ? 'tag-line--caps' : ''}`} style={{ '--tag-ico': `${size}px` } as React.CSSProperties}>
      <span className={`tag-ico ${iconClass}`} style={iconStyle}><FilledTag className="block w-full h-full" /></span>
      {label}
    </span>
  );
}

export const mix = (color: string) => `color-mix(in srgb, ${tagColorCss(color)} 75%, var(--fg))`;

// Fixed height: the trimmed line no longer props the pill open.
export function TagChip({ tag, onRemove, onAdd, dim = false, archivedLook = false, className = '' }: {
  tag: Pick<TagRecord, 'label' | 'color'>;
  onRemove?: () => void;
  onAdd?: () => void;
  /** Not on this session. */
  dim?: boolean;
  archivedLook?: boolean;
  className?: string;
}) {
  const c = mix(tag.color);
  const action = onRemove ? <ChipAction kind="remove" label={tag.label} onClick={onRemove} size="xs" />
    : onAdd ? <ChipAction kind="add" label={tag.label} onClick={onAdd} size="xs" /> : null;

  if (archivedLook) {
    return (
      <span className={`shrink-0 inline-flex items-center gap-1 pl-1 ${action ? 'pr-1' : 'pr-1.5'} h-3.75 rounded-full border border-edge-dim bg-inset text-4xs leading-none text-fg-muted opacity-70 ${className}`}>
        <TagWord label={tag.label} size={12} iconClass="text-fg-faint" />{action}
      </span>
    );
  }
  return (
    <span className={`shrink-0 inline-flex items-center gap-1 pl-1 ${action ? 'pr-1' : 'pr-1.5'} h-3.75 rounded-full border text-4xs leading-none ${dim ? 'text-fg-muted border-dashed' : 'text-fg-2'} ${className}`}
      style={{ backgroundColor: dim ? 'transparent' : `color-mix(in srgb, ${c} 15%, transparent)`, borderColor: `color-mix(in srgb, ${c} ${dim ? 40 : 30}%, transparent)` }}>
      <TagWord label={tag.label} size={12} iconStyle={{ color: c }} />{action}
    </span>
  );
}

/** The ring keeps stacked tags apart; mirrored like TagGlyph. */
function FilledTag({ className = '' }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 24 24" aria-hidden>
      <g transform="translate(24,0) scale(-1,1)">
        <path d="M3 12.5V4.5A1.5 1.5 0 014.5 3h8l8.5 8.5a1.5 1.5 0 010 2.1l-6.9 6.9a1.5 1.5 0 01-2.1 0L3 12.5z"
          fill="currentColor" stroke="var(--panel)" strokeWidth={2.5} strokeLinejoin="round" />
        <circle cx="7.75" cy="7.75" r="1.6" fill="var(--panel)" />
      </g>
    </svg>
  );
}

export function TagIconStack({ tags, className = '' }: { tags: Pick<TagRecord, 'label' | 'color'>[]; className?: string }) {
  return (
    <span className={`inline-flex items-center ${className}`} aria-hidden>
      {tags.map((t, i) => (
        <span key={i} className={`flex ${i ? '-ml-2' : ''}`} style={{ color: mix(t.color), zIndex: tags.length - i }}>
          <FilledTag className="w-3.5 h-3.5" />
        </span>
      ))}
    </span>
  );
}

/** 3+ tags collapse to one button that rolls out on hover, focus or tap. */
export function TagStack({ tags }: { tags: Pick<TagRecord, 'label' | 'color'>[] }) {
  const [open, setOpen] = useState(false);
  return (
    <span
      role="button"
      tabIndex={0}
      aria-label={`${tags.length} tags: ${tags.map((t) => t.label).join(', ')}`}
      aria-expanded={open}
      onMouseEnter={() => setOpen(true)} onMouseLeave={() => setOpen(false)}
      onFocus={() => setOpen(true)} onBlur={() => setOpen(false)}
      onClick={(e) => { e.stopPropagation(); setOpen((v) => !v); }}
      className="shrink-0 inline-flex items-center rounded-full focus:outline-none focus-visible:ring-2 focus-visible:ring-accent"
    >
      {open ? (
        <span className="inline-flex items-center gap-1">
          {tags.map((t, i) => <TagChip key={i} tag={t} />)}
        </span>
      ) : (
        <span className="inline-flex items-center px-1 py-0.25 rounded-full border border-edge-dim bg-inset">
          <TagIconStack tags={tags} />
        </span>
      )}
    </span>
  );
}
