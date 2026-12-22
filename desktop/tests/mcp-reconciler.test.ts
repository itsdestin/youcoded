import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { readClaudeJsonFrom, projectToClaudeJson, applyManifestEntries, platformMatches, expandTokens, type McpManifestEntry } from '../src/main/mcp-reconciler';

// A present but unreadable ~/.claude.json must read as `null` (abort), never `{}`: reconcileMcp would then replace
// the whole file. Temp dirs only, never a real home.
describe('readClaudeJsonFrom', () => {
  let tmpDir: string;

  async function withTmpDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'youcoded-mcp-reconciler-test-'));
    try {
      return await fn(tmpDir);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }

  it('reads an absent file as {} — not an error', async () => {
    await withTmpDir(async (dir) => {
      const filePath = path.join(dir, 'does-not-exist.json');
      expect(await readClaudeJsonFrom(filePath)).toEqual({});
    });
  });

  it('reads a present, valid file normally', async () => {
    await withTmpDir(async (dir) => {
      const filePath = path.join(dir, 'claude.json');
      fs.writeFileSync(filePath, JSON.stringify({ someKey: 'value', mcpServers: {} }));
      expect(await readClaudeJsonFrom(filePath)).toEqual({ someKey: 'value', mcpServers: {} });
    });
  });

    // Exists but unparseable is null, unlike absent.
  it('reports present-but-unreadable as null, never as {}', async () => {
    await withTmpDir(async (dir) => {
      const filePath = path.join(dir, 'claude.json');
      fs.writeFileSync(filePath, '{ this is not valid json, mid-write ');
      expect(await readClaudeJsonFrom(filePath)).toBeNull();
    });
  });

  it('does not confuse a valid-but-empty file with an unreadable one', async () => {
    await withTmpDir(async (dir) => {
      const filePath = path.join(dir, 'claude.json');
      fs.writeFileSync(filePath, '{}');
      expect(await readClaudeJsonFrom(filePath)).toEqual({});
    });
  });
});

// Ownership is a TOP-LEVEL `_youcodedOwnedMcpServers` array: Claude Code tolerates unknown top-level keys, but an
// unknown key inside an mcpServers entry might break MCP loading. projectToClaudeJson returns
// `{ claudeJson, skippedCollisions }`.

