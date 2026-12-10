import { describe, it, expect } from 'vitest';
import { resolveTrackedPath } from '../src/shared/artifacts/resolve-tracked-path';

type Resolved = ReturnType<typeof resolveTrackedPath>;
const internal = (path: string): Resolved => ({ kind: 'internal', path, absolutePath: null });
const external = (path: string, absolutePath: string): Resolved => ({ kind: 'external', path, absolutePath });

const COOK = '/home/desti/YouCoded/Projects/cook';
const WIN_COOK = 'C:\\Users\\desti\\YouCoded\\Projects\\cook';

describe('resolveTrackedPath', () => {
  // WHY the cross-device cases: device A (Windows) records an absolute path;
  // device B (Linux) has the synced folder elsewhere. Without the remap it filed
  // as external and read "deleted" in the artifact viewer. Relative cases: the
  // native harness records the RAW relative arg while projectRoot is session.cwd,
  // so a relative path is in-project (filing it external gave a false
  // "no longer on disk").
  it.each<[string, string, string, Resolved]>([
    ['same-device path under the project root → internal relative', `${WIN_COOK}\\recipe.md`, WIN_COOK, internal('recipe.md')],
    ['nested same-device path → internal relative with subdirs', `${COOK}/sub/recipe.md`, COOK, internal('sub/recipe.md')],
    ['the project root itself → internal with empty relative path', COOK, COOK, internal('')],
    ['CROSS-DEVICE: Windows-recorded path resumed on Linux → remapped internal', `${WIN_COOK}\\recipe.md`, COOK, internal('recipe.md')],
    ['CROSS-DEVICE with subdirs → remapped internal preserving the tail', `${WIN_COOK}\\dips\\salsa.md`, COOK, internal('dips/salsa.md')],
    // Known limitation: the cross-OS gate can't safely remap same-OS paths.
    ['SAME-OS different home (both Windows) → NOT remapped, stays external',
      'C:\\Users\\Destin\\YouCoded\\Projects\\cook\\recipe.md', WIN_COOK,
      external('recipe.md', 'C:/Users/Destin/YouCoded/Projects/cook/recipe.md')],
    // Without the cross-OS gate, project "docs" would remap this real external
    // file to a phantom "deleted" internal readme.md.
    ['REGRESSION GUARD: same-OS external whose path contains the project name → external',
      '/home/desti/other-repo/docs/readme.md', '/home/desti/YouCoded/Projects/docs',
      external('readme.md', '/home/desti/other-repo/docs/readme.md')],
    ['genuinely external file (no project-name segment) → external', '/tmp/scratch/notes.md', COOK, external('notes.md', '/tmp/scratch/notes.md')],
    ['external path whose FOLDER equals the project name (no tail) → external', '/somewhere/else/cook', COOK, external('cook', '/somewhere/else/cook')],
    ['trailing slash on the project root is tolerated', `${COOK}/recipe.md`, `${COOK}/`, internal('recipe.md')],
    ['CROSS-DEVICE case-insensitive project-name match (Windows→Linux, case drift)',
      'C:\\Users\\desti\\YouCoded\\Projects\\Cook\\recipe.md', '/home/desti/youcoded/projects/cook', internal('recipe.md')],
    ['relative recorded path → internal, NOT external', 'play.html', '/home/desti/proj', internal('play.html')],
    ['relative nested path → internal preserving subdirs', 'flappy-bird/play.html', '/home/desti/proj', internal('flappy-bird/play.html')],
    ['leading ./ is stripped', './ROADMAP.md', '/home/desti/proj', internal('ROADMAP.md')],
    // Absoluteness gate: without it the cross-OS remap fires on a RELATIVE path
    // and returns internal 'notes.md' while the harness resolved proj/proj/notes.md.
    ['relative path under a Windows root is joined, not remapped', 'proj/notes.md', 'C:/Users/desti/proj', internal('proj/notes.md')],
    // 'C:/Users/...' is NOT absolute by POSIX rules: a naive "not absolute → internal"
    // would swallow every cross-device Windows record into a garbage joined path.
    ['unremappable Windows path on a Linux root stays EXTERNAL',
      'C:\\Users\\desti\\AppData\\Local\\Temp\\paste.png', '/home/desti/proj',
      external('paste.png', 'C:/Users/desti/AppData/Local/Temp/paste.png')],
    // A '..' segment escapes the root once joined, manufacturing a phantom internal artifact.
    ['relative path escaping the root with .. stays EXTERNAL', '../other/notes.md', '/home/desti/proj', external('notes.md', '../other/notes.md')],
    ['empty recorded path stays EXTERNAL (unchanged behavior)', '', '/home/desti/proj', external('', '')],
  ])('%s', (_label, recorded, root, expected) => {
    expect(resolveTrackedPath(recorded, root)).toEqual(expected);
  });
});
