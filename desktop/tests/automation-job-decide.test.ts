// An automation's permission list, asked the way a running assistant asks: (tool, subject).
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { buildJobDecide } from '../src/main/automations/job-decide';
import type { AutomationTool } from '../src/shared/automation-types';

let root: string;
let home: string;
let work: string;

beforeEach(() => {
  // realpath: on macOS the temp folder is itself a link, and the code under test compares real locations.
  root = realpathSync(mkdtempSync(path.join(tmpdir(), 'job-decide-')));
  home = path.join(root, 'home');
  work = path.join(root, 'work');
  mkdirSync(path.join(home, 'Downloads'), { recursive: true });
  mkdirSync(path.join(home, 'Secret'), { recursive: true });
  mkdirSync(work, { recursive: true });
  writeFileSync(path.join(home, 'Secret', 'tax.pdf'), 'x');
});
afterEach(() => { rmSync(root, { recursive: true, force: true, maxRetries: 5 }); });

const tool = (over: Partial<AutomationTool>): AutomationTool => ({ id: 't', label: 'x', source: 'Your computer', mode: 'allow', ...over });
const decideWith = (tools: AutomationTool[], unlisted = { sites: 'never' as const, commands: 'never' as const }) =>
  buildJobDecide({ rules: () => ({ tools, unlisted, links: [{ kind: 'page', id: 'p1', name: 'P' }] }), workDir: work, home });

describe('an automation run asking before each step', () => {
  it('reads inside an allowed folder, and is refused a change there without a change permission', async () => {
    const decide = decideWith([tool({ kind: 'folder', exact: '~/Downloads' })]);
    expect((await decide('Read', path.join(home, 'Downloads', 'a.txt'))).action).toBe('allow');
    expect((await decide('Glob', path.join(home, 'Downloads'))).action).toBe('allow');
    const refused = await decide('Write', path.join(home, 'Downloads', 'new.txt'));
    expect(refused.action).toBe('deny');
    expect(refused.message).toMatch(/not allowed/);
  });

  it('a link inside an allowed folder does not reach what it points to', async (ctx) => {
    try { symlinkSync(path.join(home, 'Secret'), path.join(home, 'Downloads', 'shortcut'), 'dir'); }
    catch { ctx.skip(); return; } // Windows without the right to make links
    const decide = decideWith([tool({ kind: 'folder', exact: '~/Downloads' })]);
    expect((await decide('Read', path.join(home, 'Downloads', 'shortcut', 'tax.pdf'))).action).toBe('deny');
  });

  it('a link to a file that does not exist yet is judged by where it leads', async (ctx) => {
    try { symlinkSync(path.join(home, 'Secret', 'new.txt'), path.join(home, 'Downloads', 'later.txt')); }
    catch { ctx.skip(); return; }
    const decide = decideWith([tool({ kind: 'folder', exact: '~/Downloads', change: true })]);
    expect((await decide('Write', path.join(home, 'Downloads', 'later.txt'))).action).toBe('deny');
  });

  it('follows a relative dangling link from where its folder really is', async (ctx) => {
    try {
      mkdirSync(path.join(home, 'Secret', 'deep'), { recursive: true });
      symlinkSync(path.join(home, 'Secret', 'deep'), path.join(home, 'Downloads', 'in'));
      symlinkSync('../new.txt', path.join(home, 'Secret', 'deep', 'later.txt'));
    } catch { ctx.skip(); return; }
    const decide = decideWith([tool({ kind: 'folder', exact: '~/Downloads', change: true })]);
    expect((await decide('Write', path.join(home, 'Downloads', 'in', 'later.txt'))).action).toBe('deny');
  });

  it('always lets the run use its own work folder, by a path written from inside it', async () => {
    const decide = decideWith([]);
    expect((await decide('Write', 'notes.md')).action).toBe('allow');
    expect((await decide('Read', path.join(work, 'notes.md'))).action).toBe('allow');
    expect((await decide('Write', path.join('..', 'home', 'Secret', 'x'))).action).toBe('deny');
  });

  it('asks for a step set to Asks first and names the permission it falls under', async () => {
    const decide = decideWith([tool({ id: 'send', kind: 'command', exact: 'mail -s hi sam', mode: 'ask' }), tool({ id: 'dl', kind: 'folder', exact: '~/Downloads', change: true, mode: 'ask' })]);
    // Two steps checked at the same moment: each answer carries its own permission.
    const [a, b] = await Promise.all([decide('Bash', 'mail -s hi sam'), decide('Write', path.join(home, 'Downloads', 'x.txt'))]);
    expect([a.action, a.toolId, b.action, b.toolId]).toEqual(['ask', 'send', 'ask', 'dl']);
  });

  it('reads "~" as the home folder, so it is never mistaken for a file in the work folder', async () => {
    const decide = decideWith([tool({ kind: 'folder', exact: '~/Downloads' })]);
    expect((await decide('Read', '~/Secret/tax.pdf')).action).toBe('deny');
    expect((await decide('Read', '~/Downloads/a.txt')).action).toBe('allow');
    expect((await decide('Read', '~root/.ssh/id_rsa')).action).toBe('deny');
  });

  it('an allowed folder that is itself a link still covers its files', async (ctx) => {
    const real = path.join(root, 'elsewhere');
    mkdirSync(real);
    writeFileSync(path.join(real, 'a.txt'), 'x');
    try { symlinkSync(real, path.join(home, 'Linked'), 'dir'); } catch { ctx.skip(); return; }
    const decide = decideWith([tool({ kind: 'folder', exact: '~/Linked' })]);
    expect((await decide('Read', path.join(home, 'Linked', 'a.txt'))).action).toBe('allow');
  });

  it('checks a website by its site, and a page by the link to it', async () => {
    const decide = decideWith([tool({ kind: 'site', exact: 'bestbuy.com' }), tool({ kind: 'page-read' })]);
    expect((await decide('WebFetch', 'bestbuy.com')).action).toBe('allow');
    expect((await decide('WebFetch', 'evil.net')).action).toBe('deny');
    expect((await decide('mcp__youcoded-pages__ReadPageData', 'p1')).action).toBe('allow');
    expect((await decide('mcp__youcoded-pages__UpdatePageData', 'p1')).action).toBe('deny');
    expect((await decide('ReadPageData', 'other')).action).toBe('deny');
  });

  it('refuses a tool no permission can cover, and allows the run its own to-do list', async () => {
    const decide = decideWith([], { sites: 'ask', commands: 'ask' } as never);
    expect((await decide('WebSearch', 'anything')).action).toBe('deny');
    expect((await decide('AskUserQuestion', undefined)).action).toBe('deny');
    expect((await decide('TodoWrite', undefined)).action).toBe('allow');
  });

  it('refuses everything once the automation is gone', async () => {
    const decide = buildJobDecide({ rules: () => undefined, workDir: work, home });
    expect((await decide('TodoWrite', undefined)).action).toBe('deny');
  });
});
