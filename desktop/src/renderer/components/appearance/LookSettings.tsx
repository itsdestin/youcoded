// The "Look" parts of Settings → Appearance: the user's choices laid over every theme
// (themes/look-overrides.ts). Every control's first choice is "Theme" (field absent), so
// nobody's look changes until they change something. Everything but Layout sits behind
// "Additional customizations".

import { useState, type ReactNode } from 'react';
import { useTheme } from '../../state/theme-context';
import type { BubbleStyle, ChromeStyle, LoadedTheme } from '../../themes/theme-types';
import {
  GLASS_DEFAULTS, GLASS_PRESETS, LOOK_PARTICLES, hasAnyOverride, hasSeeThroughBackground, themeRoundness,
  type GlassField, type GlassPreset, type GlassValues, type LookOverrides, type LookParticles,
} from '../../themes/look-overrides';
import { TERMINAL_WALLPAPER_OPACITY_FLOOR } from '../../themes/theme-engine';
import { Button, FoldRow, RadioGroup, SegmentedTabs, SettingRow, Slider, Toggle, FOCUS_RING } from '../ui';

// "Theme" = the absent field. One word for every picker's first choice and the reset button.
const THEME = 'theme';
const AUTO = 'Theme';

const CHROME_LABEL: Record<ChromeStyle, string> = {
  default: 'Framed',
  floating: 'Floating bars',
  float: 'Minimalist',
};
const BUBBLE_CHOICES = ['default', 'pill', 'flat', 'bordered'] as const;
const BUBBLE_LABEL: Record<BubbleStyle, string> = {
  default: 'Standard', pill: 'Pill', flat: 'Flat', bordered: 'Outlined',
};
// Each picture is a tiny chat window in the ACTIVE theme's own colours, shaped like its setting.

function Mini({ children }: { children: ReactNode }) {
  return <div className="relative w-full h-11 rounded-md overflow-hidden bg-canvas border border-edge-dim" aria-hidden="true">{children}</div>;
}

/** Mirrors the bubble-style rules in globals.css. */
function MiniBubbles({ style }: { style: BubbleStyle }) {
  const shape = (side: 'user' | 'reply') => {
    if (style === 'pill') return 'rounded-full';
    if (style === 'flat') return 'rounded-none border-l-2 border-edge';
    if (style === 'bordered') return 'rounded-sm border border-edge';
    return side === 'user' ? 'rounded-md rounded-br-none' : 'rounded-md rounded-bl-none';
  };
  return (
    <Mini>
      <div className="absolute inset-x-1.5 top-1.5 flex flex-col gap-1">
        <div className={`self-end w-3/5 h-3.5 bg-accent ${shape('user')}`} />
        <div className={`self-start w-3/4 h-4 bg-inset ${shape('reply')}`} />
      </div>
    </Mini>
  );
}

function MiniLayout({ style }: { style: ChromeStyle }) {
  const chip = 'bg-panel border border-edge-dim';
  return (
    <Mini>
      {/* Framed is one continuous frame with the chat set into it, not four strips. */}
      {style === 'default' && (
        <div className="absolute inset-0 bg-panel">
          <div className="absolute left-1 right-1 top-2 bottom-3 rounded-sm bg-canvas border border-edge" />
          <div className="absolute left-2 right-2 bottom-1 h-1.5 rounded-full bg-inset" />
        </div>
      )}
      {/* Drawn after the frame so it sits on top. */}
      <div className={`absolute inset-x-3 ${style === 'default' ? 'top-3' : 'top-3.5'} flex flex-col gap-0.5`}>
        <div className="self-end w-1/2 h-1.5 rounded-sm bg-accent" />
        <div className="self-start w-3/5 h-1.5 rounded-sm bg-inset" />
      </div>
      {style === 'floating' && (
        <>
          <div className={`absolute inset-x-1.5 top-1 h-2 rounded-full ${chip}`} />
          <div className={`absolute inset-x-1.5 bottom-1 h-2.5 rounded-full ${chip}`} />
        </>
      )}
      {style === 'float' && (
        <>
          <div className={`absolute left-1.5 top-1 w-1.5 h-1.5 rounded-full ${chip}`} />
          <div className={`absolute left-3.5 top-1 w-1.5 h-1.5 rounded-full ${chip}`} />
          <div className={`absolute right-1.5 top-1 w-4 h-1.5 rounded-full ${chip}`} />
          <div className={`absolute left-1/4 right-1/4 bottom-2.5 h-2 rounded-full ${chip}`} />
          <div className="absolute left-1/4 right-1/4 bottom-1 flex justify-center gap-0.5">
            <span className={`w-2 h-1 rounded-full ${chip}`} /><span className={`w-2 h-1 rounded-full ${chip}`} /><span className={`w-1.5 h-1 rounded-full ${chip}`} />
          </div>
        </>
      )}
    </Mini>
  );
}

