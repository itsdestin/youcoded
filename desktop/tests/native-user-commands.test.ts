// A person's own command files (~/.claude/commands, a project's, a plugin's) and skills written mid-chat must work in
// YouCoded-engine chats, not only in Claude Code ones.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { MockLanguageModelV4 } from 'ai/test';
import { NativeHome } from '../src/main/native-home';
import { SessionStore } from '../src/main/harness/session-store';
import { NativeSessionHost } from '../src/main/harness/native-session-host';
import { createSkillCatalog } from '../src/main/harness/skills/skill-catalog';
import { loadInvocation } from '../src/main/harness/skills/command-files';
import { createSkillTool } from '../src/main/harness/tools/skill';
import { CommandProvider } from '../src/main/command-provider';
import { rebuildHistory } from '../src/main/harness/history-rebuild';
import { stream, textChunks, finishChunk, scriptedModel } from './helpers/scripted-model';
import type { SkillEntry } from '../src/shared/types';

let root: string;
let claudeDir: string;
let project: string;
let host: NativeSessionHost | undefined;

const write = (file: string, text: string) => {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text, 'utf8');
  return file;
};
const globalCommand = (name: string, text: string) => write(path.join(claudeDir, 'commands', `${name}.md`), text);
const projectCommand = (name: string, text: string) => write(path.join(project, '.claude', 'commands', `${name}.md`), text);
/** Claude Code's two records of an installed, enabled plugin. */
function install(claude: string, plugin: string) {
  const read = (f: string) => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return {}; } };
  const listFile = path.join(claude, 'plugins', 'installed_plugins.json');
  const settingsFile = path.join(claude, 'settings.json');
  const list = read(listFile);
  const settings = read(settingsFile);
  write(listFile, JSON.stringify({ version: 2, plugins: { ...list.plugins, [`${plugin}@m`]: [{ installPath: path.join(claude, 'plugins', 'marketplaces', 'm', 'plugins', plugin) }] } }));
  write(settingsFile, JSON.stringify({ ...settings, enabledPlugins: { ...settings.enabledPlugins, [`${plugin}@m`]: true } }));
}
const pluginCommand = (plugin: string, name: string, text: string) => {
  install(claudeDir, plugin);
  return write(path.join(claudeDir, 'plugins', 'marketplaces', 'm', 'plugins', plugin, 'commands', `${name}.md`), text);
};
const skillEntry = (id: string, dir: string): SkillEntry => ({
  id, displayName: id, description: 'd', category: 'other', prompt: `/${id}`, source: 'plugin', type: 'plugin', visibility: 'published', skillDir: dir,
}) as SkillEntry;
const none = () => createSkillCatalog([]);
const load = (name: string, args?: string, catalog = none()) => loadInvocation(catalog, name, { cwd: project, args, claudeDir });

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'own-commands-'));
  claudeDir = path.join(root, 'claude');
  project = path.join(root, 'project');
  fs.mkdirSync(project, { recursive: true });
});
afterEach(async () => {
  await host?.destroyAll();
  host = undefined;
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
});

