// The seam between the three places that must share one media runner without importing each other (card 267):
//   create-runtime.ts   hands native sessions `services.media` BEFORE the session-live publisher exists,
//   ipc-handlers.ts     builds the real runner (it owns liveFacts) and installs it here,
//   ipc/media.ts        the media:* channels read the installed support.
// Until installed, a media call answers "not ready" instead of throwing (a session can start before registerIpcHandlers finishes).
import type { ToolServices } from '../harness/tools/types';
import type { MediaSupport } from './wiring';

let installed: MediaSupport | null = null;
export function installMediaSupport(s: MediaSupport | null): void { installed = s; }
export function getMediaSupport(): MediaSupport | null { return installed; }

function mediaToolService(): NonNullable<ToolServices['media']> {
  return {
    run: async (req) => installed
      ? installed.runner.run(req)
      : { text: 'Making pictures is not ready yet. Try again in a moment.', isError: true },
  };
}

/** What a chat's tools get, by host. WHY nothing on the iPhone: making is not offered there yet (capabilities.ts IOS_LOCAL_CAPABILITIES says
 *  so), but the assistant was still handed the tool, so it could offer a paid picture the app says it cannot make. */
export function mediaServiceFor(os: 'android' | 'ios' | null): Pick<ToolServices, 'media'> { return os === 'ios' ? {} : { media: mediaToolService() }; }
