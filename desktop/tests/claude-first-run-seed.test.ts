import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { seedClaudeFirstRun } from '../src/main/claude-first-run-seed';

// A brand-new person's machine has no ~/.claude.json (or only the app's own MCP entries); after the app's launch
// chores, Claude Code's first session must not open on its terminal-colour question. The test home is isolated by vitest.config.
const cfgPath = () => path.join(os.homedir(), '.claude.json');
const read = () => JSON.parse(fs.readFileSync(cfgPath(), 'utf8'));
// WHY (2026-12-19): the suite-wide sandbox HOME is shared by every test file in a run, and the last test
// below leaves ~/.claude.json at mode 0400. mcp-reconciler-concurrent-write (another worker, same HOME)
// then failed with EACCES writing that file, whenever the two overlapped (seen under load in verify --full).
// This file now owns a private home so its deletes and chmods can never reach another file's fixture.
let ownHome = '';
beforeEach(() => {
  ownHome = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-first-run-seed-'));
  vi.spyOn(os, 'homedir').mockReturnValue(ownHome);
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(ownHome, { recursive: true, force: true, maxRetries: 5 });
});

describe('first launch answers Claude Code\'s theme question for a new user', () => {
  it('on a machine with no Claude Code config, writes the answered-onboarding marks', async () => {
    expect(await seedClaudeFirstRun()).toBe('seeded');
    expect(read()).toEqual({ theme: 'dark', hasCompletedOnboarding: true });
  });

  it('keeps everything the app already put there (its MCP entries) beside the marks', async () => {
    fs.writeFileSync(cfgPath(), JSON.stringify({ mcpServers: { a: { command: 'x' } }, projects: { '/p': {} } }));
    expect(await seedClaudeFirstRun()).toBe('seeded');
    expect(read()).toEqual({ mcpServers: { a: { command: 'x' } }, projects: { '/p': {} }, theme: 'dark', hasCompletedOnboarding: true });
  });

  it('never overwrites a theme the person already chose', async () => {
    const mine = JSON.stringify({ theme: 'light-ansi' });
    fs.writeFileSync(cfgPath(), mine);
    expect(await seedClaudeFirstRun()).toBe('already-set');
    expect(fs.readFileSync(cfgPath(), 'utf8')).toBe(mine);
  });

  it('leaves a person who has been through Claude Code onboarding untouched, even with onboarding set to false on purpose', async () => {
    const mine = JSON.stringify({ hasCompletedOnboarding: false, numStartups: 4 });
    fs.writeFileSync(cfgPath(), mine);
    expect(await seedClaudeFirstRun()).toBe('already-set');
    expect(fs.readFileSync(cfgPath(), 'utf8')).toBe(mine);
  });

  it('leaves a config file that does not parse exactly as it is', async () => {
    fs.writeFileSync(cfgPath(), '{ not json');
    expect(await seedClaudeFirstRun()).toBe('unreadable');
    expect(fs.readFileSync(cfgPath(), 'utf8')).toBe('{ not json');
  });

  // Windows has no POSIX permission bits, so these two cannot say anything there.
  it.skipIf(process.platform === 'win32')('a private config file stays private after the marks are added, and a new one is created private', async () => {
    fs.writeFileSync(cfgPath(), JSON.stringify({ mcpServers: {} }), { mode: 0o600 });
    fs.chmodSync(cfgPath(), 0o600);   // the creation mode is trimmed by the umask; set it exactly
    expect(await seedClaudeFirstRun()).toBe('seeded');
    expect(fs.statSync(cfgPath()).mode & 0o777).toBe(0o600);
    fs.rmSync(cfgPath(), { force: true });
    expect(await seedClaudeFirstRun()).toBe('seeded');
    expect(fs.statSync(cfgPath()).mode & 0o777).toBe(0o600);
  });

  it.skipIf(process.platform === 'win32')('a stricter existing mode is kept, never loosened', async () => {
    fs.writeFileSync(cfgPath(), '{}');
    fs.chmodSync(cfgPath(), 0o400);
    expect(await seedClaudeFirstRun()).toBe('seeded');
    expect(fs.statSync(cfgPath()).mode & 0o777).toBe(0o400);
  });
});
