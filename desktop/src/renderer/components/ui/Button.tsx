import React from 'react';
import { Tooltip } from './Tooltip';

/**
 * The one button: never hand-roll `bg-accent text-on-accent` (design rule 1). The recipes are owner-approved.
 */

export type ButtonVariant = 'primary' | 'secondary' | 'ghost' | 'danger' | 'danger-outline' | 'charge' | 'on-accent' | 'on-accent-outline' | 'on-accent-solid' | 'raised' | 'toggle' | 'toggle-accent' | 'ghost-remove';
export type ButtonSize = 'sm' | 'md' | 'footer' | 'lg' | 'xl' | 'icon' | 'icon-sm' | 'icon-xs' | 'icon-lg';

/**
 * The one focus ring, imported by the other controls. The offset paints a canvas-coloured
 * halo on panels: reviewed and kept, don't "fix" it.
 */
export const FOCUS_RING =
  'focus-visible:ring-2 focus-visible:ring-accent focus-visible:ring-offset-2 focus-visible:ring-offset-canvas';

/**
 * rounded-control (--radius-control) is the one control radius. A size may replace the base
 * radius and weight (the xl pill).
 */
const BUTTON_BASE =
  'inline-flex items-center justify-center gap-1.5 font-medium rounded-control transition-colors ' +
  'disabled:opacity-50 disabled:cursor-not-allowed ' +
  FOCUS_RING;

/**
 * Hover and press are one background-fade ladder (styles/motion.css); the label stays crisp
 * (no brightness or opacity tricks). danger uses the derived on-destructive colour, never
 * white (packs override it); danger-outline's label uses destructive-fg because
 * --destructive is too dark to read as text on dark themes. Filled variants carry a
 * transparent border so they match outlined buttons' height.
 */
const BUTTON_VARIANT: Record<ButtonVariant, string> = {
  primary: 'border border-transparent bg-accent text-on-accent hover:bg-accent/90 active:bg-accent/80',
  // edge-strong: a theme's own --edge can be invisible over its wallpaper.
  secondary: 'border border-edge-strong text-fg-2 hover:bg-inset active:bg-edge',
  ghost: 'text-fg-dim hover:text-fg hover:bg-inset active:bg-edge',
  danger: 'border border-transparent bg-destructive text-on-destructive hover:bg-destructive/90 active:bg-destructive/80',
  'danger-outline': 'border border-destructive/50 text-destructive-fg hover:bg-destructive/10 active:bg-destructive/20',
  // Actions that cost money: a fixed orange on every theme. A variant because a className
  // colour cannot beat the primary fill.
  charge: 'border border-transparent bg-amber-700 text-black hover:bg-amber-700/90 active:bg-amber-700/80',
  // ghost for a control ON an accent surface: both fill and text derive from --on-accent.
  'on-accent': 'text-on-accent/80 hover:text-on-accent hover:bg-on-accent/15 active:bg-on-accent/25',
  // Outlined/filled pair inside a sent bubble: primary's accent would vanish into it, so these
  // use the bubble's own text colour.
  'on-accent-outline': 'border border-on-accent/45 text-on-accent hover:bg-on-accent/15 active:bg-on-accent/25',
  'on-accent-solid': 'border border-transparent bg-on-accent text-accent hover:bg-on-accent/90 active:bg-on-accent/80',
  // A control ON a picture or chip: solid fill so it shows over any image.
  raised: 'bg-panel border border-edge text-fg-2 hover:bg-edge',
  // A bin: ghost that turns red on hover (guide "A remove is a bin, red on hover"). A variant because a
  // className `hover:text-destructive-fg` loses to ghost's `hover:text-fg` in the stylesheet.
  'ghost-remove': 'text-fg-dim hover:text-destructive-fg hover:bg-inset active:bg-edge',
  // ghost with an aria-pressed "on" state.
  toggle: 'text-fg-dim hover:text-fg hover:bg-inset active:bg-edge aria-pressed:bg-inset aria-pressed:text-fg',
  // A formatting button: on is the accent, as the sheet tabs beside it.
  'toggle-accent': 'text-fg hover:bg-inset active:bg-edge aria-pressed:bg-accent aria-pressed:text-on-accent',
};

/**
 * sm: inline row actions. md: forms and footers. footer: the taller full-width buttons pinned to a popup's bottom. lg: page CTAs. xl: first-run sign-in pills,
 * the one pill exception. icon: square (aria-label required). icon-sm: on chip-height bars.
 * icon-xs: 16px on a thumbnail, with the touch hit area.
 * icon-lg: 48px round, floating over content (a page's chat button).
 */
