// chat-export.ts — "Save as document": one chat as Markdown, holding your messages and the replies.
// Tool work, thinking, helpers' own transcripts and the app's notes to the model are left out; attached files are
// named, never copied in. No Electron here (the channel is ipc/chat-export.ts).
import type { PageCursor, TranscriptEvent, TranscriptPageRequest, TranscriptPageResult } from '../shared/types';
import { previewLaneFor, type ChatsearchProvider, type ChatsearchReadRequest, type ChatsearchReadResponse } from '../shared/chatsearch-refs';
import type { ChatExportRequest } from '../shared/session-channel-types';
import { assistantName } from '../renderer/utils/assistant-name';
import { splitComposeRefs } from '../renderer/components/context-menu/compose-ref';
import { splitRecordingRuns } from '../renderer/recording/copy';

export interface ChatExportSources {
  /** A running built-in-assistant chat, whole; null for any other. */
  nativeHistory(sessionId: string): Promise<TranscriptEvent[] | null>;
  /** The chat view's own pager (transcript-pager.ts): open chats of every engine. */
  page(request: TranscriptPageRequest): Promise<TranscriptPageResult>;
  /** The past-chat preview's reader (chatsearch-index/refs-service.ts): a chat that is not open. */
  past(request: ChatsearchReadRequest): Promise<ChatsearchReadResponse>;
}

type Page = { events: TranscriptEvent[]; cursor: PageCursor | null; hasMore: boolean };

/** Walk a paged history newest to oldest; returns it oldest first, or null when any page cannot be read. */
async function readAllPages(read: (cursor: PageCursor | null) => Promise<Page | null>): Promise<TranscriptEvent[] | null> {
  const pages: TranscriptEvent[][] = [];
  let cursor: PageCursor | null = null;
  for (;;) {
    const page: Page | null = await read(cursor);
    if (!page) return null;
    pages.push(page.events);
    if (!page.hasMore) break;
    // More to read but no way back to it: a cut-off history, not a whole one.
    if (!page.cursor || (cursor && page.cursor.offset >= cursor.offset)) return null;
    cursor = page.cursor;
    // One page parses at a time; let the app answer clicks and streams in between.
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  return pages.reverse().flat();
}

/** The whole chat, or null when it could not be read. A partial history is never returned as if it were whole. */
export async function readWholeChat(sources: ChatExportSources, req: ChatExportRequest): Promise<TranscriptEvent[] | null> {
  const { sessionId, projectSlug } = req;
  const live = await sources.nativeHistory(sessionId);
  if (live) return live;

  const open = await readAllPages(async (cursor) => {
    const page = await sources.page({ sessionId, beforeCursor: cursor, ...(cursor ? {} : { toEnd: true }), ...(projectSlug ? { projectSlug } : {}) });
    return page.unresolved ? null : page;
  });
  if (open?.length) return open;

  // Not an open chat: try the saved conversation, in the lane the screen named or each in turn.
  const named = req.provider === undefined ? null : previewLaneFor(req.provider);
  const lanes: ChatsearchProvider[] = named ? [named] : ['claude', 'native', 'antigravity'];
  for (const provider of lanes) {
    const found = await readAllPages(async (cursor) => {
      const page = await sources.past({ provider, id: sessionId, ...(cursor ? { before: cursor.offset } : {}), ...(projectSlug ? { projectSlug } : {}) });
      // `unresolved`: the file would not open just now, which this reader reports as an empty last page.
      return page.ok && !(page as { unresolved?: boolean }).unresolved ? page : null;
    });
    if (found) return found;
  }
  return open;
}

const baseName = (p: string): string => p.replace(/\\/g, '/').split('/').pop() || p;

// An absolute path ending in a file extension at the very start: how Claude Code's record carries an attachment.
const LEADING_PATH = /^((?:\/|[A-Za-z]:\\)[^\s/\\]+[/\\][^\s]*\.[A-Za-z0-9]{1,8})(?=\s|$)\s*/;

/** What the person typed, and the names of the files that went with it. */
function userMessage(data: { text?: string; attachments?: string[]; attachedFiles?: string[] }): { text: string; files: string[] } {
  const listed = data.attachedFiles ?? data.attachments;
  const files = [...(listed ?? [])];
  let text = data.text ?? '';
  // The sent words start with the attached paths; drop them here and name them below.
  for (const p of files) if (text.startsWith(p)) text = text.slice(p.length).replace(/^ /, '');
  // A recorder file's name holds spaces, so it is found by its exact shape, wherever it sits.
  text = splitRecordingRuns(text).map((run) => {
    if (run.type === 'text') return run.value;
    files.push(run.path);
    return '';
  }).join('').trim();
  if (!listed) {
    for (let m = LEADING_PATH.exec(text); m; m = LEADING_PATH.exec(text)) { files.push(m[1]); text = text.slice(m[0].length); }
  }
  text = text.replace(/\[Written copy of the attached recording: ([^\]]*)\]/g, 'Recording, in writing: “$1”');
  // "Ask about this" references travel as markers; write them as the quote they stand for.
  text = splitComposeRefs(text).map((seg) => {
    if (seg.type === 'text') return seg.value;
    const { quote, fileName, label } = seg.ref;
    return quote ? `“${quote}”${fileName ? ` (${fileName})` : ''}` : label;
  }).join('');
  return { text: text.trim(), files: [...new Set(files.map(baseName))] };
}

