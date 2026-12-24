// Pure loaders: specialist definition text -> SpecialistDefinition plus warnings,
// for YouCoded's own format and Claude Code's `.claude/agents/*.md`.
import * as path from 'path';
import { parseFrontmatter, splitFrontmatter, type FrontmatterBlock, type FrontmatterValue } from './frontmatter';
import { wrapSpecialistPrompt } from './builtins';
import { createHash } from 'crypto';
import { type SpecialistDefinition } from './registry';
import { MAX_DESCRIPTION_CHARS } from './limits';

// Every native tool a child can hold. 'Task' is deliberately absent: a specialist
// can never re-delegate.
const NATIVE_CHILD_TOOLS = ['Read', 'Write', 'Edit', 'Bash', 'Glob', 'Grep', 'WebFetch', 'WebSearch', 'TodoWrite'] as const;

// No `tools:` listed means read access only, never a shell or editor.
export const READ_ONLY_DEFAULT_TOOLS = ['Read', 'Glob', 'Grep'];

const DEFAULT_REPORT_BUDGET_TOKENS = 2000;

type LoadedDefinition = {
  definition: SpecialistDefinition;
  warnings: string[];
  // Set only when the description was cut; shown in Settings, never in the Task tool.
  fullDescription?: string;
};
export type DefinitionLoad = { ok: true; value: LoadedDefinition } | { ok: false; error: string };

const NATIVE_TOOL_SET = new Set<string>(NATIVE_CHILD_TOOLS);

function toolWord(count: number): string {
  return count === 1 ? 'tool' : 'tools';
}

// Singular/plural agreement for the warnings below.
function agree(count: number, singular: string, plural: string): string {
  return count === 1 ? singular : plural;
}

// Task/Agent are stripped unconditionally: omission is the depth guard.
const TASK_STRIPPED_WARNING = 'specialists can’t hire specialists — Task was removed';

function stripTaskAndAgent(tools: string[]): { kept: string[]; hadTaskOrAgent: boolean } {
  const kept: string[] = [];
  let hadTaskOrAgent = false;
  for (const tool of tools) {
    if (tool === 'Task' || tool === 'Agent') {
      hadTaskOrAgent = true;
    } else {
      kept.push(tool);
    }
  }
  return { kept, hadTaskOrAgent };
}

function asStringList(value: FrontmatterValue | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  if (Array.isArray(value)) return value;
  if (typeof value === 'string') {
    // A blank `tools:` must read as OMITTED, or the specialist silently gets no tools.
    // An explicit `[]` is already an array, handled above.
    if (value.trim() === '') return undefined;
    // CC's `tools:` is a comma-separated string; also accept a parsed list.
    return value.split(',').map((s) => s.trim()).filter((s) => s.length > 0);
  }
  return undefined; // { nested: true } — not a usable tool list
}

function asString(value: FrontmatterValue | undefined): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function parseNumeric(value: FrontmatterValue | undefined): number | undefined {
  const str = asString(value);
  if (str === undefined || str.trim() === '') return undefined;
  const n = Number(str);
  return Number.isFinite(n) ? n : undefined;
}

// charter is DERIVED from the tools, never declared: a file must not claim
// read-only while holding a shell. Write/Edit/Bash means read-write.
export function deriveCharter(tools: readonly string[]): 'read-only' | 'read-write' {
  return tools.some((t) => t === 'Write' || t === 'Edit' || t === 'Bash') ? 'read-write' : 'read-only';
}

export function slugifyId(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  // A name with no a-z/0-9 (e.g. 代码审查) would slugify to '' and collide.
  if (slug === '' && name.trim() !== '') {
    return 'agent-' + createHash('sha256').update(name.trim()).digest('hex').slice(0, 8);
  }
  return slug;
}

function filenameStem(filePath: string): string {
  const base = path.basename(filePath);
  const ext = path.extname(base);
  return ext ? base.slice(0, -ext.length) : base;
}

// Capped because every offered description is in the Task tool each turn, and a
// repo's file controls it.
function capDescription(description: string): { description: string; fullDescription?: string; warning?: string } {
  if (description.length <= MAX_DESCRIPTION_CHARS) {
    return { description };
  }
  const cut = description.slice(0, MAX_DESCRIPTION_CHARS - 1) + '…';
  return {
    description: cut,
    fullDescription: description,
    warning: "description shortened to 300 characters for the assistant's tool list — the full text is here",
  };
}

