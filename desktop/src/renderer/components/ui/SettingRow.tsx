import React from 'react';
import { FOCUS_RING } from './Button';
import { Radio } from './Radio';
import { Tooltip } from './Tooltip';

/**
 * The setting row: any label plus control. ONE rule: the description lives in the left column
 * under the title, never elsewhere. Two densities by ROLE: `nav` (opens a dialog or sub-view,
 * text-sm) and `item` (one of N being scanned or toggled, text-xs).
 */

export type SettingRowVariant = 'nav' | 'item';

/**
 * A dot centred on the capitals: an empty inline-block sits on the baseline, so margin =
 * (cap − dot) / 2. align-middle and flex centring both sit low.
 */
const DOT_ON_CAPS: React.CSSProperties = { marginBottom: 'calc((1cap - 0.375rem) / 2)' };

export function RowStatus({ dotClassName, children }: { dotClassName: string; children: React.ReactNode }) {
  return (
    <>
      <span className={`inline-block w-1.5 h-1.5 rounded-full mr-1.5 ${dotClassName}`} style={DOT_ON_CAPS} />
      {children}
    </>
  );
}

const DENSITY: Record<SettingRowVariant, { title: string; desc: string }> = {
  nav: { title: 'text-sm', desc: 'text-2xs' },
  item: { title: 'text-xs', desc: 'text-3xs' },
};

/**
 * Shared geometry so nav and item rows stack without a seam. `stepped-hover` frame-budgets the
 * fade (33 rows inside the largest backdrop-filter region). Keep it a plain string literal
 * matching CARD_LEVEL_1 (cardLevels.ts) by hand: the ast-grep guard
 * setting-row-base-is-stepped-hover only matches a plain string.
 */
const SETTING_ROW_BASE = 'surface-1 w-full flex items-center gap-3 px-3 py-2 bg-inset/50 border border-edge-card rounded-lg text-left transition-colors stepped-hover';

/** items-center, so the chevron sits beside a two-line row. */

export type SettingRowProps = {
  title: React.ReactNode;
  /** Always under the title, never anywhere else. */
  description?: React.ReactNode;
  /** `nav` rows reserve a 32x20 box so titles align. */
  icon?: React.ReactNode;
  variant?: SettingRowVariant;
  /** At most one of Toggle, small Button, or `value`. Omit on a navigating row (`onClick`). */
  control?: React.ReactNode;
  /** Read-only value in the control slot. */
  value?: React.ReactNode;
  /** Between the text and the control (a badge). */
  accessory?: React.ReactNode;
  /**
   * Under the description, for a control too wide to sit beside it on a phone; use INSTEAD of
   * `control`. (The description is a <p> and cannot hold one.)
   */
  below?: React.ReactNode;
  /** Whole-row click: a <button> with a chevron, so the row must hold nothing interactive. */
  onClick?: () => void;
  /** Radio row: the whole tile is the hit target, the Radio the tab stop. Pair with <RadioGroup>. */
  selected?: boolean;
  onSelect?: () => void;
  /** Roving tabindex from RadioGroup. */
  radioTabIndex?: number;
  /** Only for titles that are unbounded user data. */
  truncateTitle?: boolean;
  /** Accessible name for the radio when the title is not a string. */
  radioLabel?: string;
  disabled?: boolean;
  /** Expand-in-place row: a down-turned chevron plus aria-expanded, never a leading "›". */
  expanded?: boolean;
  descriptionClassName?: string;
  /** The row IS its card's header: no tint, outline or side padding of its own. */
  header?: boolean;
  className?: string;
};

export function SettingRow({
  title,
  description,
  icon,
  variant = 'nav',
  control,
  value,
  accessory,
  below,
  onClick,
  selected,
  onSelect,
  radioTabIndex,
  radioLabel,
  truncateTitle,
  expanded,
  disabled,
  descriptionClassName,
  header = false,
  className = '',
}: SettingRowProps) {
  const d = DENSITY[variant];
  // A <button> only when nothing inside is focusable.
  const isButton = !!onClick && !control && !value && !onSelect;
  // Hover follows the hit target, not the element type.
  const clickable = !!onClick || !!onSelect;
  // A clickable header takes no tint of its own (it cuts off mid-card); FoldRow lights the card.
  const hover = clickable && !disabled ? (header ? ' cursor-pointer' : ' hover:bg-inset cursor-pointer') : '';

  const label = typeof title === 'string' ? title : undefined;

  const body = (
    <>
      {onSelect !== undefined && (
        <Radio
          checked={!!selected}
          onChange={onSelect}
          tabIndex={radioTabIndex}
          aria-label={radioLabel ?? label}
          disabled={disabled}
        />
      )}
      {icon &&
        (variant === 'nav' ? (
          // Fixed box so titles start at the same x.
          <div className="flex items-center justify-center shrink-0" style={{ width: 32, height: 20 }}>
            {icon}
          </div>
        ) : (
          <div className="shrink-0 flex items-center">{icon}</div>
        ))}
      <div className="flex-1 min-w-0">
        <Tooltip text={label ?? ''}>
          <div className={`${d.title} text-fg font-medium ${truncateTitle ? 'truncate' : ''}`}>
            {title}
          </div>
        </Tooltip>
        {description && (
          // `truncate` on nav only; in-menu descriptions must wrap.
          <p
            className={`${d.desc} -mt-0.5 ${variant === 'nav' ? 'truncate' : ''} ${descriptionClassName ?? 'text-fg-muted'}`}
          >
            {description}
          </p>
        )}
        {below}
      </div>
      {accessory}
      {value !== undefined && (
        <span className={`${d.title} text-fg-dim font-mono shrink-0`}>{value}</span>
      )}
      {control &&
        (onClick ? (
          // A control row may also click as a whole row: the control's click must not bubble, or a
          // toggle fires twice.
          <span className="shrink-0" onClick={(e) => e.stopPropagation()}>
            {control}
          </span>
        ) : (
          control
        ))}
      {isButton && (
        <svg
          className={`w-4 h-4 text-fg-muted shrink-0 transition-transform ${expanded ? 'rotate-90' : ''}`}
          fill="none"
          viewBox="0 0 24 24"
          stroke="currentColor"
          strokeWidth={2}
        >
          <path strokeLinecap="round" strokeLinejoin="round" d="M9 5l7 7-7 7" />
        </svg>
      )}
    </>
  );

  // `header` swaps only the box.
  const base = header ? SETTING_ROW_BASE.replace('surface-1 ', '').replace(' px-3 py-2 bg-inset/50 border border-edge-card rounded-lg', ' py-1') : SETTING_ROW_BASE;
  const cls = `${base}${hover} ${disabled ? 'opacity-50' : ''} ${className}`.trim();

  if (isButton) {
    return (
      <button type="button" onClick={onClick} disabled={disabled} aria-expanded={expanded} className={`${cls} ${FOCUS_RING}`}>
        {body}
      </button>
    );
  }

  // A <div> has no disabled attribute, so block the handler here.
  return (
    <div className={cls} onClick={disabled ? undefined : (onSelect ?? onClick)}>
      {body}
    </div>
  );
}
