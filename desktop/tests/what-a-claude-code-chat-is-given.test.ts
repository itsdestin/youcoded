// What the app tells a person about a Claude Code chat, and which installed plugins it hands to Claude Code.
// Rule held here: say what we know (the files and skills on this machine), leave out what we don't
// (Claude Code's own system prompt, tool list and trimming), and never let the second look like the first.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

const scanSkills = vi.hoisted(() => vi.fn(() => [] as any[]));
const scanProjectSkills = vi.hoisted(() => vi.fn(() => [] as any[]));
vi.mock('../src/main/skill-scanner', () => ({ scanSkills, scanProjectSkills }));

import { buildClaudeCodeContext, readWholeContextFile } from '../src/main/claude-code-context';

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-cc-ctx-'));
  fs.mkdirSync(path.join(dir, '.git'));
  scanSkills.mockReturnValue([]);
  scanProjectSkills.mockReturnValue([]);
});
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 }); vi.clearAllMocks(); });

describe('the context popup for a Claude Code chat', () => {
  it('claims only what the app knows: instruction files and skills, never a prompt, tool list or window size', () => {
    fs.writeFileSync(path.join(dir, 'CLAUDE.md'), '# Rules');
    scanSkills.mockReturnValue([{ id: 'a:one', displayName: 'one', description: 'first' }]);
    scanProjectSkills.mockReturnValue([{ id: 'proj', displayName: 'proj', description: 'local', source: 'project' }]);
    const ctx = buildClaudeCodeContext(dir, 'claude-sonnet-4-6');
    expect(ctx.assembledBy).toBe('claude-code');
    expect([ctx.systemPrompt, ctx.systemPromptSections, ctx.contextWindowTokens]).toEqual([null, null, null]);
    // null, NOT []: an empty list would read as "this assistant has no tools", which is false.
    expect(ctx.tools).toBeNull();
    expect(ctx.droppedMcpServers).toEqual([]);
    expect(ctx.skillsOffered).toBe(true);
    // False means "the app did not shorten it", the only thing it can know.
    expect(ctx.projectInstructions).toMatchObject({ path: path.join(dir, 'CLAUDE.md'), truncated: false });
    // WHY scope: the popup's Global and Project tabs sort on it; without it everything lands on Global and nothing fails.
    expect(ctx.skills?.map((s) => [s.id, s.scope])).toEqual([['a:one', 'global'], ['proj', 'project']]);
    expect(ctx.modelLabel).toBe('claude-sonnet-4-6');
  });

  it('opens an instruction file whole, and refuses each missing thing by its own name', () => {
    const body = `# Rules\n${'x'.repeat(4000)}`;
    const sessions = { getSession: () => ({ cwd: dir }) };
    const missing = readWholeContextFile(sessions, 's1', 'project');
    fs.writeFileSync(path.join(dir, 'CLAUDE.md'), body);
    // text and full are the same string, so the popup shows no "cut" comparison for a file nobody trimmed.
    expect(readWholeContextFile(sessions, 's1', 'project')).toMatchObject({ text: body, full: body, truncated: false });
    const noChat = readWholeContextFile({ getSession: () => undefined }, 's1', 'project');
    const noSkill = readWholeContextFile(sessions, 's1', 'skill', 'no-such');
    expect(missing).toEqual({ error: 'not-found' });
    expect(noChat).toEqual({ error: 'not-live' });
    expect(noSkill).toEqual({ error: 'not-found' });
  });
});

describe('which installed plugins are handed to Claude Code', () => {
  let home: string;
  let origHome: string | undefined;
  const w = (p: string, s: string) => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, s); };
  const cacheDir = () => path.join(home, '.claude', 'plugins');
  const pluginsDir = () => path.join(cacheDir(), 'marketplaces', 'youcoded', 'plugins');
  beforeEach(() => {
    home = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-registry-listing-'));
    origHome = process.env.HOME;
    // WHY resetModules: the registry reads the home folder once, at import, so each test needs a fresh import.
    process.env.HOME = home; process.env.USERPROFILE = home; vi.resetModules();
  });
  afterEach(() => {
    process.env.HOME = origHome; delete process.env.USERPROFILE;
    fs.rmSync(home, { recursive: true, force: true });
  });

  it('lists real plugins in either manifest layout and skips leftovers of a killed upgrade and non-plugins', async () => {
    const { listInstalledPluginDirs } = await import('../src/main/claude-code-registry');
    const manifest = (name: string) => JSON.stringify({ name, version: '1.0.0' });
    w(path.join(pluginsDir(), 'real-plugin', 'plugin.json'), manifest('real-plugin'));
    w(path.join(pluginsDir(), 'nested-manifest', '.claude-plugin', 'plugin.json'), manifest('nested-manifest'));
    // WHY: a killed mid-swap upgrade leaves full copies, manifest included; listing them registers duplicate hooks.
    w(path.join(pluginsDir(), '.upgrade-real-plugin-4242', 'plugin.json'), manifest('real-plugin'));
    w(path.join(pluginsDir(), '.old-real-plugin-4242', 'plugin.json'), manifest('real-plugin'));
    fs.mkdirSync(path.join(pluginsDir(), 'not-a-plugin'), { recursive: true });
    // The top-level clone counts; the registry files and the marketplaces tree itself are never plugins.
    w(path.join(cacheDir(), 'youcoded-core', 'plugin.json'), manifest('youcoded-core'));
    w(path.join(cacheDir(), 'installed_plugins.json'), '{}');
    fs.mkdirSync(path.join(cacheDir(), 'stray-folder'), { recursive: true });
    w(path.join(cacheDir(), 'marketplaces', 'plugin.json'), manifest('marketplaces'));
    expect(listInstalledPluginDirs().sort()).toEqual([
      path.join(cacheDir(), 'youcoded-core'),
      path.join(pluginsDir(), 'nested-manifest'),
      path.join(pluginsDir(), 'real-plugin'),
    ].sort());
  });
});
