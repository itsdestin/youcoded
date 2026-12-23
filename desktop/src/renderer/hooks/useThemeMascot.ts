import { useTheme } from '../state/theme-context';
import type { MascotVariant } from '../themes/theme-types';

/** The theme's asset for a mascot variant, or null. */
export function useThemeMascot(variant: MascotVariant): string | null {
  const { activeTheme } = useTheme();
  return activeTheme?.mascot?.[variant] ?? null;
}
