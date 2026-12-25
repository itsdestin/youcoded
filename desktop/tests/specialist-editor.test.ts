// Creating, copying, editing and deleting your own specialist files from Settings (specialists/personal-editor.ts):
// what is written must load back, unseen fields survive an edit, and access never widens past the two levels.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { NativeHome } from '../src/main/native-home';
import { SpecialistCatalog } from '../src/main/harness/specialists/catalog';
import { loadPersonalDefinition, STARTER_FILE_NAME } from '../src/main/harness/specialists/definition-files';
import { readSpecialistDraft, saveSpecialist, deleteSpecialist } from '../src/main/harness/specialists/personal-editor';
import { createTaskTool } from '../src/main/harness/tools/task';
import type { SpecialistSaveRequest } from '../src/shared/types';

let root: string;
let cwd: string;
let catalog: SpecialistCatalog;
const dir = () => path.join(root, '.youcoded', 'specialists');
const file = (name: string) => path.join(dir(), name);
const read = (name: string) => fs.readFileSync(file(name), 'utf8');
const load = (name: string) => {
  const res = loadPersonalDefinition(file(name), read(name));
  if (!res.ok) throw new Error(res.error);
  return res.value;
};
const put = (name: string, raw: string) => {
  fs.mkdirSync(dir(), { recursive: true });
  fs.writeFileSync(file(name), raw);
};

const req = (over: Partial<SpecialistSaveRequest> = {}): SpecialistSaveRequest => ({
  name: 'Editor',
  description: 'Use to proofread a draft.',
  instructions: 'Read the draft.\n\nReport every typo.',
  access: 'read-only',
  model: 'budget',
  cwd,
  ...over,
});

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-edit-'));
  cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-edit-cwd-'));
  catalog = new SpecialistCatalog({ home: new NativeHome(root), claudeUserDir: path.join(root, 'claude-agents') });
});
afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
  fs.rmSync(cwd, { recursive: true, force: true });
});

describe('creating', () => {
  it('writes a file the loader reads back exactly, with no warnings, and the roster offers it at once', async () => {
    await catalog.ensureFresh(cwd);
    const res = await saveSpecialist(catalog, req({ model: 'frontier' }));
    expect(res).toEqual({ ok: true, id: 'editor' });

    const { definition, warnings } = load('editor.md');
    expect(warnings).toEqual([]);
    expect(definition.displayName).toBe('Editor');
    expect(definition.description).toBe('Use to proofread a draft.');
    expect(definition.systemPrompt).toContain('Read the draft.\n\nReport every typo.');
    expect(definition.allowedTools).toEqual(['Read', 'Glob', 'Grep', 'WebFetch', 'WebSearch']);
    expect(definition.charter).toBe('read-only');
    expect(definition.modelPreference).toBe('frontier');
    expect(catalog.roster(cwd).resolve('editor')?.displayName).toBe('Editor');
  });

  it('"Can edit" grants file editing and no shell', async () => {
    await saveSpecialist(catalog, req({ access: 'can-edit' }));
    expect(load('editor.md').definition.allowedTools).toEqual(['Read', 'Write', 'Edit', 'Glob', 'Grep', 'WebFetch', 'WebSearch']);
  });

  it('a made-up access or model value falls to the narrowest one', async () => {
    await saveSpecialist(catalog, req({ access: 'everything' as never, model: 'gpt-9' as never }));
    const { definition } = load('editor.md');
    expect(definition.charter).toBe('read-only');
    expect(definition.modelPreference).toBeUndefined();
  });

  it('text the hand-rolled frontmatter parser could misread still round-trips', async () => {
    const name = '[Draft] "Editor"';
    const description = '> quoted: yes, with --- dashes\nand a second line';
    const res = await saveSpecialist(catalog, req({ name, description, instructions: 'Line one\n---\nline two' }));
    expect(res.ok).toBe(true);
    const id = res.ok ? res.id : '';
    const draft = await readSpecialistDraft(catalog, id, cwd);
    expect(draft).toMatchObject({ ok: true, draft: { name, description: '> quoted: yes, with --- dashes and a second line', instructions: 'Line one\n---\nline two' } });
  });

  it.each([
    [{ name: '   ' }, 'name'],
    [{ name: 'x'.repeat(61) }, 'name'],
    [{ name: 'CON' }, 'name'],
    [{ description: '' }, 'description'],
    [{ instructions: '  \n ' }, 'instructions'],
  ])('refuses %j and writes nothing', async (over, field) => {
    const res = await saveSpecialist(catalog, req(over));
    expect(res).toMatchObject({ ok: false, field });
    expect(fs.existsSync(dir()) ? fs.readdirSync(dir()) : []).toEqual([]);
  });

  it('refuses a name a built-in, another of yours or a Claude Code agent already has', async () => {
    expect(await saveSpecialist(catalog, req({ name: 'worker' }))).toMatchObject({ ok: false, field: 'name' });
    await saveSpecialist(catalog, req());
    expect(await saveSpecialist(catalog, req({ name: 'EDITOR', description: 'other' }))).toMatchObject({ ok: false, field: 'name' });
    fs.mkdirSync(path.join(cwd, '.claude', 'agents'), { recursive: true });
    fs.writeFileSync(path.join(cwd, '.claude', 'agents', 'lint.md'), '---\nname: Linter\n---\nLint.');
    expect(await saveSpecialist(catalog, req({ name: 'Linter' }))).toMatchObject({ ok: false, field: 'name' });
    expect(load('editor.md').definition.description).toBe('Use to proofread a draft.');
  });

  it('never overwrites a file that is already there, even a broken one', async () => {
    put('editor.md', 'half written');
    expect(await saveSpecialist(catalog, req())).toMatchObject({ ok: false, field: 'name' });
    expect(read('editor.md')).toBe('half written');
  });

  it('a failed write is reported, not thrown', async () => {
    fs.mkdirSync(path.join(root, '.youcoded'), { recursive: true });
    fs.writeFileSync(dir(), 'a file where the folder should be');
    const res = await saveSpecialist(catalog, req());
    expect(res.ok).toBe(false);
    expect(res.ok ? undefined : res.field).toBeUndefined();
  });
});

