import { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { announceFailed } from '../utils/announce';
import { useTheme } from '../state/theme-context';
import { useMarketplace } from '../state/marketplace-context';
import SettingsExplainer, { type ExplainerSection } from './SettingsExplainer';
import type { LoadedTheme } from '../themes/theme-types';
import { ThemeCard } from './appearance/ThemeCard';
import { LayoutSettings, LookSettings } from './appearance/LookSettings';
import { ReduceEffectsRow } from './appearance/ReduceEffectsRow';
import { TextSizeRow } from './appearance/TextSizeRow';
import { ThemeSyncRow } from './appearance/ThemeSyncRow';
import { useScrollFade } from '../hooks/useScrollFade';
import { useEscClose } from '../hooks/use-esc-close';
import { Button, ErrorState, SectionLabel, Toggle, SettingRow } from './ui';

// Explainer behind the popup header's (i).
const APPEARANCE_EXPLAINER: { intro: string; sections: ExplainerSection[] } = {
  intro:
    "Appearance lets you customize how YouCoded looks — colors, fonts, animations, and visual effects. You can use a built-in theme, download one from the marketplace, or build your own just by describing it to your assistant.",
  sections: [
    {
      heading: "What's a theme?",
      paragraphs: [
        "A theme is a set of colors and styles that change the whole look of the app. It includes the background, text colors, accent color (used for buttons and highlights), how round the corners are, and decorative effects like falling particles or blurred glass panels.",
      ],
    },
    {
      heading: 'What the settings do',
      bullets: [
        { term: 'Your themes', text: 'Your starred themes, plus the one in use. Tap one to use it right away; the rest are in Your library.' },
        { term: 'Text size', text: 'On a computer: makes everything in the app bigger or smaller. Ctrl (⌘ on a Mac) with plus, minus or 0 does the same.' },
        { term: 'Layout and additional customizations', text: "Your own layout (which brings its matching message box), message bubbles, roundness, glass and particles, applied to every theme. Each one starts on \"Theme\", which keeps the theme exactly as its author made it. Change one and it applies to every theme until you set it back to \"Theme\"." },
        { term: 'Glass', text: 'How see-through the panels and bubbles are over a wallpaper. Clear, Frosted and Solid are one-tap choices; Fine-tune sets each blur and see-through level yourself. Themes without a wallpaper are not affected.' },
        { term: 'The share icon', text: 'Appears on themes you built yourself. It publishes that theme to the marketplace so others can install it.' },
        { term: 'Particles', text: 'Falling rain, dust, embers or snow over the app. Theme keeps whatever it comes with.' },
        { term: 'Theme cycle', text: 'Configured from the status bar widget editor (tap the gear in the status bar, then open "Theme cycle" under the Theme row). Themes in the cycle rotate when you tap the theme pill at the bottom.' },
        { term: 'Reduce visual effects', text: 'Turns off particles, glass blur, and animations. Use this if the app feels slow or if movement bothers you. Glass blur sliders are automatically disabled while this is on.' },
        { term: 'Message timestamps', text: 'Shows the time each chat message was sent inside the bubble.' },
        { term: 'Browse marketplace', text: 'Open the gallery of themes other people have made and shared. Free to install.' },
        { term: 'Build new theme', text: "Asks your assistant to create a brand-new theme just by describing what you want in plain English (e.g. 'a soft sage green theme with rounded corners')." },
      ],
    },
    {
      heading: 'Common issues',
      bullets: [
        { term: 'Theme looks broken or colors are missing', text: "The theme file may be corrupted. Switch back to a built-in theme (Light/Dark/Midnight/Crème) first, then try the broken one again." },
        { term: 'App feels slow or laggy', text: 'Turn on "Reduce visual effects". Particles and glass blur use the most power — disabling them usually fixes it instantly.' },
        { term: 'Changing a theme itself', text: "The settings here apply to every theme. To change a theme's own colours or picture, tap 'Build new theme' and describe what you want, or ask your assistant to edit one you built." },
        { term: "Theme cycle isn't switching", text: 'Open the status bar widget editor, then "Theme cycle" under the Theme row, and pick at least 2 themes.' },
        { term: 'Custom font not showing', text: "YouCoded reads fonts installed on your device. If the font you want isn't installed system-wide, it can't be selected here. Install it through your operating system first." },
        { term: 'Published theme not appearing in marketplace', text: 'Theme submissions are reviewed before they go live. Yours should appear within a day or two if it passes the safety checks.' },
      ],
    },
  ],
};

interface Props {
  onClose: () => void;
  onSendInput?: (text: string) => void;
  /** Runs through the slash dispatcher: native sessions have no PTY, so onSendInput does nothing there. */
  onRunCommand?: (command: string) => void;
  onOpenMarketplace?: () => void;
  onPublishTheme?: (slug: string) => void;
  /** `showInfo` is lifted: the Dialog owner sets the header title and back arrow from it. */
  showInfo: boolean;
}

// Only the user's own themes can be published.
function canPublish(theme: LoadedTheme): boolean {
  return theme.source === 'user';
}

export default function ThemeScreen({ onClose, onSendInput, onRunCommand, onOpenMarketplace, onPublishTheme, showInfo }: Props) {
  useEscClose(true, onClose);
  const { allThemes, theme: activeSlug, setTheme, reducedEffects, setReducedEffects, showTimestamps, setShowTimestamps,
    unreadableThemes, reloadUserThemes } = useTheme();
  const mp = useMarketplace();
  const themeFavSet = useMemo(() => new Set(mp.themeFavorites), [mp.themeFavorites]);
  // Library preview URLs, for themes with no local preview.png.
  const libraryPreviews = useMemo(
    () => new Map(mp.themeEntries.filter(e => e.preview).map(e => [e.slug, e.preview as string])),
    [mp.themeEntries],
  );

  // Favorites only, plus the active theme so there is always one card.
  const gridThemes = useMemo(() => {
    const favs = allThemes.filter(t => themeFavSet.has(t.slug));
    if (favs.some(t => t.slug === activeSlug)) return favs;
    const active = allThemes.find(t => t.slug === activeSlug);
    return active ? [...favs, active] : favs;
  }, [allThemes, themeFavSet, activeSlug]);

  // The active theme may be appended below the box's edge: scroll it into view. Re-run on list change (favorites
  // arrive late); stop once the user touches the box.
  const favBoxRef = useRef<HTMLDivElement>(null);
  useScrollFade(favBoxRef);
  const userScrolledFavs = useRef(false);

  // The button strip is measured: on a phone the labels wrap and the buttons grow, so the fade and padding grow too.
  const ONE_LINE_STRIP = 50;
  const buttonRowRef = useRef<HTMLDivElement>(null);
  const [buttonZone, setButtonZone] = useState(ONE_LINE_STRIP);
  const grow = Math.max(0, buttonZone - ONE_LINE_STRIP);
  useLayoutEffect(() => {
    const row = buttonRowRef.current;
    if (!row) return;
    // Only a real, changed size is taken (tests read 0).
    const update = () => { const h = row.offsetHeight; if (h > 0) setButtonZone((prev) => (prev === h ? prev : h)); };
    update();
    if (typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(update);
    ro.observe(row);
    return () => ro.disconnect();
    // The info page replaces the tree, so re-attach to the new button row.
  }, [showInfo]);

  useLayoutEffect(() => {
    const box = favBoxRef.current;
    const card = box?.querySelector<HTMLElement>('[data-active-theme]');
    if (!box || !card || userScrolledFavs.current) return;
    const top = card.offsetTop; // the box is `relative`
    // 48 + grow is the button zone: a card under it is not in view.
    if (top + card.offsetHeight > box.scrollTop + box.clientHeight - (48 + grow)) box.scrollTop = top - 8;
  }, [gridThemes, grow]);
  const markFavsTouched = () => { userScrolledFavs.current = true; };

  if (showInfo) {
    return <SettingsExplainer intro={APPEARANCE_EXPLAINER.intro} sections={APPEARANCE_EXPLAINER.sections} />;
  }

  return (
    <div className="space-y-4">
      <section className="space-y-2">
        <SectionLabel>Themes</SectionLabel>
        {unreadableThemes.length > 0 && (
          <ErrorState
            variant="inline"
            message={`${unreadableThemes.map(t => `'${t.name}'`).join(', ')} couldn't be read`}
            details={unreadableThemes.map(t => `${t.slug}: ${t.reason}`).join('\n')}
            onRetry={() => { void reloadUserThemes(); }}
          />
        )}
        {/* The themes box shows about 1.5 cards with Browse / Build inside, cards fading under them. data-guide-anchor is
            for the first-run tour. */}
        <div className="relative rounded-xl border border-edge bg-inset/50 overflow-hidden">
          <div
            ref={favBoxRef}
            onWheel={markFavsTouched} onPointerDown={markFavsTouched} onTouchStart={markFavsTouched}
            className="scroll-mask overflow-y-auto scrollbar-none max-h-64 p-2"
            // 40 = the buttons' top edge; 48 leaves the last card 8px above them.
            style={{ ['--scroll-mask-under' as string]: `${40 + grow}px`, paddingBottom: 48 + grow }}
            aria-label="Favorited themes"
          >
          <div className="grid grid-cols-2 gap-2" data-guide-anchor="theme-grid">
            {gridThemes.map(t => (
              <ThemeCard
                key={t.slug}
                theme={t}
                active={t.slug === activeSlug}
                favorite={themeFavSet.has(t.slug)}
                onSelect={() => setTheme(t.slug)}
                onToggleFavorite={() => { mp.favoriteTheme(t.slug, !themeFavSet.has(t.slug)).catch((e) => { announceFailed('change your favorites', e); }); }}
                onShare={canPublish(t) && onPublishTheme ? () => onPublishTheme(t.slug) : undefined}
                fallbackPreview={libraryPreviews.get(t.slug)}
                previewPending={!mp.themesListed}
              />
            ))}
          </div>
        </div>

          <div ref={buttonRowRef} className="absolute inset-x-0 bottom-0 grid grid-cols-2 gap-2 p-2">
        {onOpenMarketplace && (
          <Button
            variant="secondary"
            onClick={() => {
              onOpenMarketplace();
              onClose();
            }}
            className="w-full py-2"
          >
            Browse marketplace
          </Button>
        )}

        <Button
          onClick={() => {
            // Runs in the CURRENT session. onSendInput (raw PTY) is only a fallback.
            if (onRunCommand) onRunCommand('/theme-builder');
            else onSendInput?.('/theme-builder ');
            onClose();
          }}
          className="w-full py-2"
        >
          ✦ Build new theme
        </Button>
          </div>
        </div>
      </section>

      <ThemeSyncRow />

      <section>
        <SectionLabel>Layout</SectionLabel>
        <LayoutSettings />
        <div className="mt-2">
          <LookSettings />
        </div>
      </section>

      <section className="space-y-1.5">
        {/* Outside the fold: these are looked for in a hurry. */}
        <SectionLabel>Effects &amp; chat</SectionLabel>
        <TextSizeRow />
        <ReduceEffectsRow checked={reducedEffects} onChange={setReducedEffects} />
        <SettingRow
          variant="item"
          title="Message timestamps"
          description="Show time sent in each chat bubble"
          control={
            <Toggle
              checked={showTimestamps}
              onChange={(next) => setShowTimestamps(next)}
              aria-label="Message timestamps"
            />
          }
        />
      </section>
    </div>
  );
}
