import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  extractComments, tokensInComment, extractMarkdownRefs, claudeFileRefs, loadAllowlist,
  makeResolver, checkCommentRefs, checkMarkdown, checkHooks, listFiles,
} from '../scripts/hygiene-check.mjs';

// Stale-notes check over a tiny app repo in a temp folder (no git, no workspace: the app-CI shape).
let root: string;
const put = (rel: string, body: string) => {
  fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
  fs.writeFileSync(path.join(root, rel), body);
};
const files = () => listFiles(root);

beforeAll(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'hygiene-'));
  put('desktop/src/main/real.ts', 'export {}\n');
  put('desktop/tests/real.test.ts', '\n');
  put('docs/real.md', '# real\n');
  put('app/src/main/java/com/x/Real.kt', '\n');
});
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));

describe('comment extraction', () => {
  it('reads line and block comments, ignores URLs and strings of code', () => {
    const src = 'const a = 1; // see main/real.ts\nconst u = "http://x.test/a.ts";\n/* block\n * docs/real.md\n */\n';
    const text = extractComments(src, '.ts').map((c) => c.text).join('|');
    expect(text).toContain('main/real.ts');
    expect(text).toContain('docs/real.md');
    expect(text).not.toContain('x.test');
  });
  it('shell comments start with #, shebang is not one', () => {
    expect(extractComments('#!/bin/bash\n# uses lib/a.sh\n', '.sh').map((c) => c.text)).toEqual(['uses lib/a.sh']);
  });
});

describe('tokens in a comment', () => {
  const toks = (t: string) => tokensInComment(t).map((x) => x.token);
  it('finds paths, bare Kotlin/TS names and "Pinned by" tests', () => {
    expect(toks('see docs/foo.md and Bar.kt and renderer/x.tsx')).toEqual(expect.arrayContaining(['docs/foo.md', 'Bar.kt', 'renderer/x.tsx']));
    expect(tokensInComment('Pinned by tests/foo.test.ts').some((t) => t.kind === 'pinned' && t.token === 'tests/foo.test.ts')).toBe(true);
  });
  it('splits "a.ts/b.ts" into two files and ignores URLs', () => {
    expect(toks('a.ts/b.ts')).toEqual(expect.arrayContaining(['a.ts', 'b.ts']));
    expect(toks('https://github.com/x/y/blob/z.ts')).toEqual([]);
  });
});

describe('check 1: comment references', () => {
  it('flags a dead path and a dead "Pinned by", passes live ones, names file:line', () => {
    put('desktop/src/main/a.ts', [
      '// live: main/real.ts and Real.kt and tests/real.test.ts',
      '// dead: main/gone.ts',
      '// Pinned by tests/missing.test.ts',
      'export {}',
    ].join('\n'));
    const r = checkCommentRefs({ appRoot: root, resolver: makeResolver({ appRoot: root, appFiles: files() }), allowlist: [] });
    const mine = r.misses.filter((m: any) => m.file === 'desktop/src/main/a.ts').map((m: any) => `${m.line}:${m.token}`);
    expect(mine).toEqual(['2:main/gone.ts', '3:tests/missing.test.ts']);
  });
  it('still reports a dead path beside loose words like "old", but not one plainly called deleted', () => {
    put('desktop/src/main/hist.ts', '// see main/gone-a.ts for the old behaviour\n// an unrelated old note\n// main/gone-b.ts was deleted\nexport {}\n');
    const r = checkCommentRefs({ appRoot: root, resolver: makeResolver({ appRoot: root, appFiles: files() }), allowlist: [] });
    const mine = r.misses.filter((m: any) => m.file.endsWith('hist.ts')).map((m: any) => m.token);
    expect(mine).toEqual(['main/gone-a.ts']);
  });
  it('skips workspace-only paths when no workspace is beside the app repo, fails them otherwise-missing', () => {
    put('desktop/src/main/b.ts', '// see docs/active/plans/x.md and docs/real.md\nexport {}\n');
    const r = checkCommentRefs({ appRoot: root, resolver: makeResolver({ appRoot: root, appFiles: files(), workspace: null }), allowlist: [] });
    expect(r.misses.filter((m: any) => m.file.endsWith('b.ts'))).toEqual([]);
    expect(r.skipped).toBeGreaterThan(0);
  });
  it('resolves workspace paths when the workspace is present', () => {
    const ws = fs.mkdtempSync(path.join(os.tmpdir(), 'hygiene-ws-'));
    fs.mkdirSync(path.join(ws, 'docs', 'active', 'plans'), { recursive: true });
    fs.writeFileSync(path.join(ws, 'docs', 'active', 'plans', 'x.md'), '');
    const rs = makeResolver({ appRoot: root, appFiles: files(), workspace: ws });
    expect(rs.resolve('docs/active/plans/x.md')).toBe('ok');
    expect(rs.resolve('docs/active/plans/nope.md')).toBe('missing');
    fs.rmSync(ws, { recursive: true, force: true });
  });
  it('an allowlist entry silences exactly its token', () => {
    put('desktop/src/main/c.ts', '// example: main/made-up.ts\nexport {}\n');
    const rv = makeResolver({ appRoot: root, appFiles: files() });
    expect(checkCommentRefs({ appRoot: root, resolver: rv, allowlist: [] }).misses.some((m: any) => m.token === 'main/made-up.ts')).toBe(true);
    expect(checkCommentRefs({ appRoot: root, resolver: rv, allowlist: [{ token: 'main/made-up.ts', reason: 'example' }] }).misses.some((m: any) => m.token === 'main/made-up.ts')).toBe(false);
  });
});

