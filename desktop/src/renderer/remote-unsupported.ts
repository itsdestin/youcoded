// "Not bridged to remote access yet" vocabulary. NO imports: pulling it from remote-shim.ts
// would drag the shim into the desktop bundle.

export const REMOTE_UNSUPPORTED_EVENT = 'youcoded:remote-unsupported';

export interface RemoteUnsupportedDetail {
  channel: string;
  feature: string;
  message: string;
}

// Channel prefix → what the user calls it; longest first ('theme-marketplace:' before 'theme:').
const FEATURE_NAMES: Array<[string, string]> = [
  ['theme-marketplace:', 'Theme browsing'],
  ['marketplace:', 'The skill marketplace'],
  ['social:', 'Friends and challenges'],
  ['integrations:', 'Integrations'],
  ['artifacts:', 'Project files'],
  ['project:', 'Project details'],
  ['dialog:', 'File pickers'],
  ['mesh:', 'Your devices'],
  ['prompt:', 'Answering prompts'],
  ['mode:', 'Permission modes'],
  ['theme:', 'Theme editing'],
  ['skills:', 'Skills'],
  ['dev:', 'Developer tools'],
  // Named so the notice never shows a raw channel id. Nouns: "isn't available…" follows.
  ['models:', 'The local model manager'],
  ['engine:', 'The local engine'],
  ['provider:', 'The model providers list'],
  ['native:', 'The built-in assistant'],
  ['syncspaces:', 'Syncing across your devices'],
  ['transcript:', 'Older messages'],
  ['office:', 'Office'],
  ['account:', 'Changing your account'],
  // Only part of each of these is refused, so the name says which part.
  ['specialists:', 'Changing specialists'],
  ['assistants:', 'Changing your assistants'],
  ['linked-agents:', 'Other agents'],
  ['antigravity:', 'Setting up Antigravity'],
  ['mcp:', 'Signing in to a connection'],
  ['fs:', 'Finding files on the computer'],
  ['media:', 'Opening or saving pictures, videos and sounds'],
  ['recording:', 'Saving recordings'],
  ['tts:', 'Downloading read-aloud voices'],
  ['alerts:', 'Notification settings'],
  ['chat-import:', 'Importing chats'],
  ['usage:', 'Usage history'],
];

// Plural names take "work" instead of "works".
const PLURAL_NAMES = new Set([
  'Friends and challenges', 'Integrations', 'Project files', 'Project details', 'File pickers', 'Skills', 'Developer tools', 'Older messages',
  'Other agents', 'Notification settings',
]);
/** "work" rather than "works". */
export function remoteFeatureIsPlural(name: string): boolean { return PLURAL_NAMES.has(name); }

// Features whose own screen already says the refusal: no toast.
// skills:updates is a background count: an older computer simply shows none.
const SAID_IN_PLACE = ['office:', 'skills:updates', 'skills:get-lists', 'chatsearch:search'];

export function saidInPlace(channel: string): boolean {
  return SAID_IN_PLACE.some((prefix) => channel.startsWith(prefix));
}

/** Which host refused; "via remote access" must not be said to a phone using none. */
export type UnsupportedHost = 'remote' | 'phone';

/** Plain name for a channel's feature, else the raw channel. */
export function remoteFeatureName(channel: string): string {
  for (const [prefix, label] of FEATURE_NAMES) {
    if (channel.startsWith(prefix)) return label;
  }
  return channel;
}

export function remoteUnsupportedMessage(channel: string, host: UnsupportedHost = 'remote'): string {
  const where = host === 'phone' ? 'on the phone' : 'via remote access';
  const name = remoteFeatureName(channel);
  return `${name} ${remoteFeatureIsPlural(name) ? "aren't" : "isn't"} available ${where} yet.`;
}

/** False when the raw id would be shown. */
export function hasFeatureName(channel: string): boolean {
  return FEATURE_NAMES.some(([prefix]) => channel.startsWith(prefix));
}
