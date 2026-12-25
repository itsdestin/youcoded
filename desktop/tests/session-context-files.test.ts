// What a Claude Code chat lists from `.claude` folders (card #255): commands, rules-folder files and helpers on the
// right side, one row per name, and one entry per skill name.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs'; import * as os from 'os'; import * as path from 'path';
import { collectClaudeContextFiles } from '../src/main/session-context-files';
import { buildClaudeCodeContext, locateContextFile } from '../src/main/claude-code-context';

let tmp: string; let home: string; let work: string;
const env = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };

function put(root: string, rel: string, body = '') {
  const file = path.join(root, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, body);
  return file;
}
beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yc-files-')));
  home = path.join(tmp, 'home'); work = path.join(tmp, 'work');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(path.join(work, '.git'), { recursive: true });
  process.env.HOME = home; process.env.USERPROFILE = home;
});
afterEach(() => {
  process.env.HOME = env.HOME; process.env.USERPROFILE = env.USERPROFILE;
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
});

describe('commands, rules folders and helpers', () => {
  it('lists each under the side its folder is on', async () => {
    put(home, '.claude/commands/standup.md', '---\ndescription: Morning summary\n---\nbody');
    put(home, '.claude/rules/writing.md', 'Short sentences.');
    put(home, '.claude/agents/proof.md', '---\nname: proofreader\ndescription: Reads drafts\n---\nbody');
    put(work, '.claude/commands/ship.md', 'body');
    put(work, '.claude/rules/api/routes.md', '---\npaths:\n  - "src/api/**"\n---\nbody');
    put(work, '.claude/agents/tester.md', 'body');
    const got = await collectClaudeContextFiles(work, new Set());
    const rows = (list: any[] | undefined) => list?.map((f) => [f.scope, f.name, f.description ?? f.when]);
    expect(rows(got.commandFiles)).toEqual([['global', 'standup', 'Morning summary'], ['project', 'ship', undefined]]);
    expect(rows(got.ruleFiles)).toEqual([['global', 'writing.md', undefined], ['project', 'api/routes.md', 'src/api/**']]);
    expect(rows(got.helperFiles)).toEqual([['project', 'tester', undefined], ['global', 'proofreader', 'Reads drafts']]);
  });

  it('lists a name once, as the file that actually runs', async () => {
    put(home, '.claude/commands/go.md'); put(work, '.claude/commands/go.md');
    put(home, '.claude/agents/bot.md'); const projectBot = put(work, '.claude/agents/bot.md');
    put(home, '.claude/commands/notes.md');
    const got = await collectClaudeContextFiles(work, new Set(['notes']));
    // Your own command runs over the project's; the project's helper over your own; a skill over a command.
    expect(got.commandFiles?.map((f) => [f.scope, f.name])).toEqual([['global', 'go']]);
    expect(got.helperFiles?.map((f) => f.path)).toEqual([projectBot]);
  });

  it('a chat in the home folder lists nothing twice, and an empty setup adds no keys', async () => {
    expect(await collectClaudeContextFiles(work, new Set())).toEqual({});
    put(home, '.claude/commands/a.md');
    expect((await collectClaudeContextFiles(home, new Set())).commandFiles?.map((f) => f.scope)).toEqual(['global']);
  });
});

describe('a skill name used twice', () => {
  const skill = (root: string, name: string) => put(root, `.claude/skills/${name}/SKILL.md`, `---\nname: ${name}\n---\n`);
  const sessions = { getSession: () => ({ cwd: work }) };

  it('shows once and opens the file that runs', () => {
    const mine = skill(home, 'notes'); skill(work, 'notes');
    put(home, '.claude/plugins/youcoded-x/plugin.json', '{}');
    put(home, '.claude/plugins/youcoded-x/skills/theme/SKILL.md');
    const theirs = skill(work, 'theme');
    const listed = buildClaudeCodeContext(work, null).skills!.map((s) => [s.id, s.scope]);
    // Your own skill runs over the project's; the project's over an installed one listed by the same name.
    expect(listed.filter(([id]) => id === 'notes')).toEqual([['notes', 'global']]);
    expect(listed.filter(([id]) => id === 'theme')).toEqual([['theme', 'project']]);
    expect(locateContextFile(sessions, 's', 'skill', 'notes')).toEqual({ path: mine });
    expect(locateContextFile(sessions, 's', 'skill', 'theme')).toEqual({ path: theirs });
  });
});
