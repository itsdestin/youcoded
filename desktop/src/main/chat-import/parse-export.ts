// One entry of a ChatGPT or Claude conversations file, turned into plain messages. Both formats are undocumented and
// change, so every field is treated as possibly missing or the wrong type, and all of it as text, never as anything to act on.
import { createHash } from 'crypto';
import type { ChatImportSource } from '../../shared/chat-import-types';

export interface Chat {
  source: ChatImportSource;
  id: string;
  title: string;
  /** Milliseconds, or null when the export gives no usable date. */
  created: number | null;
  messages: { fromYou: boolean; text: string }[];
  /** ChatGPT only: earlier versions of edited messages were left out. */
  branched: boolean;
}

const MAX_ATTACHMENT_CHARS = 200_000;

const record = (v: unknown): Record<string, any> | null => (v && typeof v === 'object' && !Array.isArray(v) ? v as Record<string, any> : null);
const str = (v: unknown): string => (typeof v === 'string' ? v : '');

/** ChatGPT writes seconds, Claude ISO strings. */
function when(v: unknown): number | null {
  const ms = typeof v === 'number' ? v * 1000 : typeof v === 'string' ? Date.parse(v) : NaN;
  return Number.isFinite(ms) && ms > 0 && ms < 4e12 ? ms : null;
}

const fallbackId = (...parts: unknown[]) => createHash('sha1').update(JSON.stringify(parts)).digest('hex').slice(0, 24);

export function sourceOf(item: unknown): ChatImportSource | null {
  const o = record(item);
  if (!o) return null;
  if (record(o.mapping)) return 'chatgpt';
  if (Array.isArray(o.chat_messages)) return 'claude';
  return null;
}

/** A fence longer than any run of backticks inside, so pasted text cannot end it early. */
function fenced(text: string): string {
  const longest = Math.max(2, ...(text.match(/`+/g) ?? []).map((r) => r.length));
  const fence = '`'.repeat(longest + 1);
  return `${fence}\n${text}\n${fence}`;
}

function chatgptText(message: Record<string, any>): string {
  const content = record(message.content);
  if (!content) return '';
  const type = str(content.content_type);
  if (type === 'text' || type === 'multimodal_text' || type === '') {
    const parts = Array.isArray(content.parts) ? content.parts : [content.text];
    return parts.map((p: unknown) => {
      if (typeof p === 'string') return p;
      const part = record(p);
      if (!part) return '';
      if (str(part.text)) return str(part.text);
      const kind = str(part.content_type);
      return kind.includes('image') ? '[picture]' : kind.includes('audio') ? '[audio]' : '';
    }).filter((p: string) => p.trim()).join('\n\n');
  }
  // Code and tool output are the assistant's workings, not what was said.
  return '';
}

function fromChatgpt(o: Record<string, any>): Chat {
  const mapping = record(o.mapping) ?? {};
  const node = (id: unknown) => (typeof id === 'string' ? record(mapping[id]) : null);
  // The version on screen is the path from current_node back to the root.
  let leaf = str(o.current_node);
  if (!node(leaf)) {
    let best = -1;
    for (const [id, n] of Object.entries(mapping)) {
      const entry = record(n);
      if (!entry || (Array.isArray(entry.children) && entry.children.length)) continue;
      const at = when(record(entry.message)?.create_time) ?? 0;
      if (at > best) { best = at; leaf = id; }
    }
  }
  const path: Record<string, any>[] = [];
  const seen = new Set<string>();
  for (let id = leaf; node(id) && !seen.has(id); id = str(node(id)!.parent)) {
    seen.add(id);
    path.push(node(id)!);
  }
  path.reverse();
  const messages: Chat['messages'] = [];
  for (const n of path) {
    const m = record(n.message);
    if (!m) continue;
    const role = str(record(m.author)?.role);
    if (role !== 'user' && role !== 'assistant') continue;
    if (record(m.metadata)?.is_visually_hidden_from_conversation) continue;
    if (role === 'assistant' && str(m.recipient) && m.recipient !== 'all') continue; // a tool call
    const text = chatgptText(m).trim();
    if (text) messages.push({ fromYou: role === 'user', text });
  }
  const branched = path.some((n) => Array.isArray(n.children) && n.children.length > 1);
  const title = str(o.title);
  const created = when(o.create_time) ?? when(o.update_time);
  const id = str(o.conversation_id) || str(o.id) || fallbackId(title, created, messages[0]?.text);
  return { source: 'chatgpt', id, title, created, messages, branched };
}

function claudeText(m: Record<string, any>): string {
  const blocks = Array.isArray(m.content) ? m.content : [];
  const fromBlocks = blocks
    .map((b: unknown) => (str(record(b)?.type) === 'text' ? str(record(b)?.text) : ''))
    .filter((t: string) => t.trim()).join('\n\n');
  const parts = [fromBlocks || str(m.text)];
  // A long paste arrives as an attachment with its text; an uploaded file as a name only.
  for (const list of [m.attachments, m.files]) {
    for (const entry of Array.isArray(list) ? list : []) {
      const a = record(entry);
      if (!a) continue;
      const name = str(a.file_name).replace(/[\r\n]+/g, ' ').trim();
      const inside = str(a.extracted_content).trim();
      if (!name && !inside) continue;
      const label = `Attached: ${name || 'pasted text'}`;
      const note = inside.length > MAX_ATTACHMENT_CHARS ? '\n\n(cut off here)' : '';
      const line = inside ? `${label}\n\n${fenced(inside.slice(0, MAX_ATTACHMENT_CHARS))}${note}` : label;
      if (!parts.includes(line) && !(!inside && parts.some((p) => p.startsWith(label)))) parts.push(line);
    }
  }
  return parts.filter((p) => p.trim()).join('\n\n');
}

function fromClaude(o: Record<string, any>): Chat {
  const messages: Chat['messages'] = [];
  for (const entry of o.chat_messages as unknown[]) {
    const m = record(entry);
    if (!m) continue;
    const sender = str(m.sender);
    if (sender !== 'human' && sender !== 'assistant') continue;
    const text = claudeText(m).trim();
    if (text) messages.push({ fromYou: sender === 'human', text });
  }
  const title = str(o.name);
  const created = when(o.created_at) ?? when(o.updated_at);
  const id = str(o.uuid) || str(o.id) || fallbackId(title, created, messages[0]?.text);
  return { source: 'claude', id, title, created, messages, branched: false };
}

/** null = not a chat we can read. */
export function parseChat(item: unknown): Chat | null {
  const source = sourceOf(item);
  if (!source) return null;
  return source === 'chatgpt' ? fromChatgpt(item as Record<string, any>) : fromClaude(item as Record<string, any>);
}