/** 0 square … 1 round. */
function MiniCorners({ r }: { r: number }) {
  return (
    <Mini>
      <div className="absolute inset-x-2 top-1.5 bottom-1.5 bg-inset border border-edge-dim flex items-end justify-end p-1" style={{ borderRadius: `${r * 10}px` }}>
        <div className="w-5 h-2.5 bg-accent" style={{ borderRadius: `${r * 5 + 0.5}px` }} />
      </div>
    </Mini>
  );
}

// Static class names so Tailwind generates them.
const GRID_COLS: Record<number, string> = { 3: 'grid-cols-3', 4: 'grid-cols-4', 5: 'grid-cols-5' };

/** The first tile is always Theme. `value` null = a saved value no tile matches. */
function TilePicker<T extends string>({ label, choices, value, onChange, picture, name, autoIs }: {
  label: string;
  choices: readonly T[];
  value: T | undefined | null;
  onChange: (v: T | undefined) => void;
  picture: (id: T | typeof THEME) => ReactNode;
  name: (id: T) => string;
  autoIs: string;
}) {
  const current = value === undefined ? THEME : value;
  const all = [THEME, ...choices] as (T | typeof THEME)[];
  return (
    <RadioGroup
      options={all}
      value={current ?? ''}
      onChange={(id) => onChange(id === THEME ? undefined : id as T)}
      aria-label={label}
      className={`grid gap-1.5 ${GRID_COLS[all.length] ?? 'grid-cols-4'}`}
    >
      {all.map((id) => {
        const selected = id === current;
        return (
          <button
            key={id}
            type="button"
            role="radio"
            aria-checked={selected}
            tabIndex={selected || (current === null && id === THEME) ? 0 : -1}
            onClick={() => onChange(id === THEME ? undefined : id as T)}
            className={`flex flex-col items-center gap-1 px-1 pt-1 pb-2 rounded-lg border transition-colors ${FOCUS_RING} ${selected ? 'border-accent bg-inset' : 'border-transparent hover:bg-inset/50'}`}
          >
            {picture(id)}
            <span className={`text-3xs leading-tight text-center truncate max-w-full ${selected ? 'text-fg font-medium' : 'text-fg-2'}`}>
              {id === THEME ? AUTO : name(id as T)}
            </span>
            {id === THEME && <span className="text-4xs text-fg-muted leading-none -mt-0.5 truncate max-w-full">{autoIs}</span>}
          </button>
        );
      })}
    </RadioGroup>
  );
}

function LookSlider({
  label, min, max, step, value, onChange, format, disabled = false,
}: {
  label: string;
  min: number; max: number; step: number;
  value: number;
  onChange: (v: number) => void;
  format: (v: number) => string;
  disabled?: boolean;
}) {
  return (
    <div className={`flex items-center justify-between gap-3 ${disabled ? 'opacity-60' : ''}`}>
      {/* Fixed label column so sliders align. */}
      <span className="text-xs text-fg-2 shrink-0 w-28">{label}</span>
      <div className="flex items-center gap-2 flex-1">
        <Slider min={min} max={max} step={step} value={value} disabled={disabled}
          aria-label={label} aria-valuetext={format(value)} onChange={onChange} />
        <span className="text-3xs text-fg-muted w-9 text-right">{format(value)}</span>
      </div>
    </div>
  );
}

const pct = (v: number) => `${Math.round(v * 100)}%`;
const whole = (v: number) => String(Math.round(v));

