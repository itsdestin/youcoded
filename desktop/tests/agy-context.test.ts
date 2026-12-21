// "What the assistant was given" for an Antigravity chat: the disk half (scanAgyDisk, run in the discovery worker), agy's own plugin
// list (parseAgyPluginList), and the merge into the record the panel draws (buildAgyContext). Every file lives in a temp home and a temp
// project: nothing here may read the real ~/.gemini.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { AGY_LOOKUP, agyContextFile, buildAgyContext, parseAgyPluginList, scanAgyDisk, type AgyDisk } from '../src/main/agy/agy-context';
import { runDiscoveryJob } from '../src/main/session-discovery-worker';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-agy-ctx-'));
afterAll(() => { fs.rmSync(root, { recursive: true, force: true }); });
let n = 0;
/** A fresh home + workspace pair. `files` maps a path relative to the pair's root to its text. */
function tree(files: Record<string, string>): { home: string; base: string } {
  const base = path.join(root, `t${n++}`);
  for (const [rel, text] of Object.entries(files)) {
    const p = path.join(base, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, text);
  }
  const home = path.join(base, 'home');
  fs.mkdirSync(home, { recursive: true });
  return { home, base };
}
const skill = (name: string, description: string) => `---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\n`;

describe('the lookup table', () => {
  it('is pinned to the Antigravity version it was checked against', async () => {
    // WHY a pin: agy updates itself weekly and its doc pages already disagree across versions. A change here must be a decision.
    expect(AGY_LOOKUP.checkedAgainst).toBe('1.6.1');
    expect(AGY_LOOKUP.ruleNames).toEqual(['GEMINI.md', 'AGENTS.md']);
    expect(AGY_LOOKUP.globalRules.map((p) => p.join('/'))).toEqual(['.gemini/GEMINI.md', '.gemini/AGENTS.md']);
  });
});

describe('project rules: GEMINI.md and AGENTS.md from the chat folder up to the top of the repository', () => {
  it('lists every one it finds, top folder first, and stops at the repository top', async () => {
    const { home, base } = tree({
      'AGENTS.md': 'above the repo — never read',
      'repo/.git/HEAD': 'ref',
      'repo/GEMINI.md': 'repo rules',
      'repo/pkg/AGENTS.md': 'pkg rules',
      'repo/pkg/GEMINI.md': 'pkg gemini',
      'repo/pkg/app/README.md': 'no rules here',
    });
    const disk = await scanAgyDisk(path.join(base, 'repo/pkg/app'), home, []);
    expect(disk.projectFiles).toEqual([
      path.join(base, 'repo/GEMINI.md'),
      path.join(base, 'repo/pkg/GEMINI.md'),
      path.join(base, 'repo/pkg/AGENTS.md'),
    ]);
  });

  it('a .jj folder marks the top as well', async () => {
    const { home, base } = tree({ 'AGENTS.md': 'x', 'r/.jj/repo': 'x', 'r/AGENTS.md': 'r' });
    expect((await scanAgyDisk(path.join(base, 'r'), home, [])).projectFiles).toEqual([path.join(base, 'r/AGENTS.md')]);
  });

  it('outside any repository only the chat folder itself is read (agy documents no other stop)', async () => {
    const { home, base } = tree({ 'AGENTS.md': 'parent', 'loose/GEMINI.md': 'here' });
    expect((await scanAgyDisk(path.join(base, 'loose'), home, [])).projectFiles).toEqual([path.join(base, 'loose/GEMINI.md')]);
  });

  it('adds .agents/rules files that are always on, and leaves out the ones agy only reads on demand or discards', async () => {
    const { home, base } = tree({
      'p/.git/HEAD': 'x',
      'p/.agents/rules/style.md': '---\ntrigger: always_on\n---\nUse tabs.',
      'p/.agents/rules/quoted.md': '---\ntrigger: "always_on"\n---\nQuoted.',
      'p/.agents/rules/maybe.md': '---\ntrigger: model_decision\ndescription: x\n---\nMaybe.',
      'p/.agents/rules/none.md': 'No front matter: agy discards it.',
      'p/.agents/rules/notes.txt': 'not markdown',
    });
    expect((await scanAgyDisk(path.join(base, 'p'), home, [])).projectFiles).toEqual([
      path.join(base, 'p/.agents/rules/quoted.md'),
      path.join(base, 'p/.agents/rules/style.md'),
    ]);
  });

  it('missing folders and an unreadable chat folder are no files, never an error', async () => {
    const { home, base } = tree({});
    const disk = await scanAgyDisk(path.join(base, 'does/not/exist'), home, []);
    expect(disk).toMatchObject({ projectFiles: [], globalFiles: [], skills: [], mcpServers: [], hookFiles: [] });
  });
});