describe('allowlist file', () => {
  it('an entry with no reason is itself an error', () => {
    const f = path.join(root, 'al.json');
    fs.writeFileSync(f, JSON.stringify({ refs: [{ token: 'x.ts' }, { token: 'y.ts', reason: 'why' }] }));
    const { errors } = loadAllowlist(f);
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/x\.ts.*no "reason"/);
  });
  it('the committed allowlist is well-formed', () => {
    expect(loadAllowlist().errors).toEqual([]);
  });
});

describe('resolver: sibling repos, bare names, user-machine paths', () => {
  it('skips a sibling-repo path when no checkout is present, resolves it when one is', () => {
    const none = makeResolver({ appRoot: root, appFiles: files(), workspace: null, siblingBases: [] });
    expect(none.resolve('wecoded-marketplace/worker/src/a.ts', 'desktop/src/x.ts')).toBe('skipped');
    const sib = fs.mkdtempSync(path.join(os.tmpdir(), 'hygiene-sib-'));
    fs.mkdirSync(path.join(sib, 'wecoded-marketplace/worker/src'), { recursive: true });
    fs.writeFileSync(path.join(sib, 'wecoded-marketplace/worker/src/a.ts'), '');
    const some = makeResolver({ appRoot: root, appFiles: files(), workspace: null, siblingBases: [sib] });
    expect(some.resolve('wecoded-marketplace/worker/src/a.ts', 'x.ts')).toBe('ok');
    expect(some.resolve('wecoded-marketplace/worker/src/gone.ts', 'x.ts')).toBe('missing');
    expect(some.resolve('a.ts', 'x.ts')).toBe('ok'); // a bare name that only a sibling repo has
    expect(some.resolve('nowhere.ts', 'x.ts')).toBe('missing');
    fs.rmSync(sib, { recursive: true, force: true });
  });
  it('resolves a bare file name by its unique name anywhere in the app', () => {
    expect(makeResolver({ appRoot: root, appFiles: files(), workspace: null, siblingBases: [] }).resolve('real.ts', 'docs/x.md')).toBe('ok');
  });
  it('does not report user-machine paths or scheme-less URLs', () => {
    put('desktop/src/main/um.ts', '// reads toolkit-state/config.json and superpowers/commands/x.md\n// see raw.githubusercontent.com/o/r/master/i.json\nexport {}\n');
    put('docs/um.md', '`raw.githubusercontent.com/o/r/i.json` `toolkit-state/config.json`\n');
    const resolver = makeResolver({ appRoot: root, appFiles: files(), workspace: null, siblingBases: [] });
    expect(checkCommentRefs({ appRoot: root, resolver, allowlist: [] }).misses.filter((m: any) => m.file.endsWith('um.ts'))).toEqual([]);
    expect(checkMarkdown({ appRoot: root, resolver, files: files(), allowlist: [] }).misses.filter((m: any) => m.file.endsWith('um.md'))).toEqual([]);
  });
});