const GLASS_SLIDERS: { field: GlassField; label: string; min: number; max: number; step: number; format: (v: number) => string; blur?: boolean; terminal?: boolean; filter?: boolean }[] = [
  { field: 'panels-blur', label: 'Panel blur', min: 0, max: 30, step: 1, format: whole, blur: true },
  { field: 'panels-opacity', label: 'Panel opacity', min: 0.3, max: 1, step: 0.02, format: pct },
  { field: 'bubble-blur', label: 'Bubble blur', min: 0, max: 24, step: 1, format: whole, blur: true },
  { field: 'bubble-opacity', label: 'Bubble opacity', min: 0.3, max: 1, step: 0.02, format: pct },
  // The engine raises anything lower to this, so start there.
  { field: 'terminal-opacity', label: 'Terminal opacity', min: TERMINAL_WALLPAPER_OPACITY_FLOOR, max: 1, step: 0.02, format: pct, terminal: true },
  { field: 'terminal-blur', label: 'Terminal blur', min: 0, max: 30, step: 1, format: whole, blur: true, terminal: true, filter: true },
  { field: 'terminal-brightness', label: 'Terminal brightness', min: 0.5, max: 1.2, step: 0.02, format: pct, terminal: true, filter: true },
];

function StackedRow({ title, hint, children }: { title: string; hint?: ReactNode; children: ReactNode }) {
  return (
    <div className="space-y-2">
      <div>
        <div className="text-xs font-medium text-fg">{title}</div>
        {hint && <p className="text-3xs text-fg-muted">{hint}</p>}
      </div>
      {children}
    </div>
  );
}

export function GlassSettings({ active, raw, look, set, reducedEffects }: {
  active: LoadedTheme; raw: LoadedTheme; look: LookOverrides; set: (next: LookOverrides) => void; reducedEffects: boolean;
}) {
  const { pagesSeeThrough, setPagesSeeThrough } = useTheme();
  const [fineTune, setFineTune] = useState(look.glass === 'custom');
  const seeThrough = hasSeeThroughBackground(raw);
  // The layout actually painted: Framed has an opaque pane, so nothing shows through.
  const framed = (active.layout?.['chrome-style'] ?? 'default') === 'default';
  const bakedTerminal = raw.background?.type === 'image' && !!raw.background?.['terminal-value'];
  const tabs = [
    { id: THEME, label: AUTO },
    { id: 'clear', label: 'Clear' },
    { id: 'frosted', label: 'Frosted' },
    { id: 'solid', label: 'Solid' },
    // Custom appears only once the user has fine-tuned.
    ...(look.glass === 'custom' ? [{ id: 'custom', label: 'Custom' }] : []),
  ];

  const pick = (id: string) => {
    const next = { ...look };
    if (id === THEME) delete next.glass;
    else next.glass = id as GlassPreset;
    set(next);
  };

  // Seed Custom from what is painted, so the other knobs do not jump.
  const setField = (field: GlassField, v: number) => {
    const painted: GlassValues = {};
    for (const s of GLASS_SLIDERS) painted[s.field] = active.background?.[s.field] ?? GLASS_DEFAULTS[s.field];
    const base = look.glass === 'custom' ? { ...painted, ...look.glassCustom } : painted;
    set({ ...look, glass: 'custom', glassCustom: { ...base, [field]: v } });
  };

  const hint = !seeThrough ? 'No effect on this theme — it has no wallpaper'
    : reducedEffects ? 'Blur is off while Reduce visual effects is on' : undefined;

  return (
    <div className="space-y-2">
      <StackedRow title="Glass" hint={hint}>
        <SegmentedTabs tabs={tabs} value={look.glass ?? THEME} onChange={pick} variant="contained" aria-label="Glass" />
      </StackedRow>
      {/* One global switch for pages and Office showing the wallpaper. Greyed with a reason where it
          cannot apply. */}
      <SettingRow
        variant="item"
        title="Show theme background behind pages"
        description={!seeThrough ? 'This theme has no wallpaper'
          : framed ? 'Works with the Floating bars or Minimalist layout'
          : 'Pages and Office frost over your wallpaper'}
        // Only the switch is disabled (a disabled row dims the reason too). It shows off while it
        // cannot apply; the saved choice is untouched.
        control={<Toggle checked={pagesSeeThrough && seeThrough && !framed} onChange={setPagesSeeThrough} disabled={!seeThrough || framed} aria-label="Show theme background behind pages" />}
      />
      <FoldRow
        title="Fine-tune glass"
        description={look.glass === 'custom' ? 'Your own values' : 'Set each blur and see-through level'}
        open={fineTune}
        onToggle={setFineTune}
      >
        <div className="space-y-3 py-1">
          {GLASS_SLIDERS.map(s => {
            const value = (look.glass === 'custom' ? look.glassCustom?.[s.field] : undefined)
              ?? active.background?.[s.field]
              ?? (look.glass && look.glass !== 'custom' ? GLASS_PRESETS[look.glass][s.field] : undefined)
              ?? GLASS_DEFAULTS[s.field];
            return (
              <LookSlider
                key={s.field}
                label={s.label}
                min={s.min} max={s.max} step={s.step}
                value={s.field === 'terminal-opacity' ? Math.max(TERMINAL_WALLPAPER_OPACITY_FLOOR, value) : value}
                disabled={(s.blur && reducedEffects) || (s.filter && bakedTerminal)}
                onChange={v => setField(s.field, v)}
                format={s.format}
              />
            );
          })}
          {bakedTerminal && (
            <p className="text-3xs text-fg-muted leading-relaxed">
              This theme ships a pre-blurred terminal wallpaper, so terminal blur and brightness are fixed here.
            </p>
          )}
        </div>
      </FoldRow>
    </div>
  );
}

