// The phone layout (youcoded-dev docs/archive/design/2026-11-04-narrow-screens/, built 2026-12-06):
// ☰ and the chat's name are one button that opens the full-screen menu, Browser and Session files sit
// at top right, and the pills under the message box are one swipeable row.
//
// WHY width OR the phone app (Destin, before-build walkthrough 2026-12-06): "phone" is the Android app
// at any size — a folding phone opened up is wider than 640px and must keep the phone layout — and any
// screen under 640px, a narrow computer window included ("honestly maybe this should just use the
// phone/mobile design"). Same rule as onePaneLayout(), so Pages, Resume and the top bar agree.
import { useNarrowViewport } from './use-narrow-viewport';
import { onePaneLayout } from '../device';

export function usePhoneLayout(): boolean {
  return onePaneLayout(useNarrowViewport());
}
