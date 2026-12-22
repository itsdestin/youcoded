// The Specialists editor in Settings: read, create, edit and delete the user's OWN definition files. The screen
// never names a path or a tool: it sends an id and one of two access levels, and main decides both.
import * as fs from 'fs';
import * as path from 'path';
import { mutateFileUnderLock } from '../../artifacts/cas-write';
import type { SpecialistReadResult, SpecialistSaveRequest, SpecialistSaveResult } from '../../../shared/types';
import { unwrapSpecialistPrompt } from './builtins';
import type { CatalogEntry, SpecialistCatalog } from './catalog';
import { composePersonalDefinition, deriveCharter, loadPersonalDefinition, oneLine, slugifyId } from './definition-files';
import { parseFrontmatter } from './frontmatter';

// The two levels the page explains. "Can edit" gives no shell: only a copied or existing file that already has
// one keeps it.
const TOOLS_FOR = {
  'read-only': ['Read', 'Glob', 'Grep', 'WebFetch', 'WebSearch'],
  'can-edit': ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'WebFetch', 'WebSearch'],
};
const MAX_NAME_CHARS = 60;
const RESERVED_FILE_NAMES = /^(con|prn|aux|nul|com\d|lpt\d)$/;
const GONE = 'That specialist’s file is no longer there.';

function toolsFor(access: keyof typeof TOOLS_FOR, base: readonly string[] | undefined): string[] {
  const unchanged = base && (deriveCharter(base) === 'read-write') === (access === 'can-edit');
  return unchanged ? [...base] : TOOLS_FOR[access];
}

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

async function entriesFor(catalog: SpecialistCatalog, cwd: string | undefined): Promise<CatalogEntry[]> {
  await catalog.reload(cwd);
  return catalog.snapshot(cwd).entries;
}

export async function readSpecialistDraft(catalog: SpecialistCatalog, id: string, cwd?: string): Promise<SpecialistReadResult> {
  const entry = (await entriesFor(catalog, cwd)).find((e) => e.definition.id === id);
  // Claude Code's files are never read into the editor.
  if (!entry || entry.source === 'claude-code') return { ok: false, error: GONE };
  const def = entry.definition;
  const access = def.charter === 'read-write' ? 'can-edit' as const : 'read-only' as const;
  const model = def.modelPreference ?? 'budget';
  if (entry.source === 'builtin') {
    return { ok: true, draft: { name: def.displayName, description: def.description, instructions: unwrapSpecialistPrompt(def.systemPrompt), access, model } };
  }
  try {
    const parsed = parseFrontmatter(await fs.promises.readFile(entry.path!, 'utf8'));
    if ('error' in parsed) return { ok: false, error: parsed.error };
    // From the file: the definition's description is cut to what the assistant is given.
    const description = typeof parsed.data.description === 'string' ? oneLine(parsed.data.description) : '';
    return { ok: true, draft: { name: def.displayName, description, instructions: parsed.body.trim(), access, model } };
  } catch (e) {
    return { ok: false, error: messageOf(e) };
  }
}

export async function saveSpecialist(catalog: SpecialistCatalog, request: SpecialistSaveRequest): Promise<SpecialistSaveResult> {
  const name = oneLine(String(request.name ?? ''));
  const description = oneLine(String(request.description ?? ''));
  const instructions = String(request.instructions ?? '').replace(/\r\n?/g, '\n').trim();
  const access = request.access === 'can-edit' ? 'can-edit' : 'read-only';
  const model: SpecialistSaveRequest['model'] = request.model === 'frontier' || request.model === 'parent' ? request.model : 'budget';
  if (!name) return { ok: false, field: 'name', error: 'Give it a name.' };
  if (name.length > MAX_NAME_CHARS) return { ok: false, field: 'name', error: `Keep the name under ${MAX_NAME_CHARS} characters.` };
  if (RESERVED_FILE_NAMES.test(slugifyId(name))) return { ok: false, field: 'name', error: 'This name can’t be used for a file. Choose another.' };
  if (!description) return { ok: false, field: 'description', error: 'Say when to use it.' };
  if (!instructions) return { ok: false, field: 'instructions', error: 'Write its instructions.' };

  try {
    const entries = await entriesFor(catalog, request.cwd);
    const personalDir = catalog.snapshot(request.cwd).folders.personal;
    const editing = request.id === undefined ? undefined : entries.find((e) => e.source === 'personal' && e.definition.id === request.id);
    if (request.id !== undefined && !editing) return { ok: false, error: GONE };
    // Unchanged names skip the check, so an older clash never blocks saving the instructions.
    if (!editing || editing.definition.displayName.toLowerCase() !== name.toLowerCase()) {
      const taken = entries.some((e) => e !== editing && e.definition.displayName.toLowerCase() === name.toLowerCase());
      if (taken) return { ok: false, field: 'name', error: `A specialist called “${name}” already exists. Choose another name.` };
    }
    // A renamed one keeps its id, so a new name can meet an id no row shows: number it rather than refuse.
    let id = editing?.definition.id ?? slugifyId(name);
    for (let n = 2; !editing && entries.some((e) => e.definition.id === id); n++) id = `${slugifyId(name)}-${n}`;

    const source = request.copyOf === undefined ? undefined : entries.find((e) => e.source === 'builtin' && e.definition.id === request.copyOf);
    const base = editing?.definition ?? source?.definition;
    const edit = { name, description, instructions, model, tools: toolsFor(access, base?.allowedTools), reportBudgetTokens: source?.definition.reportBudgetTokens };
    // A linked file is written through, not replaced by a plain one.
    const target = editing ? await fs.promises.realpath(editing.path!) : path.join(personalDir, `${id}.md`);
    let clash = false;
    let missing = false;
    let invalid: string | undefined;
    const locked = await mutateFileUnderLock(target, (onDisk) => {
      if (!editing && onDisk !== null) { clash = true; return null; }
      if (editing && onDisk === null) { missing = true; return null; }
      const content = composePersonalDefinition(edit, editing ? { filePath: editing.path!, raw: onDisk! } : undefined);
      const check = loadPersonalDefinition(editing?.path ?? target, content);
      if (!check.ok) { invalid = check.error; return null; }
      return content === onDisk ? null : content;
    });
    if (!locked) return { ok: false, error: 'Another YouCoded process is holding this file. Try again in a moment.' };
    if (clash) return { ok: false, field: 'name', error: `A file called ${id}.md is already in your specialists folder. Choose another name.` };
    if (missing) return { ok: false, error: GONE };
    if (invalid) return { ok: false, error: invalid };
    await catalog.reload(request.cwd);
    return { ok: true, id };
  } catch (e) {
    return { ok: false, error: messageOf(e) };
  }
}

export async function deleteSpecialist(
  catalog: SpecialistCatalog,
  id: string,
  cwd: string | undefined,
  trash: (file: string) => Promise<void>,
): Promise<{ ok: true } | { ok: false; error: string }> {
  const entry = (await entriesFor(catalog, cwd)).find((e) => e.source === 'personal' && e.definition.id === id);
  if (!entry) return { ok: false, error: GONE };
  try {
    await trash(entry.path!);
  } catch (e) {
    return { ok: false, error: messageOf(e) };
  }
  await catalog.reload(cwd);
  return { ok: true };
}
