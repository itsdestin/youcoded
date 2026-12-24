// The catalog is the ONE place that knows skills live at <root>/skills/<name>/SKILL.md; scanSkills() returns a
// slash command and drops the directory, so native execution needs this.
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createSkillCatalog, SkillNotFound, SkillUnreadable, SkillAmbiguous, fillPluginRoot } from '../src/main/harness/skills/skill-catalog';
import type { SkillEntry } from '../src/shared/types';

function entryFor(id: string, skillDir?: string): SkillEntry {
  return {
    id,
    displayName: id === 'demo' ? 'Demo' : id,
    description: 'A demo skill',
    category: 'other',
    prompt: `/${id}`,
    source: 'plugin',
    type: 'plugin',
    visibility: 'published',
    skillDir,
  } as SkillEntry;
}

function fixture(body: string): SkillEntry {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-'));
  fs.writeFileSync(path.join(dir, 'SKILL.md'), body, 'utf8');
  return entryFor('demo', dir);
}

describe('skill catalog', () => {
  // A copy installed by an earlier build must not offer an iPhone model a way to build Pages nobody there can open.
  it('offers no page builder to an iPhone chat', () => {
    const entries = [{ ...entryFor('wecoded-pages-plugin:page-builder'), pluginName: 'wecoded-pages-plugin' }, entryFor('demo')];
    expect(createSkillCatalog(entries).list().map((s) => s.id)).toContain('wecoded-pages-plugin:page-builder');
    process.env.YOUCODED_HOST_OS = 'ios';
    try {
      expect(createSkillCatalog(entries).list().map((s) => s.id)).toEqual(['demo']);
    } finally { delete process.env.YOUCODED_HOST_OS; }
  });

  it('loads a project-local skill when given that session’s cwd', () => {
    const project = fs.mkdtempSync(path.join(os.tmpdir(), 'youcoded-project-catalog-'));
    try {
      const skillDir = path.join(project, '.claude', 'skills', 'wrap-up');
      fs.mkdirSync(skillDir, { recursive: true });
      fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: Wrap up\n---\nImprove the workspace.');

      const catalog = createSkillCatalog(undefined, project);
      expect(catalog.load('wrap-up')).toMatchObject({
        id: 'wrap-up', body: 'Improve the workspace.', file: path.join(skillDir, 'SKILL.md'),
      });
      // The context pop-up files a skill under Project only when this says 'project'.
      expect(catalog.scopeOf?.('wrap-up')).toBe('project');
      for (const s of catalog.list().filter((x) => x.id !== 'wrap-up')) expect(catalog.scopeOf?.(s.id)).toBe('global');
      expect(catalog.scopeOf?.('no-such-skill')).toBeUndefined();
    } finally {
      fs.rmSync(project, { recursive: true, force: true });
    }
  });

  it('loads a skill body from its directory', () => {
    const skill = createSkillCatalog([fixture('---\nname: demo\n---\nStep one. Step two.')]).load('demo');
    expect(skill.body).toContain('Step one');
    expect(skill.displayName).toBe('Demo');
  });

  it('strips frontmatter — the model gets instructions, not YAML', () => {
    const catalog = createSkillCatalog([fixture('---\nname: demo\ndescription: x\n---\nActual instructions.')]);
    expect(catalog.load('demo').body).toBe('Actual instructions.');
  });

  it('leaves a body with no frontmatter alone', () => {
    expect(createSkillCatalog([fixture('Just instructions.')]).load('demo').body).toBe('Just instructions.');
  });

  it('lists id + description for the tool schema, nothing heavier', () => {
    // This rides in the tool description on EVERY turn — a body here would be
    // the exact per-turn cost the capability gate exists to control.
    expect(createSkillCatalog([fixture('---\nname: demo\n---\nbody')]).list())
      .toEqual([{ id: 'demo', description: 'A demo skill' }]);
  });

  it('SkillNotFound names what IS available — a bare "not found" strands the model', () => {
    const catalog = createSkillCatalog([fixture('---\nname: demo\n---\nbody')]);
    let err: unknown;
    try { catalog.load('nope'); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(SkillNotFound);
    expect((err as SkillNotFound).known).toEqual(['demo']);
    expect((err as SkillNotFound).message).toContain('demo');
  });

  it('resolves a BARE name against a plugin-qualified id', () => {
    // scanSkills ids plugin skills `<plugin>:<skill>`, but the user (and ThemeScreen's button) type the bare
    // name, which Claude Code accepts.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-q-'));
    fs.writeFileSync(path.join(dir, 'SKILL.md'), 'Build a theme.', 'utf8');
    const entry = { ...entryFor('wecoded-themes-plugin:theme-builder', dir) } as SkillEntry;
    const skill = createSkillCatalog([entry]).load('theme-builder');
    expect(skill.body).toBe('Build a theme.');
    expect(skill.id).toBe('wecoded-themes-plugin:theme-builder');
  });

  it('an exact id still wins over bare-name resolution', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-x-'));
    fs.writeFileSync(path.join(dir, 'SKILL.md'), 'exact', 'utf8');
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-x2-'));
    fs.writeFileSync(path.join(dir2, 'SKILL.md'), 'suffix', 'utf8');
    const catalog = createSkillCatalog([entryFor('build', dir), entryFor('plugin:build', dir2)]);
    expect(catalog.load('build').body).toBe('exact');
  });

  it('an AMBIGUOUS bare name refuses and names the qualified ids', () => {
    // Two plugins shipping the same skill name must not silently pick one.
    const mk = (body: string) => {
      const d = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-a-'));
      fs.writeFileSync(path.join(d, 'SKILL.md'), body, 'utf8');
      return d;
    };
    const catalog = createSkillCatalog([
      entryFor('alpha:build', mk('a')),
      entryFor('beta:build', mk('b')),
    ]);
    let err: unknown;
    try { catalog.load('build'); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(SkillAmbiguous);
    expect((err as SkillAmbiguous).matches).toEqual(['alpha:build', 'beta:build']);
    expect((err as SkillAmbiguous).message).toContain('alpha:build');
  });

  it('an entry with no directory is unreadable, not silently empty', () => {
    // The failure the #177 lesson demands be representable: a skill the UI can
    // see but the harness cannot read must SAY so, not return "".
    expect(() => createSkillCatalog([entryFor('ghost')]).load('ghost')).toThrow(SkillUnreadable);
  });

  it('a directory without SKILL.md is unreadable, and says which path failed', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'skill-empty-'));
    let err: unknown;
    try { createSkillCatalog([entryFor('empty', dir)]).load('empty'); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(SkillUnreadable);
    // Specific and accurate per docs/error-message-standards.md — the real path
    // and the real errno, never a guessed cause.
    expect((err as SkillUnreadable).message).toContain('SKILL.md');
    expect((err as SkillUnreadable).message).toContain('ENOENT');
  });
});

