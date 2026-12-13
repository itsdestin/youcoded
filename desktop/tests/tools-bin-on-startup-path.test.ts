import { describe, it, expect } from 'vitest';
import fs from 'fs';
import path from 'path';

// WHY: pins that the GitHub CLI folder is on PATH at launch and that the
// shell-profile writer checks its own line, not the shared marker.
describe('tools folder on PATH', () => {
  const main = fs.readFileSync(path.join(__dirname, '../src/main/main.ts'), 'utf8');
  const inst = fs.readFileSync(path.join(__dirname, '../src/main/prerequisite-installer.ts'), 'utf8');
  it('main.ts adds userLocalToolsBinDir() to the launch PATH', () => {
    expect(main).toMatch(/extraPaths\.push\(userLocalToolsBinDir\(\)\)/);
  });
  it('profile writer skips by its own line, not the shared marker', () => {
    expect(inst).toMatch(/existing\.includes\(line\)/);
    expect(inst).not.toMatch(/existing\.includes\(PATH_MARKER\)/);
  });
});
