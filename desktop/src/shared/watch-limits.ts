// watch-limits.ts — what a chat can do on this device while the chat runs on ANOTHER device (design 2.1 "limits", 5.5 requirement 3). Pure data and one function, shared by
// the mesh (main) and the renderer; nothing here draws anything. The ONE list and the ONE function: a screen that needs "can I paste an image into this chat?" asks
// `capabilitiesForChat` later, and nothing else in the app has to learn about watching (the ~45 existing capability call sites are NOT rewired by this).
import type { Capabilities } from './capabilities';

/** THE list (design 2.1). Each key is a feature a chat's capabilities switch off while this device only watches. `label` fills the one sentence. */
export const WATCHER_LIMITS = [
  { key: 'assistantBrowser', label: 'The assistant browser' },
  { key: 'office', label: 'Office documents' },
  { key: 'imagePaste', label: 'Pasting images' },
  { key: 'fileDrop', label: 'Dragging files in' },
] as const;
export type LimitKey = (typeof WATCHER_LIMITS)[number]['key'];

/** The sentence the owner decided (2.1): "X is not currently supported from a remote client." */
export const limitSentence = (key: LimitKey): string => `${WATCHER_LIMITS.find((l) => l.key === key)?.label ?? key} is not currently supported from a remote client.`;

/** Per-chat capabilities: the window's own set, minus the limits when the chat is hosted elsewhere. `typeHere` is false only when the host is not
 *  live (offline, not hosted, gone) or this app is too old for the host's live protocol. There is no host switch for typing (owner decision, design 2.1). */
export type ChatCapabilities = Capabilities & { office: boolean; imagePaste: boolean; fileDrop: boolean; typeHere: boolean };
export function capabilitiesForChat(windowCaps: Capabilities, own: { office: boolean; imagePaste: boolean; fileDrop: boolean }, state: { hostedHere: boolean; typeHere?: boolean }): ChatCapabilities {
  if (state.hostedHere) return { ...windowCaps, ...own, typeHere: true };
  return { ...windowCaps, assistantBrowser: false, office: false, imagePaste: false, fileDrop: false, typeHere: state.typeHere ?? true };
}