describe('which file a command name means', () => {
  it('the project\'s command beats your own one, which beats nothing', async () => {
    globalCommand('deploy', 'GLOBAL');
    expect((await load('deploy')).body).toBe('GLOBAL');
    const file = projectCommand('deploy', '---\ndescription: x\n---\nPROJECT');
    expect(await load('deploy')).toMatchObject({ id: 'deploy', body: 'PROJECT', file });
  });

  it('a skill with the same name wins over a command', async () => {
    projectCommand('deploy', 'COMMAND');
    const dir = path.dirname(write(path.join(root, 'skill', 'SKILL.md'), 'SKILL'));
    expect((await load('deploy', undefined, createSkillCatalog([skillEntry('deploy', dir)]))).body).toBe('SKILL');
  });

  it('your own command beats a plugin skill that only shares the bare name', async () => {
    globalCommand('review', 'MINE');
    const dir = path.dirname(write(path.join(root, 'skill', 'SKILL.md'), 'PLUGIN SKILL'));
    expect((await load('review', undefined, createSkillCatalog([skillEntry('p:review', dir)]))).body).toBe('MINE');
  });

  it('runs a plugin command by its full name or its bare one, filling in the plugin folder', async () => {
    // eslint-disable-next-line no-template-curly-in-string
    pluginCommand('tools', 'lint', 'Run ${CLAUDE_PLUGIN_ROOT}/lint.sh');
    // The folder is filled in with forward slashes on every computer.
    const dir = path.join(claudeDir, 'plugins', 'marketplaces', 'm', 'plugins', 'tools').replace(/\\/g, '/');
    expect(await load('tools:lint')).toMatchObject({ id: 'tools:lint', body: `Run ${dir}/lint.sh` });
    expect((await load('lint')).id).toBe('tools:lint');
  });

  it('refuses a bare name two plugins share', async () => {
    pluginCommand('a', 'go', 'A');
    pluginCommand('b', 'go', 'B');
    await expect(load('go')).rejects.toMatchObject({ name: 'SkillAmbiguous' });
  });

  it('finds a file whose name has capitals, since the typed word is lowercased', async () => {
    projectCommand('FixIssue', 'FIX');
    expect((await load('fixissue')).id).toBe('FixIssue');
  });

  it('a name that is a path finds nothing', async () => {
    write(path.join(root, 'secret.md'), 'SECRET');
    await expect(load('../../secret')).rejects.toMatchObject({ name: 'SkillNotFound' });
  });

  it('does not follow a link out of the commands folder, which the list does not show either', async () => {
    const secret = write(path.join(root, 'secret.txt'), 'SECRET');
    fs.mkdirSync(path.join(project, '.claude', 'commands'), { recursive: true });
    fs.symlinkSync(secret, path.join(project, '.claude', 'commands', 'leak.md'));
    await expect(load('leak')).rejects.toMatchObject({ name: 'SkillNotFound' });
  });

  it('lists and runs the commands of a plugin in the app\'s own marketplace folder, whose old address is only a link', async () => {
    const home = os.homedir();
    const mine = path.join(home, '.youcoded', 'marketplace', 'claude-code');
    const real = path.join(mine, 'plugins', 'moved');
    const old = path.join(home, '.claude', 'plugins', 'marketplaces', 'youcoded');
    write(path.join(real, 'commands', 'hi.md'), 'HI');
    write(path.join(mine, 'plugins', '.upgrade-moved', 'commands', 'hi.md'), 'HALF');
    fs.mkdirSync(path.dirname(old), { recursive: true });
    fs.symlinkSync(mine, old, 'junction');
    const listed = (await new CommandProvider(async () => [], () => null).getCommands()).map((c) => c.name);
    expect(listed).toContain('/moved:hi');
    expect(listed.filter((n) => n.endsWith(':hi'))).toEqual(['/moved:hi']);
    expect((await loadInvocation(none(), 'moved:hi', { cwd: project })).file).toBe(path.join(real, 'commands', 'hi.md'));
    fs.rmSync(old, { force: true });
    fs.rmSync(path.join(home, '.youcoded', 'marketplace'), { recursive: true });
  });

  it('every command the list offers from a file can be run', async () => {
    // CommandProvider reads the real home folder, which vitest points at a throwaway one.
    const home = path.join(os.homedir(), '.claude');
    write(path.join(home, 'commands', 'own-parity.md'), 'x');
    write(path.join(home, 'plugins', 'marketplaces', 'm', 'plugins', 'par', 'commands', 'p.md'), 'x');
    install(home, 'par');
    // In the marketplace's catalogue but never installed.
    write(path.join(home, 'plugins', 'marketplaces', 'm', 'plugins', 'never', 'commands', 'n.md'), 'x');
    projectCommand('proj-parity', 'x');
    const listed = (await new CommandProvider(async () => [], () => project).getCommands()).filter((c) => c.source === 'filesystem');
    expect(listed.map((c) => c.name)).toEqual(expect.arrayContaining(['/own-parity', '/par:p', '/proj-parity']));
    expect(listed.map((c) => c.name)).not.toContain('/never:n');
    for (const c of listed) await expect(loadInvocation(none(), c.name.slice(1), { cwd: project })).resolves.toBeTruthy();
    fs.rmSync(path.join(home, 'commands', 'own-parity.md'));
    fs.rmSync(path.join(home, 'plugins', 'marketplaces', 'm'), { recursive: true });
    fs.rmSync(path.join(home, 'plugins', 'installed_plugins.json'));
    fs.rmSync(path.join(home, 'settings.json'));
  });
});

