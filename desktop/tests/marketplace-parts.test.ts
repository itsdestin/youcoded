// Single parts and your own versions, on a made-up home.
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { keepOnlyParts } from '../src/main/plugin-parts';
import { partRef } from '../src/shared/plugin-parts';

let dir: string;
const w = (file: string, text = 'x') => { const p = path.join(dir, file); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'parts-'));
  w('skills/a/SKILL.md'); w('skills/b/SKILL.md'); w('agents/c.md'); w('commands/d.md'); w('hooks/hooks.json', '{}'); w('.mcp.json', '{}');
  w('scripts/shared.sh'); w('.claude-plugin/plugin.json', '{"name":"p","mcpServers":{}}');
});
afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

describe('installing only some parts', () => {
  it('keeps the wanted part and shared files, and nothing that runs on its own', () => {
    expect(keepOnlyParts(dir, ['skill:a'])).toBe(true);
    expect(fs.readdirSync(path.join(dir, 'skills'))).toEqual(['a']);
    expect(fs.readdirSync(path.join(dir, 'agents'))).toEqual([]);
    for (const gone of ['commands', 'hooks', '.mcp.json']) expect(fs.existsSync(path.join(dir, gone))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'scripts/shared.sh'))).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(dir, '.claude-plugin/plugin.json'), 'utf8'))).toEqual({ name: 'p' });
  });

  it('removes nothing when the part is missing or the name points elsewhere', () => {
    for (const bad of [['skill:zzz'], ['skill:..'], ['skill:../agents'], []]) expect(keepOnlyParts(dir, bad)).toBe(false);
    expect(fs.readdirSync(path.join(dir, 'skills'))).toEqual(['a', 'b']);
  });

  it('names only skills and specialists as parts', () => {
    const row = (itemType: string) => ({ id: 'p/a', catalog: { itemType, partOf: { id: 'p' } } });
    expect(partRef(row('skill'))).toBe('skill:a');
    expect(partRef(row('specialist'))).toBe('agent:a');
    expect(partRef(row('tool'))).toBeUndefined();
  });
});

describe('what a part brings along', () => {
  it('drops the manifests that would register hooks or connections', () => {
    w('hooks-manifest.json', '{}'); w('mcp-manifest.json', '{}'); w('settings.json', '{}'); w('LICENSE', 'x');
    expect(keepOnlyParts(dir, ['agent:c'])).toBe(true);
    expect(fs.readdirSync(dir).sort()).toEqual(['.claude-plugin', 'LICENSE', 'agents', 'scripts', 'skills']);
  });
});
