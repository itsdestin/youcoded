// Plain words for YouCoded's own tools (document comments, Pages) on tool cards, in any chat type: CC and Antigravity
// name them `mcp__youcoded-…__Tool`, native bare. One table for the single card and the group headline.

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
  // Served beside the page tools; the person reads this card in the chat where they asked for the automation.
  ProposeAutomation: { done: 'Drafted an automation', active: 'Drafting an automation', notDone: "Didn't draft an automation" },
};

/** Strict (eight hex) on purpose, not `bareDocCommentsToolName`: another program's server named like ours must keep its own name. */
const COMMENTS_TOOL = /^mcp__youcoded-doc-comments-[0-9a-f]{8}__(\w+)$/;

/** main/claude-code-pages-mcp.ts, possibly suffixed. */
const PAGES_TOOL = /^mcp__youcoded-pages(?:-[0-9a-f]+)?__(\w+)$/;

/** Which of our tools this is in any spelling, or null. */
export function appToolOf(toolName: string): { kind: AppToolKind; bare: string } | null {
  const comment = COMMENTS_TOOL.exec(toolName)?.[1] ?? toolName;
  if (Object.hasOwn(COMMENT_WORDS, comment)) return { kind: 'comments', bare: comment };
  // A native chat calls the drafting tool by its bare name (it is a built-in there, not a server's).
  const page = toolName === 'ProposeAutomation' ? toolName : PAGES_TOOL.exec(toolName)?.[1];
  if (page && Object.hasOwn(PAGE_WORDS, page)) return { kind: 'pages', bare: page };
  return null;
}

function basename(filepath: string): string {
  const parts = filepath.replace(/\\/g, '/').split('/');
  return parts[parts.length - 1] || parts[parts.length - 2] || filepath;
}

/** From a page id (main/pages/pages-store.ts) or exact name. */
function pageName(page: unknown): string {
  if (typeof page !== 'string' || !page) return '';
  return (page.split(':').pop() ?? page).replace(/-/g, ' ');
}

/** `state` 'failed' must never read as done. Detail is the file or page, never a comment id. */
export function appToolDisplay(toolName: string, input: Record<string, unknown>, state: 'active' | 'done' | 'failed'): { label: string; detail: string } | null {
  const tool = appToolOf(toolName);
  if (!tool) return null;
  const words = (tool.kind === 'comments' ? COMMENT_WORDS : PAGE_WORDS)[tool.bare];
  const label = state === 'active' ? words.active : state === 'failed' ? words.notDone : words.done;
  const target = tool.kind === 'comments'
    ? (typeof input.path === 'string' && input.path ? basename(input.path) : '')
    : tool.bare === 'ProposeAutomation' ? (typeof input.name === 'string' ? input.name : '')
    : pageName(input.page);
  return { label, detail: target ? `· ${target}` : '' };
}