describe('projection into ~/.claude.json', () => {
  it('writes an enabled registry server into mcpServers', async () => {
    const out = projectToClaudeJson({}, [
      { id: 'gmail', label: 'Gmail', enabled: true, transport: { type: 'stdio', command: 'npx', args: ['gmail-mcp'] }, origin: { kind: 'user' }, missingSecrets: [] } as any,
    ]);
    expect(out.claudeJson.mcpServers!.gmail).toMatchObject({ type: 'stdio', command: 'npx' });
    expect(out.claudeJson._youcodedOwnedMcpServers).toEqual(['gmail']);
    expect(out.skippedCollisions).toEqual([]);
  });

  it('NEVER modifies an entry it does not own', async () => {
    const existing = { mcpServers: { handwritten: { type: 'stdio', command: 'my-thing' } } };
    const out = projectToClaudeJson(existing, []);
    expect(out.claudeJson.mcpServers!.handwritten).toEqual({ type: 'stdio', command: 'my-thing' });
  });

  it('removes an owned entry that left the registry', async () => {
    const existing = {
      mcpServers: { gone: { type: 'stdio', command: 'x' } },
      _youcodedOwnedMcpServers: ['gone'],
    };
    const out = projectToClaudeJson(existing, []);
    expect(out.claudeJson.mcpServers!.gone).toBeUndefined();
  });

  it('does not project a server with missing secrets', async () => {
    const out = projectToClaudeJson({}, [
      { id: 'gmail', label: 'Gmail', enabled: true, transport: { type: 'stdio', command: 'npx' }, origin: { kind: 'user' }, missingSecrets: ['GMAIL_TOKEN'] } as any,
    ]);
    expect(out.claudeJson.mcpServers!.gmail).toBeUndefined();
    expect(out.claudeJson._youcodedOwnedMcpServers ?? []).not.toContain('gmail');
  });

    // The pure function's own contract: a disabled entry is never projected, even from an unfiltered list.
  it('does not project a disabled registry server', async () => {
    const out = projectToClaudeJson({}, [
      { id: 'gmail', label: 'Gmail', enabled: false, transport: { type: 'stdio', command: 'npx' }, origin: { kind: 'user' }, missingSecrets: [] } as any,
    ]);
    expect(out.claudeJson.mcpServers!.gmail).toBeUndefined();
    expect(out.claudeJson._youcodedOwnedMcpServers ?? []).not.toContain('gmail');
  });

    // Hand edits around the owned-id list: unrelated keys survive, a stale id neither crashes nor resurrects.
  it('survives a user hand-editing the file around the owned-id list', async () => {
    const existing = {
      mcpServers: {}, // user deleted the 'gmail' entry by hand
      _youcodedOwnedMcpServers: ['gmail'], // stale record left behind
      someUserSetting: 'kept',
      numStartups: 42,
    };
    // 'gmail' isn't in this run's registry either (disabled, removed, or
    // simply never resolved) — nothing should try to recreate it.
    const out = projectToClaudeJson(existing, []);
    expect(out.claudeJson.mcpServers).toEqual({});
    expect(out.claudeJson.mcpServers!.gmail).toBeUndefined();
    expect(out.claudeJson.someUserSetting).toBe('kept');
    expect(out.claudeJson.numStartups).toBe(42);
  });

    // Ids have no namespace prefix, so a registry entry can equal a hand-added `claude mcp add` one, which must never be
    // overwritten.
  it('does NOT overwrite a hand-written entry sharing a registry server id (CRITICAL)', async () => {
    const handwritten = { type: 'stdio', command: 'my-hand-configured-gmail', args: ['--special-flag'] };
    const existing = {
      mcpServers: { gmail: { ...handwritten } },
      // No _youcodedOwnedMcpServers at all — YouCoded has never owned 'gmail'.
    };
    const out = projectToClaudeJson(existing, [
      { id: 'gmail', label: 'Gmail', enabled: true, transport: { type: 'stdio', command: 'npx', args: ['gmail-mcp'] }, origin: { kind: 'user' }, missingSecrets: [] } as any,
    ]);
    // Byte-for-byte survival of the user's original entry.
    expect(out.claudeJson.mcpServers!.gmail).toEqual(handwritten);
    // The collision must be reported, not silently dropped.
    expect(out.skippedCollisions).toEqual(['gmail']);
    // Skipped ids are never claimed as owned.
    expect(out.claudeJson._youcodedOwnedMcpServers ?? []).not.toContain('gmail');
  });

    // The collision guard must not block updates to entries YouCoded already owns.
  it('still updates an entry YouCoded already owns (id in previouslyOwned)', async () => {
    const existing = {
      mcpServers: { gmail: { type: 'stdio', command: 'old-npx-path' } },
      _youcodedOwnedMcpServers: ['gmail'],
    };
    const out = projectToClaudeJson(existing, [
      { id: 'gmail', label: 'Gmail', enabled: true, transport: { type: 'stdio', command: 'npx', args: ['gmail-mcp'] }, origin: { kind: 'user' }, missingSecrets: [] } as any,
    ]);
    expect(out.claudeJson.mcpServers!.gmail).toMatchObject({ type: 'stdio', command: 'npx' });
    expect(out.claudeJson._youcodedOwnedMcpServers).toEqual(['gmail']);
    expect(out.skippedCollisions).toEqual([]);
  });

    // A manifest-scanned entry written earlier in the same pass is protected too.
  it('does not overwrite a manifest-scanned entry sharing a registry server id', async () => {
    const manifestWritten = { type: 'stdio', command: 'plugin-bundled-gmail' };
    const existing = {
      mcpServers: { gmail: { ...manifestWritten } },
    };
    const out = projectToClaudeJson(existing, [
      { id: 'gmail', label: 'Gmail', enabled: true, transport: { type: 'stdio', command: 'npx' }, origin: { kind: 'user' }, missingSecrets: [] } as any,
    ]);
    expect(out.claudeJson.mcpServers!.gmail).toEqual(manifestWritten);
    expect(out.skippedCollisions).toEqual(['gmail']);
  });

    // `{ ...'string' }` yields '0', '1' keys instead of throwing, so a non-object mcpServers counts as absent.
  it('treats a non-object mcpServers the same as absent', async () => {
    const existing = { mcpServers: 'not-an-object' as unknown as Record<string, unknown> };
    const out = projectToClaudeJson(existing, [
      { id: 'gmail', label: 'Gmail', enabled: true, transport: { type: 'stdio', command: 'npx' }, origin: { kind: 'user' }, missingSecrets: [] } as any,
    ]);
    // No numeric-indexed garbage keys ('0', '1', ...) from spreading a string.
    expect(Object.keys(out.claudeJson.mcpServers!)).toEqual(['gmail']);
    expect(out.claudeJson.mcpServers!.gmail).toMatchObject({ type: 'stdio', command: 'npx' });
  });

    // Same for a non-array owned-id list: a string must not be treated as owned ids.
  it('treats a non-array _youcodedOwnedMcpServers the same as absent', async () => {
    const existing = {
      mcpServers: { gmail: { type: 'stdio', command: 'my-thing' } },
      _youcodedOwnedMcpServers: 'gmail' as unknown as string[],
    };
    const out = projectToClaudeJson(existing, [
      { id: 'gmail', label: 'Gmail', enabled: true, transport: { type: 'stdio', command: 'npx' }, origin: { kind: 'user' }, missingSecrets: [] } as any,
    ]);
    // Treated as "not previously owned" -> 'gmail' collides and is skipped,
    // exactly as it would be with _youcodedOwnedMcpServers entirely absent.
    expect(out.claudeJson.mcpServers!.gmail).toEqual({ type: 'stdio', command: 'my-thing' });
    expect(out.skippedCollisions).toEqual(['gmail']);
  });
});

