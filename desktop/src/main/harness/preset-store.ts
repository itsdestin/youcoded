// A person's own assistants: one plain HarnessManifest file each under ~/.youcoded/assistants/.
// Every read treats the file as untrusted input: it may be hand-written or copied from someone else, so
// only known fields survive, and nothing in it can grant Full Auto or allow-rules.
import * as fs from 'fs';
import * as path from 'path';
import type { NativeHome } from '../native-home';
import { ASSISTANT_PRESET, CODER_PRESET, DEFAULT_MAX_OUTPUT_TOKENS, type HarnessManifest } from '../../shared/harness-manifest';
import {
  ALL_TOOL_GROUPS, ASSISTANT_LIMITS, RESERVED_ASSISTANT_IDS, TOOL_GROUPS,
  type AssistantDraft, type AssistantRemoveResult, type AssistantSaveResult, type AssistantView, type AssistantsList, type ToolGroupId,
} from '../../shared/assistant-types';
import { ASSISTANT_DEFAULT_BODY } from './prompts/assistant-default';
import { CODER_DEFAULT_BODY } from './prompts/coder-default';

const DIR = 'assistants';
const MAX_FILE_BYTES = 200_000;
const ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/;
/** Listed in every saved file and never switchable: they read nothing and change nothing on their own. */
const ALWAYS_ON = ['TodoWrite', 'AskUserQuestion', 'SendUserFile', 'SendUserLink', 'ProposeAutomation'];
/** File names Windows keeps for itself: writing `con.json` there fails. */
const WINDOWS_DEVICE = /^(con|prn|aux|nul|com\d|lpt\d)$/;

export function isCustomAssistantId(id: unknown): id is string {
  return typeof id === 'string' && ID_PATTERN.test(id) && !RESERVED_ASSISTANT_IDS.includes(id);
}

const oneLine = (v: unknown) => (typeof v === 'string' ? v.replace(/\s+/g, ' ').trim() : '');

function toolsForGroups(groups: readonly ToolGroupId[]): string[] {
  return [...TOOL_GROUPS.filter((g) => groups.includes(g.id)).flatMap((g) => g.tools), ...ALWAYS_ON];
}

/** A group is on when the manifest lists any of its tools; connected services only when it says so. */
export function groupsOfManifest(m: Pick<HarnessManifest, 'tools' | 'mcp'>): ToolGroupId[] {
  return TOOL_GROUPS
    .filter((g) => (g.id === 'connected' ? !!m.mcp?.includes('*') : g.tools.some((t) => m.tools.includes(t))))
    .map((g) => g.id);
}

function buildManifest(id: string, d: Omit<AssistantDraft, 'id'>): HarnessManifest {
  return {
    schema: 1,
    id,
    name: d.name,
    description: d.description,
    systemPrompt: d.instructions,
    tools: toolsForGroups(d.toolGroups),
    mcp: d.toolGroups.includes('connected') ? ['*'] : [],
    permissionPolicy: d.permissionMode,
    ...(d.defaultModel ? { defaultBinding: d.defaultModel } : {}),
    limits: { maxTokens: DEFAULT_MAX_OUTPUT_TOKENS },
  };
}