// Three steps of the same 0..1 scale, so a tile stores a plain roundness value.
type RoundPreset = 'square' | 'soft' | 'round';
const ROUND_PRESETS: Record<RoundPreset, number> = { square: 0, soft: 0.5, round: 1 };
const ROUND_LABEL: Record<RoundPreset, string> = { square: 'Square', soft: 'Soft', round: 'Round' };
const nearestRound = (r: number): RoundPreset => (r < 0.25 ? 'square' : r < 0.75 ? 'soft' : 'round');

/** Separate so Layout can head the whole panel. */
export function LayoutSettings() {
  const { activeTheme, allThemes, theme: activeSlug, lookOverrides: look, setLookOverrides: set } = useTheme();
  const raw = allThemes.find(t => t.slug === activeSlug) ?? activeTheme;
  const themeStyle: ChromeStyle = raw.layout?.['chrome-style'] ?? 'default';
  return (
    <TilePicker<ChromeStyle>
      label="Layout"
      choices={['default', 'floating', 'float']}
      value={look.chromeStyle}
      onChange={v => {
        if (v) { set({ ...look, chromeStyle: v }); return; }
        const next = { ...look }; delete next.chromeStyle; set(next);
      }}
      picture={(id) => <MiniLayout style={id === THEME ? themeStyle : id as ChromeStyle} />}
      name={(id) => CHROME_LABEL[id]}
      autoIs={CHROME_LABEL[themeStyle]}
    />
  );
}

/** Words, not pictures: particles do not read in a still. */
function ParticleSettings() {
  const { allThemes, activeTheme, theme: activeSlug, lookOverrides: look, setLookOverrides: set, reducedEffects } = useTheme();
  const raw = allThemes.find(t => t.slug === activeSlug) ?? activeTheme;
  const own = raw.effects?.particles ?? 'none';
  const tabs = [{ id: THEME, label: AUTO }, ...LOOK_PARTICLES.map(p => ({ id: p, label: PARTICLE_LABEL[p] }))];
  const pick = (id: string) => {
    const next = { ...look };
    if (id === THEME) delete next.particles;
    else next.particles = id as LookParticles;
    set(next);
  };
  // Particles are drawn BEHIND the app, so on a flat theme a pick would do nothing: say so.
  const hint = !hasSeeThroughBackground(raw) ? 'No effect on this theme — it has no wallpaper'
    : reducedEffects ? 'Off while Reduce visual effects is on'
      : `${AUTO} keeps its own: ${PARTICLE_LABEL[own as LookParticles] ?? 'its own picture'}`;
  return (
    <StackedRow title="Particles" hint={hint}>
      <SegmentedTabs tabs={tabs} value={look.particles ?? THEME} onChange={pick} variant="contained" aria-label="Particles" />
    </StackedRow>
  );
}

