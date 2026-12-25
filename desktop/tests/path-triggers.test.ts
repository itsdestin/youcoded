// Nested CLAUDE.md and path-scoped rules are one mechanism: content the model sees once work touches a
// matching path. The root instructions file stays in the system prompt (byte-stable); nested ones
// arrive as messages.
import { describe, it, expect, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { buildTriggerIndex } from '../src/main/harness/injection/path-triggers';

function tmpRepo(): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'triggers-'));
  fs.mkdirSync(path.join(root, '.git'));
  return fs.realpathSync(root);   // macOS /var -> /private/var; matching is path-based
}

function write(root: string, rel: string, body: string): void {
  const p = path.join(root, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body, 'utf8');
}

/** What the assistant is shown once work touches `file`. */
async function hitsFor(root: string, file: string) {
  const triggers = await buildTriggerIndex(root);
  await triggers.prepare!([file]);
  return triggers.match(file);
}

describe('nested project instructions', () => {
  // Guard: a chat in the home folder waited half a minute while every folder, internet drives included, was searched.
  it('opening a chat looks in no folder below its own; a touched path looks only along its own way', async () => {
    const root = tmpRepo();
    for (let i = 0; i < 5; i++) write(root, `pkg${i}/src/x.ts`, 'x');
    write(root, 'pkg3/CLAUDE.md', 'three');
    const spies = (['readdir', 'access', 'lstat', 'readFile'] as const).map((name) => vi.spyOn(fs.promises, name));
    const looked = () => spies.flatMap((s) => s.mock.calls.map(([p]) => path.relative(root, String(p)))).filter((p) => p.startsWith('pkg'));
    const triggers = await buildTriggerIndex(root);
    const atStart = looked();
    await triggers.prepare!([path.join(root, 'pkg3', 'src', 'x.ts')]);
    const afterTouch = looked();
    spies.forEach((s) => s.mockRestore());
    expect(atStart).toEqual([]);
    expect(afterTouch.length).toBeGreaterThan(0);
    expect(afterTouch.filter((p) => !p.startsWith('pkg3'))).toEqual([]);
    expect(triggers.match(path.join(root, 'pkg3', 'src', 'x.ts')).map((h) => h.body)).toEqual(['three']);
  });

  it('finds instructions however deep the touched file is', async () => {
    const root = tmpRepo();
    write(root, 'a/b/c/d/e/f/CLAUDE.md', 'deep');
    expect((await hitsFor(root, path.join(root, 'a/b/c/d/e/f/x.ts'))).map((h) => h.body)).toEqual(['deep']);
  });

  it('picks up an instructions file added during the chat', async () => {
    const root = tmpRepo();
    write(root, 'pkg/x.ts', 'x');
    const file = path.join(root, 'pkg', 'x.ts');
    const triggers = await buildTriggerIndex(root);
    await triggers.prepare!([file]);
    expect(triggers.match(file)).toEqual([]);
    write(root, 'pkg/CLAUDE.md', 'new');
    await triggers.prepare!([file]);
    expect(triggers.match(file).map((h) => h.body)).toEqual(['new']);
  });

  it('a folder that is slow to answer is asked once however often it is touched, and again after it answers', async () => {
    const root = tmpRepo();
    write(root, 'pkg/x.ts', 'x');
    const file = path.join(root, 'pkg', 'x.ts');
    const triggers = await buildTriggerIndex(root);
    let answer!: () => void;
    const slow = new Promise<void>((resolve) => { answer = resolve; });
    const real = fs.promises.lstat;
    const lstat = vi.spyOn(fs.promises, 'lstat').mockImplementation((async (p: string) => { await slow; return real(p); }) as any);
    const touches = Promise.all([1, 2, 3, 4].map(() => triggers.prepare!([file])));
    await vi.waitFor(() => expect(lstat).toHaveBeenCalled());
    expect(lstat).toHaveBeenCalledTimes(1);
    answer();
    await touches;
    write(root, 'pkg/CLAUDE.md', 'pkg');
    await triggers.prepare!([file]);
    lstat.mockRestore();
    expect(triggers.match(file).map((h) => h.body)).toEqual(['pkg']);
  });

  it('a file about to be created still gets the instructions of the folders that exist', async () => {
    const root = tmpRepo();
    write(root, 'pkg/CLAUDE.md', 'pkg');
    expect((await hitsFor(root, path.join(root, 'pkg/new/deeper/x.ts'))).map((h) => h.body)).toEqual(['pkg']);
  });

  it.skipIf(process.platform === 'win32')('does not follow a linked folder out of the project', async () => {
    const root = tmpRepo();
    const outside = tmpRepo();
    write(outside, 'CLAUDE.md', 'outside');
    fs.symlinkSync(outside, path.join(root, 'linked'));
    expect(await hitsFor(root, path.join(root, 'linked', 'x.ts'))).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('a broken AGENTS.md link does not hide the CLAUDE.md beside it', async () => {
    const root = tmpRepo();
    write(root, 'packages/api/CLAUDE.md', 'claude');
    fs.symlinkSync(path.join(root, 'nowhere.md'), path.join(root, 'packages', 'api', 'AGENTS.md'));
    const hits = (await hitsFor(root, path.join(root, 'packages', 'api', 'x.ts')));
    expect(hits.map((h) => h.body)).toEqual(['claude']);
  });

  it('a file inside a nested package triggers that package\'s CLAUDE.md', async () => {
    const root = tmpRepo();
    write(root, 'CLAUDE.md', 'root rules');
    write(root, 'packages/api/CLAUDE.md', 'api package rules');
    const hits = (await hitsFor(root, path.join(root, 'packages', 'api', 'server.ts')));
    expect(hits.map((h) => h.body)).toContain('api package rules');
  });

  it('does NOT re-trigger the root file — it is already in the system prompt', async () => {
    const root = tmpRepo();
    write(root, 'CLAUDE.md', 'root rules');
    write(root, 'packages/api/CLAUDE.md', 'api package rules');
    const hits = (await hitsFor(root, path.join(root, 'packages', 'api', 'server.ts')));
    expect(hits.map((h) => h.body)).not.toContain('root rules');
  });

  it('a file outside the nested package triggers nothing', async () => {
    const root = tmpRepo();
    write(root, 'packages/api/CLAUDE.md', 'api package rules');
    expect((await hitsFor(root, path.join(root, 'README.md')))).toEqual([]);
  });

  it('AGENTS.md wins over CLAUDE.md in the same directory', async () => {
    // Same precedence prompt-assembly uses: AGENTS.md is the cross-tool standard.
    const root = tmpRepo();
    write(root, 'packages/api/AGENTS.md', 'agents wins');
    write(root, 'packages/api/CLAUDE.md', 'claude loses');
    const bodies = (await hitsFor(root, path.join(root, 'packages', 'api', 'x.ts'))).map((h) => h.body);
    expect(bodies).toContain('agents wins');
    expect(bodies).not.toContain('claude loses');
  });

  it('nested directories stack, least specific first', async () => {
    // The model should read the most specific instructions LAST, so they land
    // closest to the work.
    const root = tmpRepo();
    write(root, 'packages/CLAUDE.md', 'all packages');
    write(root, 'packages/api/CLAUDE.md', 'api only');
    const bodies = (await hitsFor(root, path.join(root, 'packages', 'api', 'x.ts'))).map((h) => h.body);
    expect(bodies).toEqual(['all packages', 'api only']);
  });

  it('a repo with no nested instructions yields an empty index, not a crash', async () => {
    const root = tmpRepo();
    expect((await hitsFor(root, path.join(root, 'x.ts')))).toEqual([]);
  });

  it('skips node_modules — a dependency\'s CLAUDE.md is not this project\'s rules', async () => {
    const root = tmpRepo();
    write(root, 'node_modules/some-dep/CLAUDE.md', 'dependency rules');
    expect((await hitsFor(root, path.join(root, 'node_modules', 'some-dep', 'index.js')))).toEqual([]);
  });

  it('an empty instructions file is not a trigger', async () => {
    // Injecting an empty <project-rule> block wastes window and says nothing.
    const root = tmpRepo();
    write(root, 'packages/api/CLAUDE.md', '   \n  ');
    expect((await hitsFor(root, path.join(root, 'packages', 'api', 'x.ts')))).toEqual([]);
  });

  it('a directory PREFIX that is not a path boundary does not match', async () => {
    // packages/api must not match packages/api-client — a string startsWith
    // without the separator would.
    const root = tmpRepo();
    write(root, 'packages/api/CLAUDE.md', 'api only');
    expect((await hitsFor(root, path.join(root, 'packages', 'api-client', 'x.ts')))).toEqual([]);
  });

  it('each trigger carries a stable id and a readable source', async () => {
    const root = tmpRepo();
    write(root, 'packages/api/CLAUDE.md', 'api only');
    const [hit] = (await hitsFor(root, path.join(root, 'packages', 'api', 'x.ts')));
    expect(hit.id).toBeTruthy();
    expect(hit.source).toBe(path.join('packages', 'api', 'CLAUDE.md'));
  });
});

// Path-scoped rules: <cwd>/.claude/rules/*.md with `paths:` frontmatter, the Claude Code convention.
describe('path-scoped rules', () => {
  const RULE = '---\npaths:\n  - "src/api/**"\n---\nAlways validate input.';

  it('a rule whose glob matches the touched file is triggered', async () => {
    const root = tmpRepo();
    write(root, '.claude/rules/api.md', RULE);
    const bodies = (await hitsFor(root, path.join(root, 'src', 'api', 'users.ts'))).map((h) => h.body);
    expect(bodies.join()).toContain('Always validate input');
  });

  it('a rule whose glob does not match stays out of the conversation', async () => {
    const root = tmpRepo();
    write(root, '.claude/rules/api.md', RULE);
    expect((await hitsFor(root, path.join(root, 'src', 'ui', 'Button.tsx')))).toEqual([]);
  });

  it('a rule with NO paths: is ignored, never treated as global', async () => {
    // An eager rule rides every turn — exactly the cost M3 item 5 exists to
    // control. The workspace's own .claude/rules/README.md calls omitting
    // `paths:` a mistake ("omitting it makes the rule EAGER").
    const root = tmpRepo();
    write(root, '.claude/rules/loose.md', 'No frontmatter here.');
    expect((await hitsFor(root, path.join(root, 'anything.ts')))).toEqual([]);
  });

  it('a rule with frontmatter but an empty paths: list is ignored too', async () => {
    const root = tmpRepo();
    write(root, '.claude/rules/empty.md', '---\npaths:\nlast_verified: 2026-01-01\n---\nBody.');
    expect((await hitsFor(root, path.join(root, 'anything.ts')))).toEqual([]);
  });

  it('multiple globs in one rule all match', async () => {
    const root = tmpRepo();
    write(root, '.claude/rules/multi.md', '---\npaths:\n  - "src/api/**"\n  - "src/db/**"\n---\nBoth.');
    const idx = (await buildTriggerIndex(root));
    expect(idx.match(path.join(root, 'src', 'api', 'a.ts')).length).toBe(1);
    expect(idx.match(path.join(root, 'src', 'db', 'b.ts')).length).toBe(1);
  });

  it('a single * stays inside one path segment; ** crosses them', async () => {
    // shared/subject-glob.ts lets * cross separators (right for bash command strings), which would make
    // src/*.ts govern src/deep/nested.ts, so path-triggers has its own matcher.
    const root = tmpRepo();
    write(root, '.claude/rules/shallow.md', '---\npaths:\n  - "src/*.ts"\n---\nShallow only.');
    write(root, '.claude/rules/deep.md', '---\npaths:\n  - "src/**"\n---\nAny depth.');
    const idx = (await buildTriggerIndex(root));

    const top = idx.match(path.join(root, 'src', 'a.ts')).map((h) => h.body);
    expect(top).toContain('Shallow only.');
    expect(top).toContain('Any depth.');

    const nested = idx.match(path.join(root, 'src', 'deep', 'nested.ts')).map((h) => h.body);
    expect(nested).not.toContain('Shallow only.');
    expect(nested).toContain('Any depth.');
  });

  it('brace alternatives match each listed extension, quoted or not', async () => {
    const root = tmpRepo();
    write(root, '.claude/rules/quoted.md', '---\npaths:\n  - "src/**/*.{ts,tsx}"\n---\nQuoted braces.');
    write(root, '.claude/rules/plain.md', '---\npaths:\n  - src/{api,db}/*.ts\n---\nPlain braces.');
    const idx = await buildTriggerIndex(root);
    expect(idx.match(path.join(root, 'src', 'ui', 'Button.tsx')).map(h => h.body)).toEqual(['Quoted braces.']);
    expect(idx.match(path.join(root, 'src', 'db', 'x.ts')).map(h => h.body).sort()).toEqual(['Plain braces.', 'Quoted braces.']);
    expect(idx.match(path.join(root, 'src', 'ui', 'x.js'))).toEqual([]);
  });

  it('square brackets are a character class and never a silent non-match', async () => {
    const root = tmpRepo();
    write(root, '.claude/rules/cls.md', '---\npaths:\n  - "logs/day[0-9].txt"\n  - "app/[[]id]/*.tsx"\n---\nBrackets.');
    const idx = await buildTriggerIndex(root);
    expect(idx.match(path.join(root, 'logs', 'day7.txt')).length).toBe(1);
    expect(idx.match(path.join(root, 'logs', 'dayX.txt'))).toEqual([]);
    expect(idx.match(path.join(root, 'app', '[id]', 'page.tsx')).length).toBe(1);
  });

  it('a leading slash or ./ anchors at the rule owner instead of disabling the rule', async () => {
    const root = tmpRepo();
    write(root, '.claude/rules/abs.md', '---\npaths:\n  - "/src/**"\n  - "./docs/*.md"\n---\nAnchored.');
    const idx = await buildTriggerIndex(root);
    expect(idx.match(path.join(root, 'src', 'a.ts')).length).toBe(1);
    expect(idx.match(path.join(root, 'docs', 'x.md')).length).toBe(1);
  });

  it('the rule BODY is injected, never its frontmatter', async () => {
    const root = tmpRepo();
    write(root, '.claude/rules/api.md', '---\npaths:\n  - "src/**"\nlast_verified: 2026-07-28\n---\nThe actual rule.');
    const [hit] = (await hitsFor(root, path.join(root, 'src', 'x.ts')));
    expect(hit.body).toBe('The actual rule.');
    expect(hit.body).not.toContain('last_verified');
  });

  it('rules and nested instructions surface together from one index', async () => {
    // The point of one mechanism: a single match() answers both.
    const root = tmpRepo();
    write(root, '.claude/rules/api.md', '---\npaths:\n  - "packages/**"\n---\nRule text.');
    write(root, 'packages/api/CLAUDE.md', 'Nested text.');
    const bodies = (await hitsFor(root, path.join(root, 'packages', 'api', 'x.ts'))).map((h) => h.body);
    expect(bodies).toContain('Rule text.');
    expect(bodies).toContain('Nested text.');
  });

  it.each(['directory', 'worktree-file'] as const)('inherits owner-relative rules up to the nearest Git %s root', async (gitKind) => {
    const outer = tmpRepo();
    const root = path.join(outer, 'project');
    fs.mkdirSync(root);
    if (gitKind === 'directory') fs.mkdirSync(path.join(root, '.git'));
    else write(root, '.git', 'gitdir: /elsewhere/worktrees/test\n');
    const parent = outer;
    write(root, '.claude/rules/root.md', '---\npaths:\n  - "**/src/**"\n---\nRoot rule.');
    write(root, 'packages/.claude/rules/package.md', '---\npaths:\n  - "api/*.ts"\n---\nPackage rule.');
    write(parent, '.claude/rules/outside.md', '---\npaths:\n  - "**"\n---\nOutside rule.');
    try {
      const idx = await buildTriggerIndex(path.join(root, 'packages', 'api'));
      const hits = idx.match(path.join(root, 'packages', 'src', 'a.ts'));
      expect(hits.map(h => h.body)).toEqual(['Root rule.']);
      const ownerHits = idx.match(path.join(root, 'packages', 'api', 'a.ts'));
      expect(ownerHits.map(h => h.body)).toEqual(['Package rule.']);
      expect(ownerHits[0].id).toContain(path.join('packages', '.claude', 'rules', 'package.md'));
      expect(ownerHits[0].source).toBe(path.join('..', '.claude', 'rules', 'package.md'));
      expect(idx.match(path.join(parent, 'unrelated.ts'))).toEqual([]);
    } finally {
      fs.rmSync(path.join(parent, '.claude', 'rules', 'outside.md'), { force: true });
    }
  });

  it('does not inject the same physical rule twice through two owned names', async () => {
    const root = tmpRepo();
    const original = path.join(root, '.claude', 'rules', 'original.md');
    write(root, '.claude/rules/original.md', '---\npaths:\n  - "**/src/**"\n---\nShared rule.');
    const alias = path.join(root, 'pkg', '.claude', 'rules', 'alias.md');
    fs.mkdirSync(path.dirname(alias), { recursive: true });
    fs.linkSync(original, alias);
    const hits = (await hitsFor(path.join(root, 'pkg'), path.join(root, 'pkg', 'src', 'a.ts')));
    expect(hits.map(h => h.body)).toEqual(['Shared rule.']);
  });

  it('stacks root and child rules once for a narrowed specialist and excludes external files', async () => {
    const root = tmpRepo();
    write(root, '.claude/rules/root.md', '---\npaths:\n  - "**/src/**"\n---\nRoot rule.');
    write(root, 'packages/.claude/rules/package.md', '---\npaths:\n  - "**/src/**"\n---\nPackage rule.');
    const idx = await buildTriggerIndex(path.join(root, 'packages', 'api'));
    const file = path.join(root, 'packages', 'api', 'src', 'a.ts');
    expect(idx.match(file).map(h => h.body)).toEqual(['Root rule.', 'Package rule.']);
    expect(new Set(idx.match(file).map(h => h.id)).size).toBe(2);
    expect(idx.match(path.join(path.dirname(root), 'src', 'a.ts'))).toEqual([]);
  });

  it('parses quoted YAML with comments and matches globstar on segment boundaries', async () => {
    const root = tmpRepo();
    write(root, '.claude/rules/comment.md', '---\npaths:\n  - "src/**" # source files\n---\nCOMMENT_RULE');
    write(root, '.claude/rules/glob.md', '---\npaths:\n  - "**/src/**"\n---\nGLOB_RULE');
    const idx = await buildTriggerIndex(root);
    expect(idx.match('src/a.ts').map(h => h.body)).toEqual(['COMMENT_RULE', 'GLOB_RULE']);
    expect(idx.match('pkg/src/a.ts').map(h => h.body)).toEqual(['GLOB_RULE']);
    expect(idx.match('notsrc/a.ts')).toEqual([]);
  });

  it('matches question marks, zero or multiple globstar folders, and ignores malformed patterns', async () => {
    const root = tmpRepo();
    write(root, '.claude/rules/pattern.md', '---\npaths:\n  - "src/**/file?.ts"\n  - "[unclosed"\n---\nMATCH');
    write(root, '.claude/rules/malformed.md', '---\npaths: [bad\n---\nMALFORMED');
    const idx = await buildTriggerIndex(root);
    for (const rel of ['src/file1.ts', 'src/a/file2.ts', 'src/a/b/file3.ts']) {
      expect(idx.match(rel).map(h => h.body)).toEqual(['MATCH']);
    }
    expect(idx.match('src/file12.ts')).toEqual([]);
  });

  it.each([
    ['nested mapping', 'paths:\n  nested:\n    - "src/**"', []],
    ['nested sequence', 'paths:\n  - nested:\n      - "src/**"', []],
    ['nested sibling list', 'paths:\n  - "safe/**"\n  nested:\n    - "src/**"\n  - "other/**"', ['safe/**']],
    ['malformed sibling indentation', 'paths:\n  - "safe/**"\n   - "src/**"\n  - "other/**"', ['safe/**']],
  ] as const)('does not treat %s as paths list entries', async (_case, front, expected) => {
    const root = tmpRepo();
    write(root, '.claude/rules/shape.md', `---\n${front}\n---\nRule body.`);
    const idx = await buildTriggerIndex(root);
    expect(idx.match('src/a.ts')).toEqual([]);
    expect(idx.match('nested:')).toEqual([]);
    expect(idx.match('safe/a.ts').map(h => h.body)).toEqual(expected.length ? ['Rule body.'] : []);
    expect(idx.match('other/a.ts')).toEqual([]);
  });

  it('preserves valid quoted comments and literal dashes inside paths entries', async () => {
    const root = tmpRepo();
    write(root, '.claude/rules/dashes.md', '---\npaths:\n  - "src/my-file.ts" # a comment\n  - "src/-draft.ts"\n---\nDashes.');
    const idx = await buildTriggerIndex(root);
    expect(idx.match('src/my-file.ts').map(h => h.body)).toEqual(['Dashes.']);
    expect(idx.match('src/-draft.ts').map(h => h.body)).toEqual(['Dashes.']);
  });

  it.each([
    ['a plain value', 'paths: src/** # sources'],
    ['a quoted value', 'paths: "src/**"'],
    ['a list on one line', `paths: ["src/**", 'docs/*.md'] # both`],
    ['an unquoted list', 'paths: [src/**, docs/*.md]'],
  ])('reads paths written as %s on the key line', async (_case, front) => {
    const root = tmpRepo();
    write(root, '.claude/rules/inline.md', `---\n${front}\n---\nInline.`);
    const idx = await buildTriggerIndex(root);
    expect(idx.match('src/deep/a.ts').map(h => h.body)).toEqual(['Inline.']);
    expect(idx.match('other/a.ts')).toEqual([]);
  });

  it('a repo with no .claude/rules directory is fine', async () => {
    const root = tmpRepo();
    expect((await hitsFor(root, path.join(root, 'x.ts')))).toEqual([]);
  });
});

describe('path-scoped rules with a bracket class', () => {
  // With a regular expression, the many stars against one long name took longer than anyone would wait.
  it('a name pattern with many stars and sets is read in one go', async () => {
    const root = tmpRepo();
    write(root, '.claude/rules/stars.md', `---\npaths:\n  - "src/${'*a'.repeat(30)}b.ts"\n  - "src/[!x]?[b-d]*.md"\n---\nStars.`);
    const index = await buildTriggerIndex(root);
    expect(index.match(path.join(root, 'src', `${'a'.repeat(200)}.ts`))).toEqual([]);
    expect(index.match(path.join(root, 'src', `${'a'.repeat(200)}b.ts`)).length).toBe(1);
    expect(['aac.md', 'xac.md', 'aae.md', 'aad-more.md'].map((name) => index.match(path.join(root, 'src', name)).length)).toEqual([1, 0, 0, 1]);
  });

  it('an out-of-order range in paths: is matched literally instead of throwing', async () => {
    const root = tmpRepo();
    write(root, '.claude/rules/odd.md', '---\npaths:\n  - "src/[z-a]/**"\n---\nOdd rule.');
    const index = await buildTriggerIndex(root);
    expect(() => index.match(path.join(root, 'src', 'x', 'a.ts'))).not.toThrow();
    expect(index.match(path.join(root, 'src', '[z-a]', 'a.ts')).map((h) => h.body).join()).toContain('Odd rule');
  });
});
