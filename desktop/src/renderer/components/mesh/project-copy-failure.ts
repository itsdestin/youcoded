// project-copy-failure.ts — a failed or refused copy as words (docs/error-message-standards.md): a specific sentence ONLY for a reason the engine truly names, anything else the general error.
import type { MeshFetchFailure } from '../../../shared/mesh-devices-types';
import { copyWords as C, watchWords } from './mesh-words';
import { reachNow } from './reach';

export type CopyFailureWords = { message: string; title?: undefined; explainer?: undefined } | { message?: undefined; title: string; explainer: string };

export function copyFailure(f: MeshFetchFailure | undefined, holderName?: string | null): CopyFailureWords {
  switch (f?.reason) {
    case 'not-enough-space': return { message: C.noSpace(f.freeBytes) };
    // WHY its own sentence (owner: "must fail loudly and truthfully, not generically"): the engine names exactly this refusal, and nothing was copied
    case 'held-files': return { message: C.heldFiles };
    case 'holder-offline':
      if (reachNow() === 'offline') return { message: watchWords.offlineHere };
      if (reachNow() === 'known') return { message: C.holderOff(holderName ?? 'The other device') };
      return { title: 'Something went wrong', explainer: 'This step did not finish and no reason came back.' };
    // DRAFT sentences for the two reasons the engine added (U8); each is true of exactly that reason
    // the engine's closed `why` is logged for whoever investigates; one sentence covers every kind until the owner words each (D6)
    case 'holder-cannot-share': console.warn('[project-copy] the other device would not share the location:', f.why ?? 'no reason given'); return { message: C.cannotShare };
    case 'chat-not-found': return { message: C.chatGone };
    case 'destination-exists': return { message: C.alreadyThere };
    default:
      // WHY general: the engine reported no cause the app can name, so none is claimed. (the same words every Mesh failure uses: DevicesViews FailureNotice)
      return { title: 'Something went wrong', explainer: "This step did not finish and no reason came back. Reporting it sends the app's logs along." };
  }
}