// Real published manifests use `${PACKAGE_DIR}` and a `platforms` list of Node names: both must be honoured.
// The literal placeholder, spelled so no linter mistakes it for a template.
const PKG = '$' + '{PACKAGE_DIR}';
describe('plugin manifest scan (applyManifestEntries)', () => {
  const spotify: McpManifestEntry = {
    name: 'spotify-services', auto: true, platforms: ['darwin', 'win32'],
    command: 'bash', args: [`${PKG}/mcp-servers/spotify-services/launcher.sh`], env: {},
  };
  const gmessages: McpManifestEntry = {
    name: 'gmessages', auto: true, platforms: ['darwin', 'linux', 'win32'],
    command: `${PKG}/mcp-servers/gmessages/gmessages`, args: [], env: {},
  };
  const root = '/home/u/.claude/plugins/marketplaces/youcoded/plugins/p';

  it('expands the PACKAGE_DIR placeholder to the plugin directory, like {{plugin_root}}', async () => {
    const servers: Record<string, unknown> = {};
    const r = applyManifestEntries(servers, [{ entries: [gmessages], pluginRoot: root }], { platform: 'linux', isWindows: false });
    expect(r.added).toBe(1);
    expect(servers.gmessages).toEqual({ type: 'stdio', command: `${root}/mcp-servers/gmessages/gmessages`, args: [], env: {} });
    expect(expandTokens(`{{plugin_root}}/a ${PKG}/b`, '/r')).toBe('/r/a /r/b');
  });

  it('never reads a $ in the real path as a replacement pattern', async () => {
    expect(expandTokens(`${PKG}/x`, '/tmp/$&odd')).toBe('/tmp/$&odd/x');
  });

  it('honours a platforms list written in Node names', async () => {
    const servers: Record<string, unknown> = {};
    const onLinux = applyManifestEntries(servers, [{ entries: [spotify], pluginRoot: root }], { platform: 'linux', isWindows: false });
    expect(onLinux).toMatchObject({ added: 0, skippedPlatform: 1 });
    expect(servers['spotify-services']).toBeUndefined();

    const onMac = applyManifestEntries(servers, [{ entries: [spotify], pluginRoot: root }], { platform: 'macos', isWindows: false });
    expect(onMac.added).toBe(1);
    expect((servers['spotify-services'] as { args: string[] }).args).toEqual([`${root}/mcp-servers/spotify-services/launcher.sh`]);
  });

  it('keeps the single platform field working, in either vocabulary', async () => {
    expect(platformMatches({ platform: 'linux' }, 'linux')).toBe(true);
    expect(platformMatches({ platform: 'macos' }, 'linux')).toBe(false);
    expect(platformMatches({}, 'windows')).toBe(true);
    expect(platformMatches({ platforms: ['all'] }, 'windows')).toBe(true);
    // An empty list falls back to the single field rather than hiding the server.
    expect(platformMatches({ platforms: [], platform: 'windows' }, 'windows')).toBe(true);
  });

  it('leaves an existing entry alone, even one holding the literal placeholder', async () => {
    const stale = { type: 'stdio', command: `${PKG}/mcp-servers/gmessages/gmessages`, args: [], env: {} };
    const servers: Record<string, unknown> = { gmessages: { ...stale } };
    const r = applyManifestEntries(servers, [{ entries: [gmessages], pluginRoot: root }], { platform: 'linux', isWindows: false });
    expect(r).toMatchObject({ added: 0, changed: false });
    expect(servers.gmessages).toEqual(stale);
  });
});
