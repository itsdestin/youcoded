// Plain words for YouCoded's own tools (document comments, Pages) on tool cards, in every chat type.
//
// WHY (Destin, after-walkthrough 2026-12-18, Q-shared-words = "all"): a card read "Youcoded Doc Comments 4cd5f4f7: MoveComment ·
// c-db23937b-…", a server's random id, a raw tool name and a comment's id. Claude Code and Antigravity chats name these tools
// `mcp__youcoded-doc-comments-<id>__MoveComment` (Antigravity's random server name is shown as the plain one, main/agy/mcp-calls.ts);
// a native chat names them bare (`MoveComment`). One table here, read by the single card (ToolCard friendlyToolDisplay) and the group
// headline (tool-group-summary.ts), so the two cannot word the same step differently. The Browser has its own (browser-tool-display.ts).

export type AppToolKind = 'comments' | 'pages';

interface Words { done: string; active: string; notDone: string }

const COMMENT_WORDS: Record<string, Words> = {
  ReadFileComments: { done: 'Read comments', active: 'Reading comments', notDone: "Didn't read comments" },
  AddComment: { done: 'Added a comment', active: 'Adding a comment', notDone: "Didn't add a comment" },
  ReplyToComment: { done: 'Replied to a comment', active: 'Replying to a comment', notDone: "Didn't reply to a comment" },
  ResolveComment: { done: 'Resolved a comment', active: 'Resolving a comment', notDone: "Didn't resolve a comment" },
  ReopenComment: { done: 'Reopened a comment', active: 'Reopening a comment', notDone: "Didn't reopen a comment" },
  MoveComment: { done: 'Moved a comment', active: 'Moving a comment', notDone: "Didn't move a comment" },
};

const PAGE_WORDS: Record<string, Words> = {
  ListPages: { done: 'Looked at your pages', active: 'Looking at your pages', notDone: "Didn't look at your pages" },
  ReadPageData: { done: 'Read a page', active: 'Reading a page', notDone: "Didn't read a page" },
  UpdatePageData: { done: 'Updated a page', active: 'Updating a page', notDone: "Didn't update a page" },
};

/** Our comment server, as Claude Code names it and as Antigravity chats show it: always eight hex characters after the prefix
 *  (shared/doc-comments-mcp.ts). WHY strict, not the shared `bareDocCommentsToolName` (which takes any ending): another program's
 *  server named like ours ("youcoded-doc-comments-evil", or the "… (not YouCoded)" mark main/agy/mcp-calls.ts gives it) must keep its
 *  own name, not be drawn as one of our tools (review of task 24, Important 2). */
const COMMENTS_TOOL = /^mcp__youcoded-doc-comments-[0-9a-f]{8}__(\w+)$/;

/** Claude Code's fixed Pages server (main/claude-code-pages-mcp.ts), and the same with an ending, as another chat type may name it. */
const PAGES_TOOL = /^mcp__youcoded-pages(?:-[0-9a-f]+)?__(\w+)$/;

/** Which of YouCoded's own tools this is, in any chat type's spelling, or null. An unknown tool keeps the card's fallback. */
export function appToolOf(toolName: string): { kind: AppToolKind; bare: string } | null {
  // A native chat names them bare (`MoveComment`); the others `mcp__<our server>__MoveComment`.
  const comment = COMMENTS_TOOL.exec(toolName)?.[1] ?? toolName;
  if (Object.hasOwn(COMMENT_WORDS, comment)) return { kind: 'comments', bare: comment };
  const page = PAGES_TOOL.exec(toolName)?.[1];
  if (page && Object.hasOwn(PAGE_WORDS, page)) return { kind: 'pages', bare: page };
  return null;
}

function basename(filepath: string): string {
  const parts = filepath.replace(/\\/g, '/').split('/');
  return parts[parts.length - 1] || parts[parts.length - 2] || filepath;
}

/** A page's name from its id (`personal:<slug>` / `project:<name>:<slug>`, main/pages/pages-store.ts) or its exact name. */
function pageName(page: unknown): string {
  if (typeof page !== 'string' || !page) return '';
  return (page.split(':').pop() ?? page).replace(/-/g, ' ');
}

/**
 * The card's label and detail. `state` 'failed' says it did not happen: a refused or failed step never reads as done. The detail is the
 * file or page, never a comment's id (the card's first input value used to be one).
 */
export function appToolDisplay(toolName: string, input: Record<string, unknown>, state: 'active' | 'done' | 'failed'): { label: string; detail: string } | null {
  const tool = appToolOf(toolName);
  if (!tool) return null;
  const words = (tool.kind === 'comments' ? COMMENT_WORDS : PAGE_WORDS)[tool.bare];
  const label = state === 'active' ? words.active : state === 'failed' ? words.notDone : words.done;
  const target = tool.kind === 'comments'
    ? (typeof input.path === 'string' && input.path ? basename(input.path) : '')
    : pageName(input.page);
  return { label, detail: target ? `· ${target}` : '' };
}
