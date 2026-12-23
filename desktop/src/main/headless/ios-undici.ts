// ios-undici.ts — what `import … from 'undici'` resolves to inside the iPhone bundle.
//
// undici needs WebAssembly, so the iPhone build aliases it here (ios/runtime/build-backend.mjs).
// Only what harness/tools/net-guard.ts uses: `Agent` with a connect-time `lookup`, which
// ios-fetch.ts applies to every connection, redirects included.
import { iosFetch, type ConnectLookup } from './ios-fetch';

interface AgentOptions { connect?: { lookup?: ConnectLookup } }

/** Only holds options; Node's http agent already keeps connections alive. */
export class Agent {
  constructor(public readonly options: AgentOptions = {}) {}
  close(): Promise<void> { return Promise.resolve(); }
  destroy(): Promise<void> { return Promise.resolve(); }
}

export function fetch(input: string | URL | Request, init: (RequestInit & { dispatcher?: unknown }) = {}): Promise<Response> {
  const { dispatcher, ...rest } = init;
  const lookup = dispatcher instanceof Agent ? dispatcher.options.connect?.lookup : undefined;
  return iosFetch(input, rest, { lookup });
}
