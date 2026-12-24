// The two new-session forms must open on the same defaults (iPhone sweep item 4): "No folder" is not a folder as far as the
// Coder/Assistant pick goes, and the drawer's form opens on "No folder" on a phone like the first one.
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';
import { defaultPresetFor } from '../src/renderer/components/RuntimeBinding';
import { NO_FOLDER_CWD } from '../src/shared/no-folder';

describe('new-session defaults', () => {
  it('No folder picks Assistant like an empty folder; a real folder picks Coder', () => {
    expect(defaultPresetFor('')).toBe('assistant');
    expect(defaultPresetFor(NO_FOLDER_CWD)).toBe('assistant');
    expect(defaultPresetFor('/home/me/project')).toBe('coder');
    // The home folder is where a new install starts, not a project.
    expect(defaultPresetFor('/home/me', '/home/me')).toBe('assistant');
    expect(defaultPresetFor('/home/me/project', '/home/me')).toBe('coder');
  });
  it('the drawer form opens on No folder on a phone', () => {
    const src = readFileSync(join(__dirname, '../src/renderer/components/SessionStrip.tsx'), 'utf8');
    expect(src).toMatch(/load\(\{ cwd: defaultProjectFolder \|\| \(inPhoneApp\(\) \? NO_FOLDER_CWD : ''\),/);
  });
});