const PARTICLE_LABEL: Record<LookParticles, string> = { none: 'None', rain: 'Rain', dust: 'Dust', ember: 'Ember', snow: 'Snow' };

function BubbleSettings() {
  const { activeTheme, allThemes, theme: activeSlug, lookOverrides: look, setLookOverrides: set } = useTheme();
  const raw = allThemes.find(t => t.slug === activeSlug) ?? activeTheme;
  const themeBubble: BubbleStyle = raw.layout?.['bubble-style'] ?? 'default';
  const without = () => { const next = { ...look }; delete next.bubbleStyle; return next; };
  return (
    <StackedRow title="Message bubbles">
      <TilePicker<BubbleStyle>
        label="Message bubbles"
        choices={BUBBLE_CHOICES}
        value={look.bubbleStyle}
        onChange={v => set(v ? { ...look, bubbleStyle: v } : without())}
        picture={id => <MiniBubbles style={id === THEME ? themeBubble : id as BubbleStyle} />}
        name={id => BUBBLE_LABEL[id]}
        autoIs={BUBBLE_LABEL[themeBubble]}
      />
    </StackedRow>
  );
}

function RoundnessSettings() {
  const { activeTheme, allThemes, theme: activeSlug, lookOverrides: look, setLookOverrides: set } = useTheme();
  const raw = allThemes.find(t => t.slug === activeSlug) ?? activeTheme;
  const themeRound = themeRoundness(raw);
  const roundPick = look.roundness === undefined ? undefined
    : (Object.keys(ROUND_PRESETS) as RoundPreset[]).find(k => ROUND_PRESETS[k] === look.roundness) ?? null;
  const without = () => { const next = { ...look }; delete next.roundness; return next; };
  return (
    <StackedRow title="Roundness">
      <TilePicker<RoundPreset>
        label="Roundness"
        choices={['square', 'soft', 'round']}
        value={roundPick}
        onChange={v => set(v ? { ...look, roundness: ROUND_PRESETS[v] } : without())}
        picture={id => <MiniCorners r={id === THEME ? themeRound : ROUND_PRESETS[id as RoundPreset]} />}
        name={id => ROUND_LABEL[id]}
        autoIs={ROUND_LABEL[nearestRound(themeRound)]}
      />
    </StackedRow>
  );
}

function GlassLook() {
  const { activeTheme, allThemes, theme: activeSlug, lookOverrides: look, setLookOverrides: set, reducedEffects } = useTheme();
  const raw = allThemes.find(t => t.slug === activeSlug) ?? activeTheme;
  return <GlassSettings active={activeTheme} raw={raw} look={look} set={set} reducedEffects={reducedEffects} />;
}

function ResetLook() {
  const { lookOverrides: look, setLookOverrides: set } = useTheme();
  if (!hasAnyOverride(look)) return null;
  return (
    <Button variant="secondary" size="sm" onClick={() => set({})} className="w-full">
      Reset all to {AUTO}
    </Button>
  );
}

const LOOK_KEYS: (keyof LookOverrides)[] = ['glass', 'bubbleStyle', 'roundness', 'particles'];

/** The most-used settings stay up front; these open in place inside the row's box. */
export function LookSettings() {
  const { lookOverrides: look } = useTheme();
  const changed = LOOK_KEYS.filter(k => look[k] !== undefined).length;
  const [open, setOpen] = useState(false);
  return (
    <FoldRow
      title="Additional customizations"
      description={changed === 0 ? 'Message bubbles, corners, glass, particles' : `${changed} changed from the theme`}
      open={open}
      onToggle={setOpen}
    >
      <div className="space-y-4 pt-1 pb-1">
        <BubbleSettings />
        <RoundnessSettings />
        <GlassLook />
        <ParticleSettings />
        <ResetLook />
      </div>
    </FoldRow>
  );
}