/** Rebuilds a manifest from whatever was on disk. Unknown fields are dropped and anything unclear fails closed. */
export function readAssistantManifest(id: string, raw: unknown): { manifest: HarnessManifest } | { error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'This file is not an assistant.' };
  const r = raw as Record<string, unknown>;
  const name = oneLine(r.name);
  if (!name) return { error: 'It has no name.' };
  if (name.length > ASSISTANT_LIMITS.name) return { error: `Its name is over ${ASSISTANT_LIMITS.name} characters.` };
  const instructions = typeof r.systemPrompt === 'string' ? r.systemPrompt.trim() : '';
  if (!instructions) return { error: 'It has no instructions.' };
  if (instructions.length > ASSISTANT_LIMITS.instructions) return { error: 'Its instructions are too long.' };
  const listed = Array.isArray(r.tools) ? r.tools.filter((t): t is string => typeof t === 'string') : [];
  const connected = Array.isArray(r.mcp) && r.mcp.includes('*');
  const b = r.defaultBinding as { providerId?: unknown; modelId?: unknown } | undefined;
  return {
    manifest: buildManifest(id, {
      name,
      description: oneLine(r.description).slice(0, ASSISTANT_LIMITS.description),
      instructions,
      toolGroups: groupsOfManifest({ tools: listed, mcp: connected ? ['*'] : [] }),
      // Only these two exist for a file; 'full-auto' and rule maps become Ask.
      permissionMode: r.permissionPolicy === 'auto-edit' ? 'auto-edit' : 'ask',
      ...(typeof b?.providerId === 'string' && b.providerId && typeof b.modelId === 'string' && b.modelId
        ? { defaultModel: { providerId: b.providerId, modelId: b.modelId } } : {}),
    }),
  };
}

function viewOf(m: HarnessManifest): AssistantView {
  return {
    id: m.id, builtin: false, name: m.name, description: m.description ?? '', instructions: m.systemPrompt,
    toolGroups: groupsOfManifest(m), permissionMode: m.permissionPolicy === 'auto-edit' ? 'auto-edit' : 'ask',
    ...(m.defaultBinding ? { defaultModel: m.defaultBinding } : {}),
  };
}

export function builtinAssistants(): AssistantView[] {
  return ([[ASSISTANT_PRESET, ASSISTANT_DEFAULT_BODY], [CODER_PRESET, CODER_DEFAULT_BODY]] as const).map(([m, body]) => ({
    id: m.id, builtin: true, name: m.name, description: m.description ?? '', instructions: body,
    toolGroups: [...ALL_TOOL_GROUPS], permissionMode: m.permissionPolicy === 'auto-edit' ? 'auto-edit' as const : 'ask' as const,
  }));
}

type Found = { status: 'ok'; manifest: HarnessManifest } | { status: 'missing' } | { status: 'unreadable'; error: string };

export class AssistantStore {
  constructor(private home: NativeHome) {}

  private get dir(): string { return path.join(this.home.root, DIR); }

  private fileOf(id: string): string { return path.join(this.dir, `${id}.json`); }

  async read(id: string): Promise<Found> {
    if (!isCustomAssistantId(id)) return { status: 'missing' };
    const file = this.fileOf(id);
    try {
      const st = await fs.promises.lstat(file);
      if (!st.isFile()) return { status: 'unreadable', error: 'This is not a plain file.' };
      if (st.size > MAX_FILE_BYTES) return { status: 'unreadable', error: 'The file is too large.' };
      let raw: unknown;
      // Windows editors may start a hand-written file with a byte-order mark, which JSON.parse refuses.
      try { raw = JSON.parse((await fs.promises.readFile(file, 'utf8')).replace(/^\uFEFF/, '')); }
      catch (e) { if (e instanceof SyntaxError) return { status: 'unreadable', error: 'The file is not valid JSON.' }; throw e; }
      const read = readAssistantManifest(id, raw);
      return 'manifest' in read ? { status: 'ok', manifest: read.manifest } : { status: 'unreadable', error: read.error };
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return { status: 'missing' };
      return { status: 'unreadable', error: `The file could not be opened (${code ?? 'unknown error'}).` };
    }
  }

  async list(): Promise<AssistantsList> {
    let names: string[] = [];
    try { names = await fs.promises.readdir(this.dir); }
    catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
    const own: AssistantView[] = [];
    const skipped: AssistantsList['skipped'] = [];
    for (const file of names.filter((n) => n.endsWith('.json')).sort()) {
      const id = file.slice(0, -'.json'.length);
      if (!isCustomAssistantId(id)) {
        skipped.push({ file, error: 'Rename this file using lower-case letters, numbers and dashes, and not after a built-in.' });
        continue;
      }
      const found = await this.read(id);
      if (found.status === 'ok') own.push(viewOf(found.manifest));
      else if (found.status === 'unreadable') skipped.push({ file, error: found.error });
    }
    own.sort((a, b) => a.name.localeCompare(b.name));
    return { assistants: [...builtinAssistants(), ...own], skipped };
  }