describe('every-project rules and settings', () => {
  it('names ~/.gemini/GEMINI.md and ~/.gemini/AGENTS.md when they exist, and the rules of enabled plugins', async () => {
    const { home, base } = tree({ 'home/.gemini/GEMINI.md': 'g', 'plug/rules/AGENTS.md': 'p', 'off/rules/AGENTS.md': 'o' });
    const disk = await scanAgyDisk(path.join(base), home, [
      { name: 'demo', enabled: true, path: path.join(base, 'plug'), skills: [], rules: ['AGENTS.md'], mcpServers: [], hooks: [] },
      { name: 'off', enabled: false, path: path.join(base, 'off'), skills: [], rules: ['AGENTS.md'], mcpServers: [], hooks: [] },
    ]);
    expect(disk.globalFiles).toEqual([
      { path: path.join(home, '.gemini/GEMINI.md') },
      { path: path.join(base, 'plug/rules/AGENTS.md'), plugin: 'demo' },
    ]);
  });

  it('never looks at the uncertain locations (config/ pair) or anything under antigravity-cli except its documented skills folder', async () => {
    const { home, base } = tree({ 'home/.gemini/config/AGENTS.md': 'x', 'home/.gemini/antigravity-cli/rules/r.md': '---\ntrigger: always_on\n---\n' });
    expect((await scanAgyDisk(base, home, [])).globalFiles).toEqual([]);
  });

  it('reads the global tool servers, turned-off ones marked, and survives a torn file', async () => {
    const { home, base } = tree({ 'home/.gemini/config/mcp_config.json': JSON.stringify({ mcpServers: { sqlite: { command: 'x' }, old: { url: 'https://x', disabled: true } } }) });
    expect((await scanAgyDisk(base, home, [])).mcpServers).toEqual([{ name: 'sqlite', enabled: true }, { name: 'old', enabled: false }]);
    const torn = tree({ 'home/.gemini/config/mcp_config.json': '{"mcpServers": {' });
    expect((await scanAgyDisk(torn.base, torn.home, [])).mcpServers).toEqual([]);
  });

  it('reads hooks files: the global one and the project one, with each hook’s events and whether it is on', async () => {
    const { home, base } = tree({
      'home/.gemini/config/hooks.json': JSON.stringify({ lint: { PostToolUse: [{ matcher: '*', hooks: [{ command: 'x' }] }] }, gate: { enabled: false, PreToolUse: [] } }),
      'p/.git/HEAD': 'x',
      'p/.agents/hooks.json': JSON.stringify({ remind: { PreInvocation: [{ command: 'y' }], SessionStart: [{ command: 'z' }] } }),
    });
    expect((await scanAgyDisk(path.join(base, 'p'), home, [])).hookFiles).toEqual([
      { path: path.join(home, '.gemini/config/hooks.json'), scope: 'global', hooks: [{ name: 'lint', enabled: true, events: ['PostToolUse'] }, { name: 'gate', enabled: false, events: ['PreToolUse'] }] },
      { path: path.join(base, 'p/.agents/hooks.json'), scope: 'project', hooks: [{ name: 'remind', enabled: true, events: ['SessionStart', 'PreInvocation'] }] },
    ]);
  });
});