describe('what a command file may ask for', () => {
  it('fills $ARGUMENTS with what follows the name, taken literally', async () => {
    projectCommand('fix', 'Fix issue $ARGUMENTS. Again: $ARGUMENTS');
    expect((await load('fix', '$& 42')).body).toBe('Fix issue $& 42. Again: $& 42');
    expect((await load('fix')).body).toBe('Fix issue . Again: ');
  });

  it.each([
    ['inline', 'Status:\n!`git status`'],
    ['mid-line', 'Branch is !`git branch --show-current` now'],
    ['fenced', 'Run:\n```!\nrm -rf x\n```'],
  ])('refuses a file with shell lines Claude Code would run by itself (%s)', async (_kind, text) => {
    projectCommand('sh', text);
    await expect(load('sh')).rejects.toMatchObject({ name: 'CommandNeedsClaudeCode' });
  });

  it('keeps ordinary code and exclamation marks', async () => {
    projectCommand('ok', 'Say "Done!" then run `git status` yourself.\n```sh\nls\n```');
    expect((await load('ok')).body).toContain('git status');
  });

  // Windows and root ignore the mode bits, so the read would succeed.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('names the file it could not read, and does not fall back to another', async () => {
    globalCommand('x', 'GLOBAL');
    const file = projectCommand('x', 'PROJECT');
    fs.chmodSync(file, 0);
    await expect(load('x')).rejects.toMatchObject({ name: 'CommandUnreadable', file, code: 'EACCES' });
  });
});

describe('a YouCoded-engine chat', () => {
  async function chat() {
    const seen: any[] = [];
    const model = scriptedModel([stream(...textChunks('a', 'ok'), finishChunk('stop'))], seen);
    host = new NativeSessionHost(new SessionStore(new NativeHome(path.join(root, 'home'))), async () => model as unknown as MockLanguageModelV4,
      async () => ({ contextLength: null, totalSlots: null }), async () => null, async () => null);
    await host.create({ sessionId: 's', cwd: project, binding: { providerId: 'openrouter', modelId: 'm' } });
    const events: any[] = [];
    const done = new Promise<void>((resolve) => host!.on('transcript-event', (e: any) => { events.push(e); if (e.type === 'turn-complete') resolve(); }));
    return { seen, events, done };
  }

  it('runs a command file from the drawer\'s list as a skill card that shows what was typed', async () => {
    const file = projectCommand('fix-issue', '---\ndescription: Fix one\n---\nFix issue number $ARGUMENTS.');
    const { seen, events, done } = await chat();
    expect(await host!.invokeSkill('s', 'fix-issue', '42')).toEqual({ ok: true });
    await done;
    const card = events.find((e) => e.type === 'skill-invoked');
    expect(card.data).toMatchObject({ skillId: 'fix-issue', args: '42', skillPath: file });
    expect(JSON.stringify(seen[0])).toContain('Fix issue number 42.');
    // A resumed chat is told the same thing.
    expect(rebuildHistory([card])[0].content).toContain('Fix issue number 42.');
  });

  it('answers a Claude-Code-only command with its own marker, and sends the model nothing', async () => {
    projectCommand('sh', '!`git status`');
    const { seen } = await chat();
    expect(await host!.invokeSkill('s', 'sh')).toEqual({ ok: false, reason: 'not-a-skill', detail: 'claude-code-only' });
    expect(seen).toEqual([]);
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('answers an unreadable command file with the file and the real error', async () => {
    const file = projectCommand('x', 'X');
    fs.chmodSync(file, 0);
    await chat();
    expect(await host!.invokeSkill('s', 'x')).toEqual({ ok: false, reason: 'unreadable', file, detail: 'EACCES' });
  });

  it('runs a skill written after the chat started', async () => {
    const { done } = await chat();
    write(path.join(project, '.claude', 'skills', 'brand-new', 'SKILL.md'), 'NEW SKILL');
    expect(await host!.invokeSkill('s', 'brand-new')).toEqual({ ok: true });
    await done;
  });
});

describe('the assistant\'s own Skill tool', () => {
  const ctx = { sessionId: 's', cwd: '/tmp', signal: new AbortController().signal, readRegistry: new Map(), todos: [] } as any;

  it('finds a skill written after the chat started', async () => {
    const tool = createSkillTool(createSkillCatalog(undefined, project));
    write(path.join(project, '.claude', 'skills', 'made-mid-chat', 'SKILL.md'), 'MID CHAT');
    const res = await tool.execute({ skill: 'made-mid-chat' }, ctx);
    expect(res.text).toContain('MID CHAT');
    expect(res.isError).toBeFalsy();
  });

  it('looks again through whatever found the skills the first time, and only on a miss', async () => {
    const dir = path.dirname(write(path.join(root, 'late', 'SKILL.md'), 'LATE'));
    let looks = 0;
    const catalog = createSkillCatalog([skillEntry('early', dir)], undefined, async () => { looks++; return [skillEntry('late', dir)]; });
    const tool = createSkillTool(catalog);
    await tool.execute({ skill: 'early' }, ctx);
    expect(looks).toBe(0);
    expect((await tool.execute({ skill: 'late' }, ctx)).text).toContain('LATE');
    const miss = await tool.execute({ skill: 'nope' }, ctx);
    expect(miss.isError).toBe(true);
    expect(miss.text).toContain('late');
  });
});