  async save(draft: AssistantDraft): Promise<AssistantSaveResult> {
    const name = oneLine(draft?.name);
    const instructions = typeof draft?.instructions === 'string' ? draft.instructions.trim() : '';
    if (!name) return { ok: false, field: 'name', error: 'Give it a name.' };
    if (name.length > ASSISTANT_LIMITS.name) return { ok: false, field: 'name', error: `Keep the name to ${ASSISTANT_LIMITS.name} characters.` };
    if (!instructions) return { ok: false, field: 'instructions', error: 'Write what it should do.' };
    if (instructions.length > ASSISTANT_LIMITS.instructions) return { ok: false, field: 'instructions', error: 'These instructions are too long.' };
    if (draft.id !== undefined && !isCustomAssistantId(draft.id)) return { ok: false, error: 'That assistant cannot be changed.' };
    const { assistants } = await this.list();
    if (assistants.some((a) => a.id !== draft.id && a.name.toLowerCase() === name.toLowerCase())) {
      return { ok: false, field: 'name', error: 'Another assistant already has this name.' };
    }
    const id = draft.id ?? await this.freeId(name);
    const manifest = buildManifest(id, {
      name,
      description: oneLine(draft.description).slice(0, ASSISTANT_LIMITS.description),
      instructions,
      toolGroups: Array.isArray(draft.toolGroups) ? draft.toolGroups.filter((g) => ALL_TOOL_GROUPS.includes(g)) : [],
      permissionMode: draft.permissionMode === 'auto-edit' ? 'auto-edit' : 'ask',
      ...(draft.defaultModel?.providerId && draft.defaultModel.modelId
        ? { defaultModel: { providerId: draft.defaultModel.providerId, modelId: draft.defaultModel.modelId } } : {}),
    });
    await this.home.writeJson(`${DIR}/${id}.json`, manifest);
    return { ok: true, id };
  }

  private async freeId(name: string): Promise<string> {
    // A name in another alphabet leaves nothing to build a file name from.
    const slug = name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '') || 'my-assistant';
    const base = WINDOWS_DEVICE.test(slug) ? `${slug}-assistant` : slug;
    for (let n = 1; ; n++) {
      const id = n === 1 ? base : `${base}-${n}`;
      // Any existing file keeps its id, including a damaged one the person may want to repair. A deleted id is
      // not reused either: chats made with the old one would pick the new file up.
      if (isCustomAssistantId(id) && (await this.read(id)).status === 'missing' && !(await this.wasDeleted(id))) return id;
    }
  }

  private markOf(id: string): string { return path.join(this.dir, `${id}.deleted`); }

  /** Deleted on THIS device. A file that is merely absent may be a chat that synced from another computer. */
  async wasDeleted(id: string): Promise<boolean> {
    try { await fs.promises.access(this.markOf(id)); return true; }
    catch (e) { if ((e as NodeJS.ErrnoException).code === 'ENOENT') return false; throw e; }
  }

  /** `trash` is the system trash, so a delete can be undone. */
  async remove(id: string, trash: (file: string) => Promise<void>): Promise<AssistantRemoveResult> {
    if (!isCustomAssistantId(id)) return { ok: false, error: 'That assistant cannot be deleted.' };
    if ((await this.read(id)).status === 'missing') return { ok: true };
    try {
      await fs.promises.writeFile(this.markOf(id), '');
      await trash(this.fileOf(id));
      return { ok: true };
    } catch (e) {
      // Nothing was deleted, so take the mark back: it would later read as "deleted here".
      // benign: the person is told the delete failed either way, and a mark beside a readable file changes nothing.
      await fs.promises.rm(this.markOf(id), { force: true }).catch(() => {});
      return { ok: false, error: e instanceof Error ? e.message : 'The file could not be moved to the trash.' };
    }
  }
}
