import { useTheme } from '../state/theme-context';

// Wallpaper backdrop for full-screen surfaces, treated like TerminalView's: the theme's
// `terminal-value` asset, else the wallpaper with a CSS filter (skipped under reduced effects).
// Renders nothing without an image wallpaper.
export default function WallpaperBackdrop() {
  const { activeTheme, reducedEffects } = useTheme();
  const bg = activeTheme?.background;
  const hasWallpaper = bg?.type === 'image' && !!bg.value;
  if (!hasWallpaper) return null;

  const terminalBgAsset = bg?.['terminal-value'];
  const terminalBgFallback = !terminalBgAsset && !reducedEffects ? bg?.value : undefined;
  const terminalBg = terminalBgAsset ?? terminalBgFallback;
  if (!terminalBg) return null;

  const needsRuntimeBlur = !!terminalBgFallback;

  return (
    <>
    <div
      aria-hidden
      style={{
        position: 'absolute',
        inset: 0,
        backgroundImage: `url("${terminalBg}")`,
        backgroundSize: 'cover',
        backgroundPosition: 'center',
        // A static-image filter paints once.
        filter: needsRuntimeBlur
          ? 'blur(var(--terminal-bg-blur)) brightness(var(--terminal-bg-brightness))'
          : undefined,
        // Scale up so blur edges don't show.
        transform: needsRuntimeBlur ? 'scale(1.06)' : undefined,
        // -1, not 0: a positioned z-index 0 box paints over later non-positioned content. The
        // page is a stacking context, so -1 still sits above its own fill.
        zIndex: -1,
        pointerEvents: 'none',
      }}
    />
    {/* Phone pages only (.phone-page-veil): keeps text readable on a bright wallpaper. */}
    <div aria-hidden className="phone-page-veil" />
    </>
  );
}
