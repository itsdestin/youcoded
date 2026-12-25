// The phone layout: the Android app at ANY size (an unfolded phone is wider than 640px), or any screen under 640px. Same rule
// as onePaneLayout().
import { useNarrowViewport } from './use-narrow-viewport';
import { onePaneLayout } from '../device';

export function usePhoneLayout(): boolean {
  return onePaneLayout(useNarrowViewport());
}