describe('after a rename', () => {
  it('the old name is free again, for a new one or another rename', async () => {
    await saveSpecialist(catalog, req());
    expect(await saveSpecialist(catalog, req({ id: 'editor', name: 'Scribe' }))).toEqual({ ok: true, id: 'editor' });
    // editor.md still holds Scribe, so the new one takes the next file name.
    expect(await saveSpecialist(catalog, req())).toEqual({ ok: true, id: 'editor-2' });
    expect(load('editor-2.md').definition.displayName).toBe('Editor');
    expect(load('editor.md').definition.displayName).toBe('Scribe');

    await saveSpecialist(catalog, req({ id: 'editor-2', name: 'Other' }));
    expect((await saveSpecialist(catalog, req({ id: 'editor-2', name: 'Editor' }))).ok).toBe(true);
  });

  it('the assistant is told the name its user calls it by', async () => {
    await saveSpecialist(catalog, req());
    const told = () => createTaskTool(catalog.roster(cwd), cwd).description;
    expect(told()).not.toContain('called "');
    await saveSpecialist(catalog, req({ id: 'editor', name: 'Scribe' }));
    expect(told()).toContain('- editor, called "Scribe" (');
  });
});

describe('copying a built-in', () => {
  it('starts from the built-in’s own words, without the wrapper the loader adds again', async () => {
    const res = await readSpecialistDraft(catalog, 'worker', cwd);
    if (!res.ok) throw new Error(res.error);
    expect(res.draft.access).toBe('can-edit');
    expect(res.draft.instructions.startsWith('Your role: focused implementation.')).toBe(true);
    await saveSpecialist(catalog, req({ ...res.draft, name: 'My Worker', copyOf: 'worker' }));
    const { definition } = load('my-worker.md');
    // Same tools and report length as the one copied; the wrapper appears once.
    expect(definition.allowedTools).toEqual(['Read', 'Write', 'Edit', 'Bash', 'Glob', 'Grep']);
    expect(definition.reportBudgetTokens).toBe(1500);
    expect(definition.systemPrompt.split('You are a specialist subagent').length).toBe(2);
  });

  it('switching the copy to read-only drops the shell and every write tool', async () => {
    await saveSpecialist(catalog, req({ name: 'Looker', copyOf: 'worker', access: 'read-only' }));
    expect(load('looker.md').definition.allowedTools).toEqual(['Read', 'Glob', 'Grep', 'WebFetch', 'WebSearch']);
  });
});

