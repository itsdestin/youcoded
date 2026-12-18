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
  /**
   * Can a live session of this provider be started TODAY? WHY: the Antigravity host is built
   * in slice 2; until then every launch path must refuse it loudly instead of falling through
   * to the Claude PTY arm.
   */
  launchable: boolean;
  /**
   * Is the conversation copied through the synced Personal folder, so another computer can open it? WHY false for Antigravity: its chats
   * are left out of that in the first version, and so is everything about them (record with folder, tags and note; name; hand-off receipt;
   * sync-spaces/guards.ts PERSONAL_KEPT_HERE), which stays in the Personal folder for this computer only and out of the daily cloud backup.
   */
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

/**
 * The caps for a provider string off the wire or out of a store. Throws on an unknown value.
 * WHY: the old code defaulted any unknown string to Claude (and launched `claude`); an
 * unknown provider must stop where it is read, never take another provider's path.
 */
export function capsOf(provider: unknown): ProviderCaps {
  if (!isSessionProvider(provider)) throw new Error(`Unknown session provider: ${String(provider)}`);
  return PROVIDER_CAPS[provider];
}

/**
 * A provider field that is legitimately ABSENT on older wire payloads and older stored
 * records means Claude Code (the only provider that existed then). This is the ONE named
 * place that default lives; a present-but-unknown value throws.
 */
export function providerOrLegacyClaude(provider: unknown): SessionProvider {
  if (provider === undefined || provider === null || provider === '') return 'claude';
  if (!isSessionProvider(provider)) throw new Error(`Unknown session provider: ${String(provider)}`);
  return provider;
}

/**
 * Claude Code, or a legacy record/payload that names no provider at all (which meant Claude Code).
 * WHY a named predicate: UI/IPC sites used `!== 'native'` as "is Claude", which silently made every
 * new provider Claude. An unknown or new provider answers false here — the safe direction.
 */
export function isClaudeCode(provider: string | undefined | null): boolean {
  return provider === undefined || provider === null || provider === 'claude';
}

/**
 * Providers whose chat sends go out through `native:send` (no PTY): native and Antigravity. WHY from the caps table, not a `=== 'native'` list: a provider
 * added later must say in PROVIDER_CAPS whether it owns a PTY, and this answers from that.
 */
export function sendsThroughNativeChannel(provider: string | undefined | null): provider is 'native' | 'antigravity' {
  return isSessionProvider(provider) && provider !== 'shell' && !PROVIDER_CAPS[provider].usesPty;
}

/**
 * A KNOWN provider that owns no PTY (native, Antigravity): nothing to show in a terminal pane, no bytes to write.
 * WHY false for absent/unknown: an absent provider is a legacy Claude record (it has a PTY); the renderer's PTY-touching
 * paths used to name `shell` or `native` one at a time, which let each new provider fall into the PTY arm.
 */
export function hasNoPty(provider: string | undefined | null): boolean {
  return isSessionProvider(provider) && !PROVIDER_CAPS[provider].usesPty;
}

/**
 * Does the in-chat model popup (ModelPickerPopup) apply to this provider's chat? Claude Code (aliases, Effort, Fast) and native (its
 * own bindings) do; a shell has no model; Antigravity gets the popup too but shows ONLY its own model list (no Effort, no Fast, no
 * Claude aliases: ModelPickerPopup branches on the provider).
 * WHY an exhaustive switch: a provider added later must say here, at compile time, whether the popup is meant for it.
 */
export function hasModelPickerPopup(provider: string | undefined | null): boolean {
  if (provider === undefined || provider === null) return true; // legacy record = Claude Code
  if (!isSessionProvider(provider)) return false;
  switch (provider) {
    case 'claude': case 'native': case 'antigravity': return true;
    case 'shell': return false;
  }
}
