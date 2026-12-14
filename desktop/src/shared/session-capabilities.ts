import type { SessionProvider } from './types';

/** The mechanisms each session provider actually owns; consumers must not infer behavior from an `else`. */
export interface ProviderCaps {
  usesPty: boolean;
  hasTranscriptFile: boolean;
  supportsPermissionCards: boolean;
  supportsQueue: boolean;
  supportsResume: boolean;
  ownsStore: boolean;
}

// WHY: provider behavior is orthogonal (a future agent may own its loop without a PTY);
// a complete Record makes adding a provider a compile-time obligation.
export const PROVIDER_CAPS = {
  claude: { usesPty: true, hasTranscriptFile: true, supportsPermissionCards: true, supportsQueue: true, supportsResume: true, ownsStore: false },
  native: { usesPty: false, hasTranscriptFile: true, supportsPermissionCards: true, supportsQueue: true, supportsResume: true, ownsStore: true },
  shell: { usesPty: true, hasTranscriptFile: false, supportsPermissionCards: false, supportsQueue: false, supportsResume: false, ownsStore: false },
  antigravity: { usesPty: false, hasTranscriptFile: true, supportsPermissionCards: true, supportsQueue: false, supportsResume: true, ownsStore: true },
} satisfies Record<SessionProvider, ProviderCaps>;
