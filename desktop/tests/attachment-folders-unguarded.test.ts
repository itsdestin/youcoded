// Attached files and pasted pictures are the person's own files: the guards that protect the app's settings must not
// treat them as settings (the assistant would ask before every read, and the file viewer would refuse to edit them).
import { describe, it, expect } from 'vitest';
import os from 'os';
import path from 'path';
import { uploadDir, pasteDir } from '../src/main/upload-store';
import { protectedConfigStop } from '../src/main/harness/tools/protected-config-bash';
import { pathsAreNotSecret } from '../src/main/harness/tools/readonly-guard';
import { editTier } from '../src/shared/artifacts/editable-path-policy';
import { canonicalize } from '../src/main/harness/tools/guards';

const cwd = path.join(os.tmpdir(), 'some-project');

describe.each([['uploads', uploadDir()], ['pasted pictures', pasteDir()]])('an attached file in the %s folder', (_name, dir) => {
  const file = path.join(dir, 'data.csv');
  it('is edited and used by commands like any other file', () => {
    expect(protectedConfigStop('Edit', file, cwd, false)).toBeUndefined();
    expect(protectedConfigStop('Write', file, cwd, false)).toBeUndefined();
    expect(protectedConfigStop('Bash', `python3 sum.py "${file}"`, cwd, true)).toBeUndefined();
    expect(protectedConfigStop('Bash', `magick "${file}" small.png`, cwd, true)).toBeUndefined();
  });
  it('is not one of the files a look-only command must ask about', () => {
    // Judged from inside the folder: anything outside the project asks anyway.
    expect(pathsAreNotSecret(['cat', file], dir)).toBe(true);
  });
  it('can be edited in the file viewer', () => {
    expect(editTier(canonicalize(file, cwd))).toBe('free');
  });
});
