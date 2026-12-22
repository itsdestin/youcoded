// The Linux packages bring Git with them, without losing what electron-builder would have required.
import { describe, expect, it } from 'vitest';
import path from 'path';
import { parse as parseYaml } from 'yaml';
import FpmTarget from 'app-builder-lib/out/targets/FpmTarget';
import { readSource } from './helpers/guard-scope';

const CONFIG: Record<string, any> = parseYaml(readSource(path.join(__dirname, '..', 'electron-builder.yml')));
const defaults = (target: string): string[] => ((FpmTarget as any).default ?? FpmTarget).prototype.getDefaultDepends.call(null, target);

describe('Linux package dependencies', () => {
  it.each(['deb', 'rpm', 'pacman'])('%s requires git', (target) => {
    expect(CONFIG[target].depends).toContain('git');
  });
  it.each(['deb', 'rpm'])('%s keeps every default dependency', (target) => {
    expect(CONFIG[target].depends).toEqual(expect.arrayContaining(defaults(target)));
  });
});
