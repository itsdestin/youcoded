// Lets create-runtime, ipc-handlers (which builds the runner) and ipc/media.ts share one runner without importing each other.
// Until installed, a media call answers "not ready".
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

/** None on iOS: capabilities.ts says making is not offered there. */
export function mediaServiceFor(os: 'android' | 'ios' | null): Pick<ToolServices, 'media'> { return os === 'ios' ? {} : { media: mediaToolService() }; }
