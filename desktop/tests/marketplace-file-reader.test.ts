// Pins marketplace-file-reader: local-first lookup (depth-limited glob) then remote GitHub URL fallback, so the skill viewer never shows the wrong file or hangs.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

let tmp: string;
let pluginsDir: string;

vi.mock('../src/main/claude-code-registry', () => ({
  get YOUCODED_PLUGINS_DIR() { return (globalThis as any).__pluginsDir; },
}));

async function load() {
  vi.resetModules();
  return await import('../src/main/marketplace-file-reader');
}

function write(p: string, c: string) {
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, c);
}

describe('readComponent', () => {
  const origHome = process.env.HOME;
  const origProfile = process.env.USERPROFILE;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mfr-'));
    // WHY USERPROFILE too: os.homedir() reads USERPROFILE on Windows, not HOME, so the
    // legacy ~/.claude/plugins lookup pointed at the runner's real home there.
    process.env.HOME = tmp;
    process.env.USERPROFILE = tmp;
    pluginsDir = path.join(tmp, 'ycplugins');
    fs.mkdirSync(pluginsDir, { recursive: true });
    (globalThis as any).__pluginsDir = pluginsDir;
  });
  afterEach(() => {
    // WHY: HOME is often unset on Windows; assigning undefined would store the string "undefined".
    if (origHome === undefined) delete process.env.HOME; else process.env.HOME = origHome;
    if (origProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = origProfile;
    vi.unstubAllGlobals();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('reads a flat skill from the marketplace plugin dir', async () => {
    write(path.join(pluginsDir, 'p', 'skills', 's', 'SKILL.md'), 'hello');
    const { readComponent } = await load();
    const r = await readComponent({ pluginId: 'p', kind: 'skill', name: 's' }, async () => []);
    expect(r.source).toBe('local');
    expect(r.content).toBe('hello');
  });

  it('maps command and agent kinds to commands/<n>.md and agents/<n>.md', async () => {
    write(path.join(pluginsDir, 'p', 'commands', 'c.md'), 'cmd');
    write(path.join(pluginsDir, 'p', 'agents', 'a.md'), 'agent');
    const { readComponent } = await load();
    expect((await readComponent({ pluginId: 'p', kind: 'command', name: 'c' }, async () => [])).content).toBe('cmd');
    expect((await readComponent({ pluginId: 'p', kind: 'agent', name: 'a' }, async () => [])).content).toBe('agent');
  });

  it('prefers the legacy top-level ~/.claude/plugins/<id> over the marketplace dir', async () => {
    write(path.join(tmp, '.claude', 'plugins', 'p', 'commands', 'c.md'), 'legacy');
    write(path.join(pluginsDir, 'p', 'commands', 'c.md'), 'market');
    const { readComponent } = await load();
    const r = await readComponent({ pluginId: 'p', kind: 'command', name: 'c' }, async () => []);
    expect(r.content).toBe('legacy');
  });

  it('finds layered files (core/skills/...) within depth 4', async () => {
    write(path.join(pluginsDir, 'p', 'core', 'skills', 's', 'SKILL.md'), 'layered');
    const { readComponent } = await load();
    const r = await readComponent({ pluginId: 'p', kind: 'skill', name: 's' }, async () => []);
    expect(r.content).toBe('layered');
  });

  it('skips dot-directories and node_modules when searching', async () => {
    write(path.join(pluginsDir, 'p', 'node_modules', 'x', 'commands', 'c.md'), 'nm');
    write(path.join(pluginsDir, 'p', '.git', 'commands', 'c.md'), 'git');
    const { readComponent } = await load();
    await expect(readComponent({ pluginId: 'p', kind: 'command', name: 'c' }, async () => []))
      .rejects.toThrow('Plugin not found in marketplace: p');
  });

  it('does not descend past the depth limit', async () => {
    write(path.join(pluginsDir, 'p', 'a', 'b', 'c', 'd', 'e', 'commands', 'c.md'), 'deep');
    const { readComponent } = await load();
    await expect(readComponent({ pluginId: 'p', kind: 'command', name: 'c' }, async () => []))
      .rejects.toThrow(/Plugin not found/);
  });

  it('throws when plugin is neither installed nor in the index', async () => {
    const { readComponent } = await load();
    await expect(readComponent({ pluginId: 'zz', kind: 'skill', name: 's' }, async () => []))
      .rejects.toThrow('Plugin not found in marketplace: zz');
  });

  it('falls back to remote for sourceType local, trying layered prefixes in order', async () => {
    const fetchMock = vi.fn(async (url: string) =>
      url.includes('/core/') ? { ok: true, text: async () => 'remote body' } : { ok: false, text: async () => '' });
    vi.stubGlobal('fetch', fetchMock);
    const { readComponent } = await load();
    const r = await readComponent({ pluginId: 'p', kind: 'skill', name: 's' },
      async () => [{ id: 'p', sourceType: 'local', sourceRef: 'plugins/p' } as any]);
    expect(r.source).toBe('remote');
    expect(r.content).toBe('remote body');
    expect(r.path).toMatch(/wecoded-marketplace\/[^/]+\/plugins\/p\/core\/skills\/s\/SKILL\.md$/);
    expect(fetchMock.mock.calls[0][0]).toMatch(/plugins\/p\/skills\/s\/SKILL\.md$/);
  });

  it('builds github URLs for git-subdir entries with branch and subdir', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, text: async () => 'x' }));
    vi.stubGlobal('fetch', fetchMock);
    const { readComponent } = await load();
    const r = await readComponent({ pluginId: 'p', kind: 'agent', name: 'a' },
      async () => [{ id: 'p', sourceType: 'git-subdir', sourceRef: 'https://github.com/o/r.git#dev', sourceSubdir: 'sub/' } as any]);
    expect(r.path).toBe('https://raw.githubusercontent.com/o/r/dev/sub/agents/a.md');
  });

  it('defaults branch to master for url entries', async () => {
    const fetchMock = vi.fn(async () => ({ ok: true, text: async () => 'x' }));
    vi.stubGlobal('fetch', fetchMock);
    const { readComponent } = await load();
    const r = await readComponent({ pluginId: 'p', kind: 'command', name: 'c' },
      async () => [{ id: 'p', sourceType: 'url', sourceRef: 'https://github.com/o/r' } as any]);
    expect(r.path).toBe('https://raw.githubusercontent.com/o/r/master/commands/c.md');
  });

  it('continues past fetch rejections and throws File not found when all fail', async () => {
    const fetchMock = vi.fn(async () => { throw new Error('net'); });
    vi.stubGlobal('fetch', fetchMock);
    const { readComponent } = await load();
    await expect(readComponent({ pluginId: 'p', kind: 'skill', name: 's' },
      async () => [{ id: 'p', sourceType: 'url', sourceRef: 'https://github.com/o/r' } as any]))
      .rejects.toThrow('File not found: skill "s" in p');
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it('does not fetch for a non-GitHub url or unknown sourceType', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const { readComponent } = await load();
    await expect(readComponent({ pluginId: 'p', kind: 'skill', name: 's' },
      async () => [{ id: 'p', sourceType: 'url', sourceRef: 'https://gitlab.com/o/r' } as any]))
      .rejects.toThrow(/File not found/);
    await expect(readComponent({ pluginId: 'p', kind: 'skill', name: 's' },
      async () => [{ id: 'p' } as any]))
      .rejects.toThrow(/File not found/);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