interface Block { partId?: string; text: string }
type Section = { who: 'user'; blocks: Block[] } | { who: 'reply'; blocks: Block[] };

/** The document, or null when the chat has no message or reply to save. */
export function chatMarkdown(events: TranscriptEvent[], title: string): string | null {
  const sections: Section[] = [];
  const reply = (block: Block) => {
    const last = sections.at(-1);
    if (last?.who !== 'reply') { sections.push({ who: 'reply', blocks: [block] }); return; }
    // Streamed deltas of one part are one paragraph.
    const open = last.blocks.at(-1);
    if (open && block.partId && open.partId === block.partId) open.text += block.text;
    else last.blocks.push(block);
  };
  let startedAt = 0;

  for (const event of events) {
    if ((event.data as { parentAgentToolUseId?: string } | undefined)?.parentAgentToolUseId) continue;
    switch (event.type) {
      case 'user-message': {
        // `injected`: a note the app wrote to the model, not something the person said.
        if (event.data.injected) break;
        const { text, files } = userMessage(event.data);
        const body = [text, files.length ? `Attached: ${files.join(', ')}` : ''].filter(Boolean).join('\n\n');
        if (body) { sections.push({ who: 'user', blocks: [{ text: body }] }); startedAt ||= event.timestamp; }
        break;
      }
      case 'skill-invoked': {
        const args = event.data.args?.trim();
        sections.push({ who: 'user', blocks: [{ text: `Used the skill “${event.data.displayName}”${args ? `: ${args}` : ''}` }] });
        startedAt ||= event.timestamp;
        break;
      }
      case 'assistant-text':
        // `apiError`: a notice Claude Code wrote itself (sign-in, connection), not a reply.
        if (event.data.apiError || !event.data.text) break;
        reply({ partId: event.data.partId, text: event.data.text });
        startedAt ||= event.timestamp;
        break;
      case 'assistant-thinking': {
        // A retry throws away the parts it re-writes.
        const dropped = event.data.dropPart?.partIds;
        if (!dropped) break;
        for (const s of sections) if (s.who === 'reply') s.blocks = s.blocks.filter((b) => !b.partId || !dropped.includes(b.partId));
        break;
      }
      case 'tool-use': {
        // A plan is shown in the chat as part of the reply.
        const plan = event.data.toolName === 'ExitPlanMode' ? event.data.toolInput?.plan : undefined;
        if (typeof plan === 'string' && plan.trim()) reply({ text: plan });
        break;
      }
      default:
        break;
    }
  }

  const written = sections
    .map((s) => ({ who: s.who, body: s.blocks.map((b) => b.text.trim()).filter(Boolean).join('\n\n') }))
    .filter((s) => s.body);
  if (!written.length) return null;

  const heading = title.replace(/\s+/g, ' ').trim() || 'Chat';
  const date = startedAt ? new Date(startedAt).toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' }) : '';
  const out = [`# ${heading}`, ...(date ? [date] : [])];
  for (const s of written) out.push(`## ${s.who === 'user' ? 'You' : assistantName(undefined, { capitalized: true })}`, s.body);
  return out.join('\n\n') + '\n';
}

/** A file name every system accepts. */
export function documentFileName(title: string): string {
  // eslint-disable-next-line no-control-regex -- control characters are exactly what is being removed
  const name = title.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().replace(/^\.+/, '');
  // A shortened chat title ends in "…".
  return `${Array.from(name).slice(0, 80).join('').replace(/[\s…]+$/, '').trim() || 'Chat'}.md`;
}
