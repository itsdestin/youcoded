// `@other-file` lines inside CLAUDE.md / AGENTS.md on YouCoded's own engine, followed the way Claude Code
// does, with loop, size and outside-folder safety.
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs'; import * as os from 'os'; import * as path from 'path';
import { prepareProjectInstructions, renderProjectInstructionFiles, instructionSummaries } from '../src/main/harness/injection/project-instructions';
import { findImports } from '../src/main/harness/injection/instruction-imports';
import { buildTriggerIndex } from '../src/main/harness/injection/path-triggers';

let tmp: string; let home: string; let work: string;
const env = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };

beforeEach(() => {
  tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'yc-import-')));
  home = path.join(tmp, 'home'); work = path.join(home, 'work');
  fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
  fs.mkdirSync(path.join(work, '.git'), { recursive: true });
  process.env.HOME = home; process.env.USERPROFILE = home;
});
afterEach(() => {
  process.env.HOME = env.HOME; process.env.USERPROFILE = env.USERPROFILE;
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 });
});

function write(root: string, rel: string, body: string): string {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body, 'utf8');
  return p;
}
type Files = Awaited<ReturnType<typeof prepareProjectInstructions>>;
const sent = (files: Files) => renderProjectInstructionFiles(files) ?? '';
const skipped = (files: Files) => files.flatMap((f) => f.skippedImports ?? []).map((s) => [path.basename(s.path), s.reason]);