describe('skills on disk', () => {
  it('finds project skills up to the repository top, global ones and enabled plugins’ ones, the nearest winning a name clash', async () => {
    const { home, base } = tree({
      'r/.git/HEAD': 'x',
      'r/.agents/skills/deploy/SKILL.md': skill('deploy', 'Ship it (project)'),
      'r/.agents/skills/shared/SKILL.md': skill('shared', 'Project copy wins'),
      'home/.gemini/config/skills/shared/SKILL.md': skill('shared', 'Global copy loses'),
      'home/.agents/skills/notes/SKILL.md': skill('notes', 'Take notes'),
      'home/.gemini/config/skills/broken/README.md': 'no SKILL.md',
      'plug/skills/hello/SKILL.md': skill('hello', 'Say hello'),
    });
    const disk = await scanAgyDisk(path.join(base, 'r'), home, [{ name: 'demo', enabled: true, path: path.join(base, 'plug'), skills: ['hello'], rules: [], mcpServers: [], hooks: [] }]);
    expect(disk.skills.map((s) => [s.name, s.scope, s.description])).toEqual([
      ['deploy', 'project', 'Ship it (project)'],
      ['shared', 'project', 'Project copy wins'],
      ['notes', 'global', 'Take notes'],
      ['hello', 'global', 'Say hello'],
    ]);
    expect(disk.skills.find((s) => s.name === 'hello')!.file).toBe(path.join(base, 'plug/skills/hello/SKILL.md'));
  });
});

describe('agy plugin list --json', () => {
  it('reads the fields agy 1.6.1 printed, and drops anything it cannot read', async () => {
    const out = JSON.stringify([
      { name: 'demo', enabled: true, path: '/h/.gemini/config/plugins/demo', skills: ['hello'], rules: ['AGENTS.md'], mcpServers: ['pmcp'], hooks: ['h'] },
      { name: 'off', enabled: false, path: '/h/p/off' },
      { enabled: true },
      'garbage',
    ]);
    expect(parseAgyPluginList(out)).toEqual([
      { name: 'demo', enabled: true, path: '/h/.gemini/config/plugins/demo', skills: ['hello'], rules: ['AGENTS.md'], mcpServers: ['pmcp'], hooks: ['h'] },
      { name: 'off', enabled: false, path: '/h/p/off', skills: [], rules: [], mcpServers: [], hooks: [] },
    ]);
  });

  it('answers null for output that is not a list (a different version, an error printed instead)', async () => {
    expect(parseAgyPluginList('Error: not signed in')).toBeNull();
    expect(parseAgyPluginList('{"plugins": []}')).toBeNull();
  });
});

