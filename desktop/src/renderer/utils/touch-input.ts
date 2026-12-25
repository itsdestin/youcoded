// "Is this person using a finger?": the PRIMARY pointer (a touchscreen laptop says no). The platform check covers WebViews
// that do not report `pointer: coarse`.
import { getPlatform } from '../platform';

export function prefersTouchInput(): boolean {
  try {
    if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
      if (window.matchMedia('(pointer: coarse)').matches || window.matchMedia('(hover: none)').matches) return true;
    }
  } catch { /* odd embeds: fall through */ }
  return getPlatform() === 'android';
}