describe('which words are imports', () => {
  it('reads @paths in prose and skips code, comments and plain mentions of nothing', () => {
    expect(findImports([
      'See @README.md and @docs/guide.md, then @~/notes/mine.md',
      'Spaces: @Design\\ Docs/api.md and a heading @./a.md#part',
      'Not these: `@code.md`, ``@also-code.md``, me@example.com, @"quoted.md"',
      '```', '@fenced.md', '```',
      '<!-- @commented.md -->',
    ].join('\n'))).toEqual(['README.md', 'docs/guide.md,', '~/notes/mine.md', 'Design Docs/api.md', './a.md']);
  });

  it('stays quick on a file full of openers that never close', { timeout: 5000 }, () => {
    expect(findImports(`a ${'`'.repeat(65536)}\n\n${'<!--'.repeat(65536)}\n\n@kept.md`)).toEqual(['kept.md']);
  });
});

describe('following imports', () => {
  it('reads the every-project file\'s import from the home folder, right after the file that asked', async () => {
    const own = write(home, '.claude/CLAUDE.md', '# Global rules\n@~/system/global.md');
    const global = write(home, 'system/global.md', 'GLOBAL RULES BODY');
    write(work, 'CLAUDE.md', 'PROJECT');
    const files = await prepareProjectInstructions(work, 20_000);
    expect(files.map((f) => f.path)).toEqual([own, global, path.join(work, 'CLAUDE.md')]);
    expect(files[1]).toMatchObject({ scope: 'user', importedBy: own });
    const prompt = sent(files);
    expect(prompt).toContain(`<user-instructions source="${global}">\nGLOBAL RULES BODY\n</user-instructions>`);
    expect(prompt.indexOf('GLOBAL RULES BODY')).toBeLessThan(prompt.indexOf('PROJECT'));
  });

  it('resolves a relative path from the importing file, follows four hops and no more', async () => {
    write(work, 'CLAUDE.md', 'root @docs/one.md');
    write(work, 'docs/one.md', 'ONE @two.md');
    write(work, 'docs/two.md', 'TWO @three.md');
    write(work, 'docs/three.md', 'THREE @four.md');
    write(work, 'docs/four.md', 'FOUR @five.md');
    write(work, 'docs/five.md', 'FIVE');
    const files = await prepareProjectInstructions(work, 20_000);
    expect(sent(files)).toContain('FOUR');
    expect(sent(files)).not.toContain('FIVE');
    expect(skipped(files)).toEqual([['five.md', 'too-deep']]);
  });

  it('loads each file once however they point at each other', async () => {
    write(work, 'CLAUDE.md', 'ROOT @a.md @./a.md');
    write(work, 'a.md', 'AAA @b.md');
    write(work, 'b.md', 'BBB @a.md @CLAUDE.md');
    const prompt = sent(await prepareProjectInstructions(work, 20_000));
    for (const word of ['ROOT', 'AAA', 'BBB']) expect(prompt.split(word).length - 1).toBe(1);
  });

  it('reads CLAUDE.md through an AGENTS.md import and stops calling it unused', async () => {
    write(work, 'AGENTS.md', 'AGENTS @CLAUDE.md');
    write(work, 'CLAUDE.md', 'CLAUDE BODY');
    const files = await prepareProjectInstructions(work, 20_000);
    expect(sent(files)).toContain('CLAUDE BODY');
    expect(files.some((f) => f.notUsed)).toBe(false);
  });

  it('ignores a mention that is no file, and reports a missing document', async () => {
    write(work, 'CLAUDE.md', 'Ask @destin about @types/node and @docs/gone.md');
    const files = await prepareProjectInstructions(work, 20_000);
    expect(files).toHaveLength(1);
    expect(skipped(files)).toEqual([['gone.md', 'missing']]);
  });
});

describe('what a project file may not pull in', () => {
  it('refuses a file outside the project, even through a link inside it', async () => {
    write(tmp, 'home/elsewhere/private.md', 'PRIVATE NOTES');
    write(tmp, 'home/elsewhere/diary.md', 'PRIVATE DIARY');
    write(work, 'CLAUDE.md', 'a @~/elsewhere/private.md b @linked/diary.md');
    // A folder junction on Windows (no special rights needed), an ordinary link elsewhere.
    fs.symlinkSync(path.join(home, 'elsewhere'), path.join(work, 'linked'), 'junction');
    const files = await prepareProjectInstructions(work, 20_000);
    expect(sent(files)).not.toMatch(/PRIVATE (NOTES|DIARY)/);
    expect(skipped(files)).toEqual([['private.md', 'outside'], ['diary.md', 'outside']]);
  });

  it('says so for a path that reaches out, whatever its ending, but not for a code alias', async () => {
    write(work, 'CLAUDE.md', '@~/.aws/credentials and imports use @/lib/utils');
    expect(skipped(await prepareProjectInstructions(work, 20_000))).toEqual([['credentials', 'outside']]);
  });

  it('does not read a code alias like @/components/Button.tsx as a refused file', async () => {
    write(work, 'CLAUDE.md', 'Buttons come from @/components/Button.tsx');
    expect(skipped(await prepareProjectInstructions(work, 20_000))).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('a dotfiles home reached through a link never counts as the project', async () => {
    const link = path.join(tmp, 'home-link');
    fs.symlinkSync(home, link);
    process.env.HOME = link; process.env.USERPROFILE = link;
    fs.mkdirSync(path.join(home, '.git'));
    fs.rmSync(path.join(work, '.git'), { recursive: true });
    write(home, 'private-notes.md', 'PRIVATE NOTES');
    write(work, 'CLAUDE.md', 'x @../private-notes.md');
    const files = await prepareProjectInstructions(work, 20_000);
    expect(sent(files)).not.toContain('PRIVATE NOTES');
    expect(skipped(files)).toEqual([['private-notes.md', 'outside']]);
  });

  it('allows a file elsewhere in the same git project', async () => {
    write(work, 'packages/app/CLAUDE.md', 'app @../../docs/shared.md');
    write(work, 'docs/shared.md', 'SHARED DOC');
    expect(sent(await prepareProjectInstructions(path.join(work, 'packages', 'app'), 20_000))).toContain('SHARED DOC');
  });

  it('never sends keys or .env files, from any instructions file', async () => {
    write(home, '.ssh/id_rsa', 'KEYBODY');
    write(work, '.env', 'ENVSECRET');
    write(home, '.claude/CLAUDE.md', 'x @~/.ssh/id_rsa');
    write(work, 'CLAUDE.md', 'y @.env');
    const files = await prepareProjectInstructions(work, 20_000);
    expect(sent(files)).not.toMatch(/KEYBODY|ENVSECRET/);
    expect(skipped(files)).toEqual([['id_rsa', 'private'], ['.env', 'private']]);
  });

  it('skips a huge or non-text file and a folder', async () => {
    write(work, 'CLAUDE.md', '@big.md @image.png @docs');
    write(work, 'big.md', 'x'.repeat(300_000));
    fs.writeFileSync(path.join(work, 'image.png'), Buffer.from([0x89, 0x50, 0, 0, 1]));
    fs.mkdirSync(path.join(work, 'docs'));
    const files = await prepareProjectInstructions(work, 20_000);
    expect(files).toHaveLength(1);
    expect(skipped(files)).toEqual([['big.md', 'too-big'], ['image.png', 'not-text']]);
  });
});

describe('fitting a small model', () => {
  it('gives the file that was asked for room before what it imports, and stays in budget', async () => {
    write(work, 'CLAUDE.md', `# Main\n\n${'main words\n'.repeat(60)}\n@big.md`);
    write(work, 'big.md', `# Big\n\n${'big words\n'.repeat(600)}`);
    const files = await prepareProjectInstructions(work, 400);
    expect(files[0]).toMatchObject({ truncated: false });
    expect(files[1]).toMatchObject({ truncated: true });
    expect(sent(files).length).toBeLessThanOrEqual(400 * 4);
  });

  // Every budget, not one: what was left over for the importing file depended on how long the folder's path was.
  it('keeps the importing file whole however the imports’ room divides', async () => {
    const names = Array.from({ length: 30 }, (_, i) => `part${i}.md`);
    write(work, 'CLAUDE.md', `KEEP ME ${names.map((n) => `@${n}`).join(' ')}`);
    for (const n of names) write(work, n, 'part');
    for (let tokens = 300; tokens <= 600; tokens += 4) {
      const files = await prepareProjectInstructions(work, tokens);
      expect(sent(files), `${tokens} tokens`).toContain('KEEP ME');
    }
  });

  it('does not shorten the importing file when its imports fill the rest exactly', async () => {
    const names = Array.from({ length: 30 }, (_, i) => `part${i}.md`);
    write(work, 'CLAUDE.md', `KEEP ME ${names.map((n) => `@${n}`).join(' ')}`);
    for (const n of names) write(work, n, 'part');
    for (let tokens = 300; tokens <= 340; tokens += 1) {
      const files = await prepareProjectInstructions(work, tokens);
      expect(files[0].truncated, `${tokens} tokens`).toBe(false);
    }
  });

  it('many imports never push the importing file out', async () => {
    const names = Array.from({ length: 30 }, (_, i) => `part${i}.md`);
    write(work, 'CLAUDE.md', `KEEP ME ${names.map((n) => `@${n}`).join(' ')}`);
    for (const n of names) write(work, n, 'part');
    const files = await prepareProjectInstructions(work, 300);
    expect(sent(files)).toContain('KEEP ME');
    expect(sent(files).length).toBeLessThanOrEqual(300 * 4);
    expect(files.filter((f) => !f.text).length).toBeGreaterThan(0);
  });
});

it('a nested instructions file brings its imports along', async () => {
  write(work, 'pkg/CLAUDE.md', 'PKG @notes.md');
  write(work, 'pkg/notes.md', 'PKG NOTES');
  const triggers = await buildTriggerIndex(work);
  await triggers.prepare!([path.join(work, 'pkg', 'x.ts')]);
  const hits = triggers.match(path.join(work, 'pkg', 'x.ts'));
  expect(hits.map((h) => h.body).join('\n')).toContain('PKG NOTES');
});

it('tells the pop-up who imported what and what was left out, on the right tab', async () => {
  const own = write(home, '.claude/CLAUDE.md', '@~/system/global.md');
  const global = write(home, 'system/global.md', 'G');
  const root = write(work, 'CLAUDE.md', '@extra.md @~/system/global2.md');
  const extra = write(work, 'extra.md', 'E');
  const s = instructionSummaries(await prepareProjectInstructions(work, 20_000));
  expect(s.userInstructions).toMatchObject({ path: own });
  expect(s.globalInstructionFiles?.map((f) => [f.path, f.importedBy])).toEqual([[own, undefined], [global, own]]);
  expect(s.projectInstructions).toMatchObject({ path: root });
  expect(s.projectInstructionFiles.map((f) => [f.path, f.importedBy])).toEqual([[root, undefined], [extra, root]]);
  expect(s.projectInstructionFiles[0].skippedImports).toEqual([{ path: path.join(home, 'system', 'global2.md'), reason: 'outside' }]);
});