function mapModelPreference(
  raw: string | undefined,
  normalize: (v: string) => 'parent' | 'budget' | 'frontier' | undefined,
): { modelPreference?: 'parent' | 'budget' | 'frontier'; warning?: string } {
  if (raw === undefined || raw.trim() === '') {
    return {};
  }
  const mapped = normalize(raw.trim());
  if (mapped !== undefined) {
    return { modelPreference: mapped };
  }
  return {
    // An unrecognized value stays unset: defaulting to `parent` would inherit an
    // expensive model.
    warning: `model: "${raw.trim()}" isn't recognized — using the automatic Budget model`,
  };
}

// --- Personal format (~/.youcoded/specialists/*.md) ---

/** Identity for permission grants, hashed from the exact parsed bytes (a touch
*  keeps a grant; any edit drops it). A change detector, not a secret. */
function definitionFingerprint(raw: string): string {
  return createHash('sha256').update(raw, 'utf8').digest('hex').slice(0, 12);
}

export function loadPersonalDefinition(filePath: string, raw: string): DefinitionLoad {
  const parsed = parseFrontmatter(raw);
  if ('error' in parsed) {
    return { ok: false, error: parsed.error };
  }
  const { data, body } = parsed;
  const warnings: string[] = [];

  if (body.trim() === '') {
    return { ok: false, error: 'no instructions below the frontmatter' };
  }

  const descriptionRaw = asString(data.description);
  if (descriptionRaw === undefined || descriptionRaw.trim() === '') {
    return { ok: false, error: 'this file needs a `description:` — the assistant reads it to decide whether to hire this specialist' };
  }

  const stem = filenameStem(filePath);
  const name = asString(data.name) ?? stem;
  // A blank `id:` parses as '', so treat it as omitted.
  const explicitIdRaw = asString(data.id);
  const explicitId = explicitIdRaw !== undefined && explicitIdRaw.trim() === '' ? undefined : explicitIdRaw;
  const idSource = explicitId ?? stem;
  const id = slugifyId(idSource);
  // The id must be safe (permission key, model's tool list); warn only when an
  // explicitly set one was changed.
  if (explicitId !== undefined && id !== explicitId) {
    warnings.push(
      `id: "${explicitId}" was changed to "${id}" — ids can only use lowercase letters, numbers, and dashes, since this becomes part of a permission name and shows up in your assistant's tool list. Edit the file if you'd rather use something else.`,
    );
  }

  // --- tools ---
  const requestedTools = asStringList(data.tools);
  let allowedTools: string[];
  if (requestedTools === undefined) {
    allowedTools = [...READ_ONLY_DEFAULT_TOOLS];
    warnings.push('no tools listed — read-only by default; add `tools:` to widen');
  } else {
    const { kept: withoutTaskAgent, hadTaskOrAgent } = stripTaskAndAgent(requestedTools);
    if (hadTaskOrAgent) warnings.push(TASK_STRIPPED_WARNING);
    const kept: string[] = [];
    const unknown: string[] = [];
    for (const tool of withoutTaskAgent) {
      if (NATIVE_TOOL_SET.has(tool)) kept.push(tool);
      else unknown.push(tool);
    }
    if (unknown.length > 0) {
      warnings.push(
        `${unknown.length} ${toolWord(unknown.length)} this file asked for ${agree(unknown.length, 'doesn’t', 'don’t')} exist here and ${agree(unknown.length, 'was', 'were')} removed: ${unknown.join(', ')}`,
      );
    }
    allowedTools = kept;
  }

  // charter is derived, never declared — warn if the file tried to set one.
  if (data.charter !== undefined) {
    warnings.push('charter is not a setting — it follows the tools');
  }
  const charter = deriveCharter(allowedTools);

  // --- model ---
  const { modelPreference, warning: modelWarning } = mapModelPreference(asString(data.model), (v) =>
    v === 'budget' || v === 'frontier' || v === 'parent' ? v : undefined,
  );
  if (modelWarning) warnings.push(modelWarning);

  // Legacy `stepCap` is ignored so existing files keep loading.
  let reportBudgetTokens = DEFAULT_REPORT_BUDGET_TOKENS;
  if (data.reportBudgetTokens !== undefined) {
    const n = parseNumeric(data.reportBudgetTokens);
    if (n !== undefined) {
      reportBudgetTokens = n;
    } else {
      warnings.push(`reportBudgetTokens must be a number — using the default (${DEFAULT_REPORT_BUDGET_TOKENS})`);
    }
  }

  // --- description cap ---
  const { description, fullDescription, warning: descWarning } = capDescription(descriptionRaw.trim());
  if (descWarning) warnings.push(descWarning);

  const definition: SpecialistDefinition = {
    id,
    displayName: name,
    description,
    systemPrompt: wrapSpecialistPrompt(body),
    allowedTools,
    charter,
    modelPreference,
    reportBudgetTokens,
    source: 'personal',
    // The user's own folder, so a grant may travel across projects.
    grantScope: 'user',
    fingerprint: definitionFingerprint(raw),
  };

  return { ok: true, value: { definition, warnings, fullDescription } };
}

