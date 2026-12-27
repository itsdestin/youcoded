// The three kinds of chat that travel between a person's devices. A chat's id across devices is "<kind>:<conversation id>".
// The app's `provider` says 'claude' where a chat kind says 'claude-code'; this is the one place that translates.
// WHY every choice goes through `byKind` (and never "native, else Claude Code"): it names all the kinds, so a new one does not
// compile until someone has decided what it does, instead of quietly acting as Claude Code.
import type { SessionProvider } from './types';

export type MeshChatKind = 'claude-code' | 'native' | 'antigravity';

export const byKind = <T>(kind: MeshChatKind, of: Record<MeshChatKind, T>): T => of[kind];

const ALL: Record<MeshChatKind, true> = { 'claude-code': true, native: true, antigravity: true };
export const MESH_CHAT_KINDS = Object.keys(ALL) as MeshChatKind[];
export const isMeshChatKind = (value: unknown): value is MeshChatKind => MESH_CHAT_KINDS.includes(value as MeshChatKind);

const KIND_OF: Record<SessionProvider, MeshChatKind | null> = { claude: 'claude-code', native: 'native', antigravity: 'antigravity', shell: null };
/** The kind of chat `provider` runs, or null for one that never travels (a shell, or a provider this build does not know). No provider = a legacy Claude Code record. */
export const travellingKind = (provider: string | null | undefined): MeshChatKind | null =>
  (provider === undefined || provider === null ? 'claude-code' : KIND_OF[provider as SessionProvider] ?? null);
/** As `travellingKind`, for a caller that already knows the chat travels. */
export const meshKindOf = (provider: string | undefined): MeshChatKind => travellingKind(provider) ?? 'claude-code';
export const providerOfKind = (kind: MeshChatKind): 'claude' | 'native' | 'antigravity' => byKind(kind, { 'claude-code': 'claude', native: 'native', antigravity: 'antigravity' } as const);
/** The kind a chat id names. */
export const kindOfChatId = (chat: string): MeshChatKind => {
  const kind = chat.slice(0, chat.indexOf(':'));
  return isMeshChatKind(kind) ? kind : 'claude-code';
};

/** Its file is written by YouCoded (one TranscriptEvent a line), not by Claude Code: the line rules differ. */
export const writtenByYouCoded = (kind: MeshChatKind): boolean => byKind(kind, { 'claude-code': false, native: true, antigravity: true });
/** YouCoded's own engine saves each helper's file among the chats, so those are told apart from chats. The others keep theirs elsewhere. */
export const helpersSitAmongChats = (kind: MeshChatKind): boolean => byKind(kind, { 'claude-code': false, native: true, antigravity: false });
/** YouCoded's chats run on a model set up on each device, so a device can lack it. The others sign in to their own program. */
export const needsModelSetUpHere = (kind: MeshChatKind): boolean => byKind(kind, { 'claude-code': false, native: true, antigravity: false });
/** A phone cannot run Antigravity (Google's program is not in the app), so it is never offered one of its chats: it reads and watches them. */
export const phoneCannotRun = (platform: string, kind: MeshChatKind): boolean => byKind(kind, { 'claude-code': false, native: false, antigravity: true }) && /android|ios|phone|ipad/i.test(platform);

/** The permission modes a new or moved chat of each kind may be started in. */
export const NEW_CHAT_MODES: Record<MeshChatKind, readonly string[]> = {
  'claude-code': ['normal', 'auto-accept', 'plan', 'auto', 'bypass'], native: ['ask', 'auto-edit', 'full-auto'], antigravity: [],
};
