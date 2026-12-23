// "Session references": the two channels that turn a chatsearch tool call into Preview / Resume cards, the feature's
// copy, and the PURE parser deciding whether a Bash call is a chatsearch call. In shared/ so ToolCard and ToolBody
// cannot disagree and tests run it without React.
import type { ToolCallState, TranscriptPageResult } from './types';
import { isSessionProvider, PROVIDER_CAPS } from './session-capabilities';

export type ChatsearchProvider = 'claude' | 'native' | 'antigravity';

/**
 * The preview lane for a past-conversation row's provider. A provider this build does not know gets no preview rather than
 * another provider's transcript. An absent provider is a legacy Claude Code row.
 */
export function previewLaneFor(provider: string | undefined | null): ChatsearchProvider | null {
  // Lanes that own their store read their own lane.
  if (isSessionProvider(provider) && provider !== 'shell' && PROVIDER_CAPS[provider].ownsStore) return provider as ChatsearchProvider;
  return provider === undefined || provider === null || provider === 'claude' ? 'claude' : null;
}

/** Lane names are developer jargon; users see these. */
export function providerLabel(p: string): string {
  // An Antigravity chat must never be labelled Claude Code.
  if (p === 'native') return 'YouCoded assistant';
  return p === 'antigravity' ? 'Antigravity' : 'Claude Code';
}

/** Every sentence this feature shows. Rendered in the workbench at the gate. */
export const COPY = {
  preview: 'Preview',
  resume: 'Resume',
  resumeNative: 'Resume…',
  previewHint: 'Read this conversation in the side pane',
  resumeHint: 'Continue this conversation in a new tab',
  resumeNativeHint: 'Pick a model, then continue this conversation in a new tab',
  // The same sentences the Resume Browser uses.
  resumeMissingProject: 'Project folder not on this device',
  resumeNotSynced: 'Not synced to this device yet',
  previewTombstone: 'Transcript is no longer on this device',
  unknownId: 'Not in the index on this device',
  ambiguousId: (n: number) => `Matches ${n} conversations`,
  lookingUp: (n: number) => `Looking up ${n} conversation${n === 1 ? '' : 's'}…`,
  headerFind: (n: number) => `Found ${n} past conversation${n === 1 ? '' : 's'}`,
  headerShow: 'Past conversation',
  paneSubtitle: (p: string) => `${providerLabel(p)} · read-only`,
  untitled: 'Untitled conversation',
  noProject: '(no project)',
  loading: 'Loading…',
  // Shown only when the query parses out of the command; unreadable words print nothing rather than a guess.
  searchedFor: (q: string) => `Searched for “${q}”`,
  readConversation: 'Claude read this conversation',
  // The header counts what the search returned, so hidden rows must be accounted for.
  hiddenNotHere: (n: number) => `${n} more not on this device`,
  // No heading in the reference block: the sentence above it introduces it.
  refBlockEmpty: 'No conversations named here',
  referencedHeading: 'Referenced conversations',
  // Overflow chip for hidden tags, e.g. "+2".
  presentTagsMore: (n: number) => `+${n}`,
  // The collapsed row shows only a title; these say what clicking does.
  presentShowDetails: 'Show details',
  presentHideDetails: 'Hide details',
  // Accessible names for the one-at-a-time pager: the only way a screen reader learns there are others.
  presentPagerPrev: 'Previous conversation',
  presentPagerNext: 'Next conversation',
  presentPagerLabel: 'Conversations',
  presentPagerGoTo: (n: number, total: number) => `Go to conversation ${n} of ${total}`,
  presentPagerPosition: (n: number, total: number) => `${n} / ${total}`,
  // Main-process errors.
  errNotAnId: 'Not a conversation id',
  errNotIndexed: 'This conversation is not in the index on this device',
  errNotAConversation: 'This file is a helper transcript, not a conversation',
  errOutsideRoots: 'Transcript is stored outside the folders YouCoded may read',
  // A chat the Mesh does not hold all of yet (the Resume preview's own two sentences).
  meshArriving: 'You can read this chat once it arrives.',
  meshAway: "This chat isn't on this device yet.",
  errReadPrefix: "Couldn't read this transcript: ",
  // The general error when chatsearch:read fails without a reason; never guess one. Used by first load and "Load older".
  errReadUnknownTitle: 'Unable to read this transcript.',
  errReadUnknownExplainer: "The read didn't report a reason. Diagnosing will collect the app's logs so the assistant can look at what happened.",
  tagsAndNoteLabel: 'Tags and note',
  // Right-click "Ask about this" in a previewed conversation prefixes this, so the assistant knows which conversation to
  // read. Parenthetical so a message with nothing else typed reads as unfinished, not as a stray token.
  // Wording is NOT signed off: flag any change.
  askPreviewContext: (title: string, id: string) =>
    `(from the past conversation "${title || COPY.untitled}", id ${id})`,
} as const;

/**
 * How the assistant names past conversations in its own message, one short id per line:
 *
 *     ```conversations
 *     a3f2
 *     9c14
 *     ```
 *
 * A fence because the block sits between paragraphs, and where this parser does not run it degrades to a plain code block.
 */
export const CONVERSATIONS_FENCE = 'conversations';

/**
 * Short ids from a reference block's body. A model writes it, so bare ids, bullets and comma or space lists are tolerated
 * and anything not id-shaped is dropped.
 */
export function parseConversationRefs(body: string): string[] {
  const out: string[] = [];
  for (const raw of body.split('\n')) {
    for (const tok of raw.replace(/^[\s>*-]+/, '').split(/[\s,]+/)) {
      const t = tok.trim().toLowerCase();
      if (/^[0-9a-f-]{4,36}$/.test(t) && !out.includes(t)) out.push(t);
    }
  }
  return out;
}