// --- Writing a personal file (the editor in Settings) ---

export interface DefinitionEdit {
  name: string;
  description: string;
  instructions: string;
  tools: string[];
  model: 'budget' | 'frontier' | 'parent';
  reportBudgetTokens?: number;
}

export const oneLine = (value: string): string => value.replace(/\s+/g, ' ').trim();

// The parser reads a leading quote, bracket or block marker as syntax; quoting keeps the text as typed.
function scalar(value: string): string {
  return /^["'[]|^[>|]-?$/.test(value) ? `"${value}"` : value;
}

/** The file's text for `edit`. With `existing`, only what differs is rewritten: comments, unknown keys, order
 *  and the author's own formatting of unchanged fields all survive. */
export function composePersonalDefinition(edit: DefinitionEdit, existing?: { filePath: string; raw: string }): string {
  const split = existing ? splitFrontmatter(existing.raw) : null;
  const parsed = existing ? parseFrontmatter(existing.raw) : null;
  const data = parsed && !('error' in parsed) ? parsed.data : {};
  const loaded = existing ? loadPersonalDefinition(existing.filePath, existing.raw) : null;
  const current = loaded?.ok ? loaded.value.definition : null;

  const blocks: FrontmatterBlock[] = split?.blocks ?? [];
  const set = (key: string, value: string) => {
    const line = `${key}: ${value}`;
    // The parser takes the LAST of a repeated key, so drop the earlier ones.
    const found = blocks.filter((b) => b.key === key);
    const target = found.pop();
    for (const extra of found) blocks.splice(blocks.indexOf(extra), 1);
    if (!target) { blocks.push({ key, lines: [line] }); return; }
    const trailingBlank: string[] = [];
    while (target.lines.length > 1 && target.lines[target.lines.length - 1].trim() === '') trailingBlank.push(target.lines.pop()!);
    target.lines = [line, ...trailingBlank];
  };

  const name = asString(data.name) ?? (existing ? filenameStem(existing.filePath) : undefined);
  if (name === undefined || oneLine(name) !== edit.name) set('name', scalar(edit.name));
  if (oneLine(asString(data.description) ?? '') !== edit.description) set('description', scalar(edit.description));
  const sameTools = current && current.allowedTools.join() === edit.tools.join();
  if (!sameTools) set('tools', `[${edit.tools.join(', ')}]`);
  // No `model:` line and `budget` mean the same thing.
  if ((current?.modelPreference ?? 'budget') !== edit.model) set('model', edit.model);
  if (!existing && edit.reportBudgetTokens !== undefined && edit.reportBudgetTokens !== DEFAULT_REPORT_BUDGET_TOKENS) {
    set('reportBudgetTokens', String(edit.reportBudgetTokens));
  }

  const instructions = edit.instructions.replace(/\r\n?/g, '\n').trim();
  const body = split && split.body.trim() === instructions ? split.body : `${instructions}\n`;
  const out = ['---', ...blocks.flatMap((b) => b.lines), '---', body].join('\n');
  return existing?.raw.includes('\r\n') ? out.replace(/\n/g, '\r\n') : out;
}

// --- Claude Code format (.claude/agents/*.md) ---

// `grantScope` is required with no default: this loader reads both the user's folder
// ('user') and a repo's ('project'), and only the caller knows which.
export function loadClaudeCodeDefinition(
  filePath: string,
  raw: string,
  grantScope: 'user' | 'project',
): DefinitionLoad {
  const parsed = parseFrontmatter(raw);
  if ('error' in parsed) {
    return { ok: false, error: parsed.error };
  }
  const { data, body } = parsed;
  const warnings: string[] = [];

  if (body.trim() === '') {
    return { ok: false, error: 'no instructions below the frontmatter' };
  }

  const name = asString(data.name);
  if (name === undefined || name.trim() === '') {
    return { ok: false, error: 'Claude Code agent files need a `name:`' };
  }
  const id = slugifyId(name.trim());

  const descriptionRaw = asString(data.description) ?? '';

  // --- tools ---
  const requestedTools = asStringList(data.tools);
  let allowedTools: string[];
  if (requestedTools === undefined) {
    allowedTools = [...READ_ONLY_DEFAULT_TOOLS];
    warnings.push('no tools listed — read-only by default; add `tools:` to widen');
  } else {
    const { kept: withoutTaskAgent, hadTaskOrAgent } = stripTaskAndAgent(requestedTools);
    if (hadTaskOrAgent) warnings.push(TASK_STRIPPED_WARNING);

    // Everything left (NotebookEdit, Skill, mcp__*, …) can never be honored: helpers
    // have no skills or MCP.
    let hadMultiEdit = false;
    const kept: string[] = [];
    const unavailable: string[] = [];
    for (const tool of withoutTaskAgent) {
      if (tool === 'MultiEdit') {
        hadMultiEdit = true;
      } else if (NATIVE_TOOL_SET.has(tool)) {
        kept.push(tool);
      } else {
        unavailable.push(tool);
      }
    }
    if (hadMultiEdit) warnings.push('MultiEdit was removed — Edit covers it');
    if (unavailable.length > 0) {
      warnings.push(
        `${unavailable.length} ${toolWord(unavailable.length)} this file asked for ${agree(unavailable.length, 'isn’t', 'aren’t')} available to specialists here and ${agree(unavailable.length, 'was', 'were')} removed: ${unavailable.join(', ')}`,
      );
    }

    // disallowedTools: subtracted after mapping.
    const disallowed = new Set(asStringList(data.disallowedTools) ?? []);
    allowedTools = kept.filter((t) => !disallowed.has(t));
  }

  // --- model ---
  const { modelPreference, warning: modelWarning } = mapModelPreference(asString(data.model), (v) => {
    if (v === 'inherit') return 'parent';
    if (v === 'haiku' || v === 'sonnet') return 'budget';
    if (v === 'opus') return 'frontier';
    return undefined;
  });
  if (modelWarning) warnings.push(modelWarning);

  // Legacy `maxTurns` is ignored so existing files keep loading.

  // reportBudgetTokens has no CC frontmatter equivalent — always the default.
  const reportBudgetTokens = DEFAULT_REPORT_BUDGET_TOKENS;

  // --- ignored/warned-about fields ---
  // Warn on permissionMode, so `bypassPermissions` does not look respected.
  if (data.permissionMode !== undefined) {
    warnings.push('permissionMode is ignored — specialists ask through the assistant, and approving the hire is the permission');
  }
  // color/memory are cosmetic: ignored silently.
  if (data.hooks !== undefined || data.skills !== undefined) {
    warnings.push('hooks/skills in this file don’t run for specialists');
  }

  // --- description cap ---
  const { description, fullDescription, warning: descWarning } = capDescription(descriptionRaw.trim());
  if (descWarning) warnings.push(descWarning);

  const definition: SpecialistDefinition = {
    id,
    displayName: name.trim(),
    description,
    systemPrompt: wrapSpecialistPrompt(body),
    allowedTools,
    charter: deriveCharter(allowedTools),
    modelPreference,
    reportBudgetTokens,
    source: 'claude-code',
    grantScope,
    fingerprint: definitionFingerprint(raw),
  };

  return { ok: true, value: { definition, warnings, fullDescription } };
}

/** The starter file as shipped (with or without the retired `stepCap` line) is documentation, not a helper the
 *  person made: the roster neither lists nor offers it until it is edited. */
export function isUntouchedStarter(raw: string): boolean {
  return raw.replace(/\r\n?/g, '\n').replace(/^stepCap: 25\n/m, '') === STARTER_FILE_CONTENTS;
}

// --- Starter file ---
// Written when the personal folder is first created. A working example with no
// warnings, and the docs for every field (frontmatter has no comment syntax).

export const STARTER_FILE_NAME = 'example.md';

export const STARTER_FILE_CONTENTS = `---
name: Example Specialist
description: A short, one-line summary of what this specialist is for. The assistant reads this to decide when to hire it — keep it under 300 characters.
tools: [Read, Glob, Grep]
model: parent
reportBudgetTokens: 2000
id: example
version: 1
author: you
---
This is an example specialist file. Edit it to make your own, or delete it — it's just a starting point.

What each field above does:
- name: the display name shown when this specialist is hired.
- description: the one-line summary the assistant reads to decide when to hire this helper.
- tools: what this helper is allowed to use. Options are Read, Write, Edit, Bash, Glob, Grep, WebFetch, WebSearch, TodoWrite. Leave this out entirely and the helper gets read-only access (Read, Glob, Grep) — no editing files, no running commands.
- model: which model tier runs this specialist. "parent" uses the same model as your main assistant, "budget" uses your configured cheaper model, "frontier" uses your configured stronger model.
- reportBudgetTokens: roughly how long this helper's final report is allowed to be.
- id, version, author: optional bookkeeping fields, safe to leave as-is or remove.

Everything below this point is this helper's actual job instructions — replace this paragraph with what you want it to do. For example: "Read the files you're pointed at, summarize what they do, and report back with file paths and a short explanation for each."
`;
