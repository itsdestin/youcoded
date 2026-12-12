// A Claude Code chat in the app's own "No folder" folder is not asked "Trust this folder?" (mcp-reconciler.ts,
// trustAppOwnedFolder). Seen on Destin's iPhone, 2026-12-11: the question named the folder "DC467A9C-8".
import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

let home = '';
let trust: (dir: string) => Promise<boolean>;

beforeAll(async () => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-trust-'));
  vi.spyOn(os, 'homedir').mockReturnValue(home);
  vi.resetModules();
  trust = (await import('../src/main/mcp-reconciler')).trustAppOwnedFolder;
});
afterAll(() => { vi.restoreAllMocks(); fs.rmSync(home, { recursive: true, force: true }); });

const read = () => JSON.parse(fs.readFileSync(path.join(home, '.claude.json'), 'utf8'));

describe('trusting the app\'s own folder for Claude Code', () => {
  it('marks the folder trusted and keeps everything else in the file', async () => {
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: { a: { type: 'http', url: 'https://x' } }, projects: { '/other': { hasTrustDialogAccepted: false, keep: 1 } } }));
    expect(await trust('/app/No folder')).toBe(true);
    const j = read();
    expect(j.projects['/app/No folder'].hasTrustDialogAccepted).toBe(true);
    expect(j.projects['/other']).toEqual({ hasTrustDialogAccepted: false, keep: 1 });
    expect(j.mcpServers.a.url).toBe('https://x');
  });
  it('creates the record when the file does not exist yet', async () => {
    fs.rmSync(path.join(home, '.claude.json'));
    expect(await trust('/app/No folder')).toBe(true);
    expect(read().projects['/app/No folder'].hasTrustDialogAccepted).toBe(true);
  });
  it('leaves an unreadable file exactly as it is', async () => {
    fs.writeFileSync(path.join(home, '.claude.json'), '{ not json');
    expect(await trust('/app/No folder')).toBe(false);
    expect(fs.readFileSync(path.join(home, '.claude.json'), 'utf8')).toBe('{ not json');
  });
});
