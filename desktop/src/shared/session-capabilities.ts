import type { SessionProvider } from './types';

/** The mechanisms each session provider actually owns; consumers must not infer behavior from an `else`. */
export interface ProviderCaps {
  /** A PTY child process backs the session: terminal tab, PTY writes, screen reading. */
  usesPty: boolean;
  hasTranscriptFile: boolean;
  supportsPermissionCards: boolean;
  supportsQueue: boolean;
  supportsResume: boolean;
  /** Our event store IS the transcript (native, antigravity) rather than the CLI's own file. */
  ownsStore: boolean;
  /** How Stop reaches the running turn. 'none' = there is no assistant to stop. */
  stopVia: 'escape-byte' | 'native-interrupt' | 'acp-cancel' | 'none';
  /** Which reader/format the session's transcript file uses; null = no transcript. */
  transcriptFormat: 'claude' | 'native' | null;
  /** Can a live session be started today? When false every launch path must refuse, not fall through to the Claude PTY arm. */
  launchable: boolean;
  /** Copied through the synced Personal folder so another computer can open it? False for Antigravity: its chats and their
   *  records stay on this computer and out of the cloud backup (sync-spaces/guards.ts PERSONAL_KEPT_HERE). */
  syncsTranscript: boolean;
}

// WHY: provider behavior is orthogonal (a future agent may own its loop without a PTY);
// a complete Record makes adding a provider a compile-time obligation.
export const PROVIDER_CAPS = {
  claude: { usesPty: true, hasTranscriptFile: true, supportsPermissionCards: true, supportsQueue: true, supportsResume: true, ownsStore: false, stopVia: 'escape-byte', transcriptFormat: 'claude', launchable: true, syncsTranscript: true },
  native: { usesPty: false, hasTranscriptFile: true, supportsPermissionCards: true, supportsQueue: true, supportsResume: true, ownsStore: true, stopVia: 'native-interrupt', transcriptFormat: 'native', launchable: true, syncsTranscript: true },
  shell: { usesPty: true, hasTranscriptFile: false, supportsPermissionCards: false, supportsQueue: false, supportsResume: false, ownsStore: false, stopVia: 'none', transcriptFormat: null, launchable: true, syncsTranscript: false },
  antigravity: { usesPty: false, hasTranscriptFile: true, supportsPermissionCards: true, supportsQueue: false, supportsResume: true, ownsStore: true, stopVia: 'acp-cancel', transcriptFormat: 'native', launchable: true, syncsTranscript: false },
} satisfies Record<SessionProvider, ProviderCaps>;

export function isSessionProvider(value: unknown): value is SessionProvider {
  return typeof value === 'string' && Object.prototype.hasOwnProperty.call(PROVIDER_CAPS, value);
}

/** Caps for a provider string off the wire or a store. Throws on an unknown value: it must never take another's path. */
export function capsOf(provider: unknown): ProviderCaps {
  if (!isSessionProvider(provider)) throw new Error(`Unknown session provider: ${String(provider)}`);
  return PROVIDER_CAPS[provider];
}

/** An ABSENT provider on older payloads and records means Claude Code. The ONE place that default lives; an unknown value throws. */
export function providerOrLegacyClaude(provider: unknown): SessionProvider {
  if (provider === undefined || provider === null || provider === '') return 'claude';
  if (!isSessionProvider(provider)) throw new Error(`Unknown session provider: ${String(provider)}`);
  return provider;
}

/** Claude Code, or a legacy record naming no provider. Never test `!== 'native'`: that makes every new provider Claude. */
export function isClaudeCode(provider: string | undefined | null): boolean {
  return provider === undefined || provider === null || provider === 'claude';
}

/** Providers whose sends go through `native:send` (no PTY), answered from the caps table. */
export function sendsThroughNativeChannel(provider: string | undefined | null): provider is 'native' | 'antigravity' {
  return isSessionProvider(provider) && provider !== 'shell' && !PROVIDER_CAPS[provider].usesPty;
}

/** A KNOWN provider with no PTY. False for absent (a legacy Claude record, which has one). */
export function hasNoPty(provider: string | undefined | null): boolean {
  return isSessionProvider(provider) && !PROVIDER_CAPS[provider].usesPty;
}

/**
 * Does the in-chat model popup apply? Claude Code and native do; a shell does not; Antigravity shows only its own list.
 * An exhaustive switch, so a new provider must answer at compile time.
 */
export function hasModelPickerPopup(provider: string | undefined | null): boolean {
  if (provider === undefined || provider === null) return true; // legacy record = Claude Code
  if (!isSessionProvider(provider)) return false;
  switch (provider) {
    case 'claude': case 'native': case 'antigravity': return true;
    case 'shell': return false;
  }
}