// Plugin skills reference their own files through ${CLAUDE_PLUGIN_ROOT}; the
// catalog substitutes it so a loaded body points at real paths.
describe('plugin root', () => {
  // eslint-disable-next-line no-template-curly-in-string -- the literal text `${CLAUDE_PLUGIN_ROOT}` IS the subject of this test.
  it('substitutes ${CLAUDE_PLUGIN_ROOT} with the plugin root two levels above the skill dir', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-skillroot-'));
    const skillDir = path.join(root, 'plugins', 'youcoded-chatsearch', 'skills', 'chatsearch');
    fs.mkdirSync(skillDir, { recursive: true });
    // eslint-disable-next-line no-template-curly-in-string -- ditto: this writes the un-substituted placeholder the catalog must replace.
    fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: chatsearch\n---\nrun node "${CLAUDE_PLUGIN_ROOT}/skills/chatsearch/scripts/chatsearch.js"');
    const cat = createSkillCatalog([{ id: 'chatsearch', displayName: 'x', description: 'y', skillDir } as any]);
    const body = cat.load('chatsearch').body;
    expect(body).toContain(`node "${path.join(root, 'plugins', 'youcoded-chatsearch').replace(/\\/g, '/')}/skills/chatsearch/scripts/chatsearch.js"`);
    expect(body).not.toContain('${');
  });
});

// Google's setup writes the variable without braces; a command's shell has no such variable set.
describe('plugin root written without braces', () => {
  it('fills the bare form too, and leaves longer variable names alone', () => {
    expect(fillPluginRoot('bash $CLAUDE_PLUGIN_ROOT/setup/a.sh "$CLAUDE_PLUGIN_ROOT/b.sh" $CLAUDE_PLUGIN_ROOT_OLD', '/p/g'))
      .toBe('bash /p/g/setup/a.sh "/p/g/b.sh" $CLAUDE_PLUGIN_ROOT_OLD');
  });

  // An unquoted backslash path is eaten by bash on Windows.
  it('writes the folder with forward slashes', () => {
    expect(fillPluginRoot('bash $CLAUDE_PLUGIN_ROOT/a.sh', 'C:\\Users\\a\\plugins\\g')).toBe('bash C:/Users/a/plugins/g/a.sh');
  });
});