const BUTTON_SIZE: Record<ButtonSize, string> = {
  sm: 'text-2xs px-2.5 py-1',
  md: 'text-xs px-3 py-1.5',
  footer: 'text-xs px-3 py-2.5',
  lg: 'text-sm px-4 py-2',
  xl: 'text-base px-6 py-3 font-semibold rounded-full',
  icon: 'w-7 h-7 p-0',
  'icon-sm': 'w-5 h-5 p-0',
  'icon-xs': 'w-4 h-4 p-0 rounded-full text-3xs leading-none',
  'icon-lg': 'w-12 h-12 p-0 rounded-full justify-center',
};

/** Under the touch guideline: .coarse-hit widens the tap area on touch devices only. */
const NEEDS_COARSE_HIT: ReadonlySet<ButtonSize> = new Set<ButtonSize>(['sm', 'icon', 'icon-sm', 'icon-xs']);

type NativeButtonProps = React.ButtonHTMLAttributes<HTMLButtonElement>;

type CommonProps = NativeButtonProps & {
  variant?: ButtonVariant;
};

/** No text, so the type requires aria-label. */
type SizeProps =
  | { size?: Exclude<ButtonSize, 'icon' | 'icon-sm' | 'icon-xs' | 'icon-lg'> }
  | { size: 'icon' | 'icon-sm' | 'icon-xs' | 'icon-lg'; 'aria-label': string };

export type ButtonProps = CommonProps & SizeProps;

/**
 * Groups where a caller's className must REPLACE the base: Tailwind resolves competing
 * utilities by CSS source order, not class order. A tiny tailwind-merge stand-in for the
 * classes we emit; variant-prefixed classes never match and are kept.
 */
const CONFLICT_GROUPS: readonly RegExp[] = [
  /^rounded(-|$)/,
  // Display: `.hidden` is emitted before `.inline-flex`, so `hidden sm:inline-flex` needs the
  // base dropped. Anchored so `flex-1` / `grid-cols-*` are not display tokens.
  /^(hidden|block|inline-block|inline|flex|inline-flex|grid|inline-grid|contents)$/,
  // Font SIZE only, not text colours.
  /^text-(4xs|3xs|2xs|xs|sm|base|lg|xl)$/,
  // Per-axis groups, so a caller's px-8 does not drop the size's py-2. Pinned by Button.test.tsx.
  /^px-/,
  /^py-/,
  /^pt-/,
  /^pr-/,
  /^pb-/,
  /^pl-/,
  /^w-/,
  /^h-/,
  /^gap-/,
  /^font-(thin|extralight|light|normal|medium|semibold|bold|extrabold|black)$/,
];

/** p-N belongs to every padding group, so it beats px-/py- and vice versa. */
function groupsFor(token: string): RegExp[] {
  if (/^p-\d/.test(token)) return CONFLICT_GROUPS.filter((re) => re.source.startsWith('^p'));
  const g = CONFLICT_GROUPS.find((re) => re.test(token));
  return g ? [g] : [];
}

export function mergeClasses(base: string, override: string): string {
  const overrides = override.split(/\s+/).filter(Boolean);
  if (overrides.length === 0) return base;

  const overrideGroups = new Set(overrides.flatMap(groupsFor));

  const kept = base
    .split(/\s+/)
    .filter(Boolean)
    .filter((token) => {
      const groups = groupsFor(token);
      if (groups.length === 0) return true;
      return !groups.some((g) => overrideGroups.has(g));
    });

  return [...kept, ...overrides].join(' ');
}

export function buttonClasses(
  variant: ButtonVariant = 'primary',
  size: ButtonSize = 'md',
  className = '',
): string {
  // The size is merged, not appended, or xl's and icon-xs's radius would lose to the base.
  const base = mergeClasses(
    `${BUTTON_BASE} ${BUTTON_VARIANT[variant]}`,
    [BUTTON_SIZE[size], NEEDS_COARSE_HIT.has(size) ? 'coarse-hit' : ''].filter(Boolean).join(' '),
  );

  return mergeClasses(base, className).trim();
}

export const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { variant = 'primary', className = '', type, ...rest },
  ref,
) {
  const size = (rest as { size?: ButtonSize }).size ?? 'md';
  const { size: _omit, title, ...domProps } = rest as NativeButtonProps & { size?: ButtonSize };

  const button = (
    <button
      ref={ref}
      // So a Button in a <form> never submits by accident.
      type={type ?? 'button'}
      className={buttonClasses(variant, size, className)}
      {...domProps}
    />
  );
  // `title` renders as the app's own tooltip. Always wrapped (empty = no hint): adding and
  // removing the wrapper would remount the button mid-use.
  return <Tooltip text={title ?? ''}>{button}</Tooltip>;
});