/** What `chatsearch:resolve` returns per requested id. */
export type ResolvedConversation =
  | {
      status: 'ok';
      id: string;
      provider: ChatsearchProvider;
      /** '' when untitled. */
      title: string;
      projectName: string;
      originalPath: string;
      lastActive: string;
      createdAt: string;
      tags: string[];
      complete: boolean;
      tombstone: boolean;
      /** Computed as the Resume Browser does. */
      projectSlug: string;
      projectPath: string;
      missingProject: boolean;
      notSyncedYet: boolean;
    }
  | { status: 'unknown'; query: string }
  | { status: 'ambiguous'; query: string; candidates: string[] };

export interface ChatsearchReadRequest {
  provider: ChatsearchProvider;
  id: string;
  /** Return the page that ends before this byte — the `offset` of the cursor
   *  the previous page returned. Omit for the newest page. */
  before?: number;
  /** The project slug when the caller knows it, to skip the index lookup; a wrong hint only falls back to that lookup. */
  projectSlug?: string;
  /** The Mesh only: read this stored copy of the chat (version id, hex) instead of the one the app would pick. A page says which copy it read (its cursor), and the older pages ask for the same. */
  copy?: string;
}

/** A cursor into the Mesh's stored copy of a chat carries this and the copy's id as its path. */
export const MESH_CURSOR = 'mesh:';
export const copyOfCursor = (cursor: { path: string } | null | undefined): { copy?: string } =>
  (cursor?.path.startsWith(MESH_CURSOR) ? { copy: cursor.path.slice(MESH_CURSOR.length) } : {});

/** One page of a past conversation as real transcript events, replayed through the chat reducer, so a preview looks as the
 *  conversation will after resume. */
export type ChatsearchReadResponse =
  | ({ ok: true } & TranscriptPageResult)
  | { ok: false; error: string };

/** Reducer key for a previewed conversation, prefixed so it never collides with a live session id. */
export function previewSessionKey(id: string): string {
  return `preview:${id}`;
}

/** Markers of truncated output: harness/tools/truncate.ts (by chars and lines) and Claude Code's own. */
export const TRUNCATION_MARKERS = ['[...]', '[... ', 'characters truncated]'] as const;

export type ChatsearchCall =
  | { cmd: 'find'; shortIds: string[]; query: string }
  | { cmd: 'show'; id: string; provider: string };

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
// A find row: <short id>  <yyyy-mm-dd | ----------> … (id = uuid prefix, ≥4 chars). chatsearch.js joins padded columns with
// TWO spaces, so keep \s{2,}: \s+ would match prose.
const FIND_ROW_RE = /^([0-9a-f-]{4,36})\s{2,}(?:\d{4}-\d{2}-\d{2}|-{10})\s{2,}/;

export function parseFindShortIds(output: string): string[] {
  const ids: string[] = [];
  for (const line of output.split('\n')) {
    const m = FIND_ROW_RE.exec(line);
    if (m) ids.push(m[1]);
  }
  return ids;
}

export function parseShowId(output: string): { id: string; provider: string } | null {
  const lines = output.split('\n');
  // Scan: chatsearch.js can print a staleness banner and index problems before the metadata block.
  const idLineIdx = lines.findIndex((l) => UUID_RE.test(l.trim().split(/\s+/)[0] ?? ''));
  if (idLineIdx < 0) return null;
  const id = lines[idLineIdx].trim().split(/\s+/)[0];
  const provLine = lines.slice(idLineIdx + 1).find((l) => l.startsWith('provider:'));
  return { id, provider: provLine ? provLine.slice('provider:'.length).trim() : '' };
}

/** The words searched for, read from the JSON request (command line or heredoc). '' when unreadable: never invent one. */
export function parseFindQuery(command: string): string {
  const m = /"query"\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(command);
  if (!m) return '';
  try {
    return JSON.parse(`"${m[1]}"`);
  } catch {
    return m[1];
  }
}

/** Decidable from the command alone, so ToolCard can expand the card before output exists. */
export function isChatsearchCommand(command: string): boolean {
  const idx = command.indexOf('chatsearch.js');
  if (idx < 0) return false;
  // A pipe or redirect after the script means the output may be partial (`2>&1` loses nothing). Only text AFTER the script
  // is checked, because `cat <<'JSON' | node …chatsearch.js` pipes INTO it.
  const after = command.slice(idx + 'chatsearch.js'.length).replace(/2>&1/g, '');
  return !/[|>]/.test(after);
}

/**
 * Is this tool call a finished chatsearch invocation whose output can be
 * turned into a card? Returns null for "render it as plain Bash".
 */
export function describeChatsearchCall(tool: ToolCallState): ChatsearchCall | null {
  if (tool.toolName !== 'Bash') return null;
  const command = typeof tool.input?.command === 'string' ? tool.input.command : '';
  if (!isChatsearchCommand(command)) return null;
  if (tool.status !== 'complete') return null;
  const output = tool.response ?? '';
  if (!output.trim()) return null;
  if (TRUNCATION_MARKERS.some((m) => output.includes(m))) return null;
  // Read from OUTPUT, not the command: `cmd` defaults to find and may arrive on stdin.
  const show = parseShowId(output);
  if (show) return { cmd: 'show', ...show };
  const shortIds = parseFindShortIds(output);
  return shortIds.length ? { cmd: 'find', shortIds, query: parseFindQuery(command) } : null;
}