describe('the record', () => {
  const disk: AgyDisk = {
    projectFiles: ['/w/GEMINI.md', '/w/app/AGENTS.md'],
    globalFiles: [{ path: '/h/.gemini/GEMINI.md' }, { path: '/p/demo/rules/AGENTS.md', plugin: 'demo' }],
    skills: [
      { name: 'deploy', scope: 'project', description: 'Ship it', file: '/w/.agents/skills/deploy/SKILL.md' },
      { name: 'hello', scope: 'global', description: 'Say hello', file: '/p/demo/skills/hello/SKILL.md' },
      { name: 'stale', scope: 'global', file: '/h/.agents/skills/stale/SKILL.md' },
    ],
    mcpServers: [{ name: 'sqlite', enabled: true }],
    hookFiles: [],
  };
  const plugins = [{ name: 'demo', enabled: true, path: '/p/demo', skills: ['hello'], rules: ['AGENTS.md'], mcpServers: ['pmcp'], hooks: [] }];

  it('is assembled by Antigravity and holds only what is known: no prompt, no tool list, nothing shortened', async () => {
    const ctx = buildAgyContext(disk, plugins, {}, ['youcoded']);
    expect(ctx).toMatchObject({
      assembledBy: 'antigravity', systemPrompt: null, systemPromptSections: null, tools: null, droppedMcpServers: [], skillsOffered: true,
      modelLabel: null, contextWindowTokens: null, userInstructions: null,
      projectInstructions: { path: '/w/app/AGENTS.md', truncated: false },
    });
    expect(ctx.projectInstructionFiles).toEqual([{ path: '/w/GEMINI.md', truncated: false }, { path: '/w/app/AGENTS.md', truncated: false }]);
    expect(ctx.globalInstructionFiles).toEqual([{ path: '/h/.gemini/GEMINI.md', truncated: false }, { path: '/p/demo/rules/AGENTS.md', truncated: false, plugin: 'demo' }]);
    expect(ctx.toolServers).toEqual([
      { name: 'youcoded', source: 'youcoded', enabled: true },
      { name: 'sqlite', source: 'settings', enabled: true },
      { name: 'pmcp', source: 'plugin', plugin: 'demo', enabled: true },
    ]);
    expect(ctx.plugins).toEqual([{ name: 'demo', enabled: true, skills: ['hello'], rules: ['AGENTS.md'], mcpServers: ['pmcp'], hooks: [] }]);
  });

  it('before agy lists its commands, shows the skills found on disk', async () => {
    expect(buildAgyContext(disk, null, {}, []).skills!.map((s) => s.id)).toEqual(['deploy', 'hello', 'stale']);
    expect(buildAgyContext(disk, null, {}, []).plugins).toBeUndefined();
  });

  it('once agy lists its commands, shows only the skills agy offers, and the rest of its commands as its own', async () => {
    const ctx = buildAgyContext(disk, plugins, { commands: [
      { name: 'deploy', description: 'from agy' }, { name: 'hello' }, { name: 'goal', description: 'Run until done.' }, { name: 'agy-customizations', description: 'Guide' },
    ] }, []);
    expect(ctx.skills).toEqual([
      { id: 'deploy', label: 'deploy', description: 'Ship it', scope: 'project' },
      { id: 'hello', label: 'hello', description: 'Say hello', scope: 'global' },
    ]);
    expect(ctx.engineCommands).toEqual([{ name: 'goal', description: 'Run until done.' }, { name: 'agy-customizations', description: 'Guide' }]);
  });

  it('carries the live facts agy reported: model, effort, mode, window, plan and version', async () => {
    const ctx = buildAgyContext(disk, null, { model: 'Gemini 4 Neon', effort: 'High', mode: 'Default', window: 1_048_576, plan: 'Google AI Pro', version: '1.6.1' }, []);
    expect(ctx.modelLabel).toBe('Gemini 4 Neon');
    expect(ctx.contextWindowTokens).toBe(1_048_576);
    expect(ctx.engineFacts).toEqual({ effort: 'High', mode: 'Default', plan: 'Google AI Pro', version: '1.6.1' });
  });

  it('a row’s file can only be one the record names', async () => {
    expect(agyContextFile(disk, 'project', '/w/GEMINI.md')).toBe('/w/GEMINI.md');
    expect(agyContextFile(disk, 'user', '/p/demo/rules/AGENTS.md')).toBe('/p/demo/rules/AGENTS.md');
    expect(agyContextFile(disk, 'skill', 'deploy')).toBe('/w/.agents/skills/deploy/SKILL.md');
    expect(agyContextFile(disk, 'project', '/etc/passwd')).toBeNull();
    expect(agyContextFile(disk, 'user', '/w/GEMINI.md')).toBeNull();
    expect(agyContextFile(disk, 'skill', undefined)).toBeNull();
    expect(agyContextFile(disk, 'bogus' as never, '/w/GEMINI.md')).toBeNull();
  });
});

describe('the discovery worker', () => {
  it('runs the disk scan as its own job, off the main thread', async () => {
    const { home, base } = tree({ 'GEMINI.md': 'x' });
    const reply = await runDiscoveryJob({ kind: 'agy-context', cwd: base, home, plugins: [] });
    expect(reply).toMatchObject({ ok: true, value: { projectFiles: [path.join(base, 'GEMINI.md')] } });
  });
});