describe('check 2: markdown links and backticked paths', () => {
  it('extracts links and code paths, skipping fenced blocks, URLs and anchors', () => {
    const md = '[a](docs/real.md#x) [b](https://x.test) [c](#top)\n`desktop/src/main/real.ts`\n```\n`fenced/skip.md`\n```\n';
    expect(extractMarkdownRefs(md).map((r: any) => r.token)).toEqual(['docs/real.md', 'desktop/src/main/real.ts']);
  });
  it('flags a dead relative link and a dead backticked path with file:line, passes live ones', () => {
    put('docs/page.md', '[ok](real.md)\n[dead](gone.md)\n`desktop/src/main/real.ts` `desktop/src/main/dead.ts`\n');
    const r = checkMarkdown({ appRoot: root, resolver: makeResolver({ appRoot: root, appFiles: files() }), files: files(), allowlist: [] });
    const mine = r.misses.filter((m: any) => m.file === 'docs/page.md').map((m: any) => `${m.line}:${m.token}`);
    expect(mine).toEqual(['2:gone.md', '3:desktop/src/main/dead.ts']);
  });
  it('leaves CHANGELOG.md alone (history names files that were later deleted)', () => {
    put('CHANGELOG.md', 'removed `desktop/src/main/old-thing.ts`\n');
    const r = checkMarkdown({ appRoot: root, resolver: makeResolver({ appRoot: root, appFiles: files() }), files: files(), allowlist: [] });
    expect(r.misses.some((m: any) => m.file === 'CHANGELOG.md')).toBe(false);
  });
});

describe('check 3: hook scripts read only what something writes', () => {
  it('finds the ~/.claude files a script names and whether it writes them', () => {
    const refs = claudeFileRefs([
      'A="$HOME/.claude/.sync-status"',
      'cat "$A"',
      'printf x > "$HOME/.claude/.context-$' + '{SID}"', // split so the linter does not read it as a stray template
      '# ~/.claude/.in-a-comment',
      "const p = path.join(home,'.claude','.usage-cache.json'); fs.writeFileSync(p, 'x')",
    ].join('\n'));
    expect(refs.map((r: any) => [r.name, r.writes])).toEqual([['.sync-status', false], ['.context-', true], ['.usage-cache.json', true]]);
  });
  it('flags a read with no writer, passes one the app writes, one a sibling hook writes, and a Claude-owned one', () => {
    put('desktop/hook-scripts/reader.sh', [
      'A="$HOME/.claude/.orphan"', 'cat "$A"',
      'B="$HOME/.claude/.app-written"', 'cat "$B"',
      'C="$HOME/.claude/.sibling-written"', 'cat "$C"',
      'D="$HOME/.claude/settings.json"', 'cat "$D"',
      'E="$HOME/.claude/.written-later"', 'cat "$E"',
    ].join('\n'));
    put('desktop/hook-scripts/writer.sh', 'echo x > "$HOME/.claude/.sibling-written"\n');
    put('desktop/src/main/w.ts', "fs.writeFileSync(path.join(home, '.claude', '.app-written'), 'x');\n");
    put('desktop/src/main/later.ts', `const KEPT = path.join(home, '.claude', '.written-later');\n${'\n'.repeat(20)}atomicWriteSync(KEPT, 'x');\n`);
    const r = checkHooks({ appRoot: root, files: files(), allowlist: [] });
    expect(r.misses.map((m: any) => `${m.file}:${m.line}:${m.token}`)).toEqual(['desktop/hook-scripts/reader.sh:1:.orphan']);
  });
  it('a mention only in a comment is not a writer', () => {
    put('desktop/hook-scripts/r2.sh', 'A="$HOME/.claude/.only-commented"\ncat "$A"\n');
    put('desktop/src/main/w2.ts', "// mkdir .only-commented\nexport {}\n");
    const r = checkHooks({ appRoot: root, files: files(), allowlist: [] });
    expect(r.misses.some((m: any) => m.token === '.only-commented')).toBe(true);
  });
  it("a function's own variable of the same name as one written elsewhere is not a writer", () => {
    put('desktop/hook-scripts/r3.sh', 'A="$HOME/.claude/.nobody-writes"\ncat "$A"\n');
    put('desktop/src/main/w3.ts', `function a() {\n  const p = '.nobody-writes';\n  return p;\n}\n${'\n'.repeat(20)}function b(p) {\n  fs.mkdirSync(p);\n}\n`);
    const r = checkHooks({ appRoot: root, files: files(), allowlist: [] });
    expect(r.misses.some((m: any) => m.token === '.nobody-writes')).toBe(true);
  });
});