describe('editing', () => {
  const HAND_WRITTEN = [
    '---',
    '# my notes about this helper',
    'name: Docs Writer',
    'description: >',
    '  Writes the docs',
    '  in our voice.',
    'tools: [Read, Grep, Edit, Bash, NotebookEdit]',
    'model: banana',
    'id: docs',
    'version: 3',
    'author: Destin',
    'reportBudgetTokens: 900',
    'extra:',
    '  nested: kept',
    '---',
    'Write docs.',
    '',
  ].join('\n');

  it('keeps every field the form does not show, and leaves unchanged ones byte for byte', async () => {
    put('docs-writer.md', HAND_WRITTEN);
    const draft = await readSpecialistDraft(catalog, 'docs', cwd);
    if (!draft.ok) throw new Error(draft.error);
    expect(draft.draft).toEqual({ name: 'Docs Writer', description: 'Writes the docs in our voice.', instructions: 'Write docs.', access: 'can-edit', model: 'budget' });

    // Saved untouched: not one byte changes.
    expect(await saveSpecialist(catalog, req({ ...draft.draft, id: 'docs' }))).toEqual({ ok: true, id: 'docs' });
    expect(read('docs-writer.md')).toBe(HAND_WRITTEN);

    await saveSpecialist(catalog, req({ ...draft.draft, id: 'docs', instructions: 'Write better docs.' }));
    expect(read('docs-writer.md')).toBe(HAND_WRITTEN.replace('Write docs.', 'Write better docs.'));
  });

  it('changes only what was changed, keeping the file name and id on a rename', async () => {
    put('docs-writer.md', HAND_WRITTEN);
    const res = await saveSpecialist(catalog, req({ id: 'docs', name: 'Scribe', description: 'New words.', instructions: 'Write docs.', access: 'read-only', model: 'parent' }));
    expect(res).toEqual({ ok: true, id: 'docs' });
    expect(fs.readdirSync(dir())).toEqual(['docs-writer.md']);
    const raw = read('docs-writer.md');
    for (const kept of ['# my notes about this helper', 'id: docs', 'version: 3', 'author: Destin', 'reportBudgetTokens: 900', 'extra:\n  nested: kept']) {
      expect(raw).toContain(kept);
    }
    const { definition } = load('docs-writer.md');
    expect(definition).toMatchObject({ id: 'docs', displayName: 'Scribe', description: 'New words.', charter: 'read-only', modelPreference: 'parent', reportBudgetTokens: 900 });
  });

  it('adds no tools or model line to a file that had none when neither was changed', async () => {
    put('plain.md', '---\ndescription: d\n---\nbody\n');
    const draft = await readSpecialistDraft(catalog, 'plain', cwd);
    if (!draft.ok) throw new Error(draft.error);
    await saveSpecialist(catalog, req({ ...draft.draft, id: 'plain', description: 'better' }));
    expect(read('plain.md')).toBe('---\ndescription: better\n---\nbody\n');
  });

  it('keeps Windows line endings', async () => {
    put('win.md', '---\r\nname: Win\r\ndescription: d\r\n---\r\nbody\r\n');
    await saveSpecialist(catalog, req({ id: 'win', name: 'Win', description: 'e', instructions: 'body' }));
    expect(read('win.md')).toBe('---\r\nname: Win\r\ndescription: e\r\n---\r\nbody\r\n');
  });

  it('cannot edit a built-in or a Claude Code file', async () => {
    fs.mkdirSync(path.join(cwd, '.claude', 'agents'), { recursive: true });
    const cc = path.join(cwd, '.claude', 'agents', 'lint.md');
    fs.writeFileSync(cc, '---\nname: lint\n---\nLint.');
    for (const id of ['worker', 'lint']) {
      expect((await saveSpecialist(catalog, req({ id }))).ok).toBe(false);
      expect((await deleteSpecialist(catalog, id, cwd, async () => { throw new Error('must not be called'); })).ok).toBe(false);
    }
    expect((await readSpecialistDraft(catalog, 'lint', cwd)).ok).toBe(false);
    expect(fs.readFileSync(cc, 'utf8')).toBe('---\nname: lint\n---\nLint.');
  });
});

describe('deleting', () => {
  it('moves your own file to the trash and takes it off the roster', async () => {
    await saveSpecialist(catalog, req());
    const trash = vi.fn(async (p: string) => { fs.rmSync(p); });
    expect(await deleteSpecialist(catalog, 'editor', cwd, trash)).toEqual({ ok: true });
    expect(trash).toHaveBeenCalledWith(file('editor.md'));
    expect(catalog.roster(cwd).resolve('editor')).toBeUndefined();
  });

  it('reports why the trash refused and keeps the file', async () => {
    await saveSpecialist(catalog, req());
    const res = await deleteSpecialist(catalog, 'editor', cwd, async () => { throw new Error('no trash here'); });
    expect(res).toEqual({ ok: false, error: 'no trash here' });
    expect(fs.existsSync(file('editor.md'))).toBe(true);
  });

  it('a deleted example file does not come back the next time Settings opens', async () => {
    await catalog.ensurePersonalFolder();
    expect(fs.existsSync(file(STARTER_FILE_NAME))).toBe(true);
    // An untouched example has no row to delete from; the person removes the file itself.
    fs.rmSync(file(STARTER_FILE_NAME));
    await catalog.ensurePersonalFolder();
    expect(fs.existsSync(file(STARTER_FILE_NAME))).toBe(false);
  });
});
