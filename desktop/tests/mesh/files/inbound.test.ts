// Every inbound-file check of design 5.7 / section 8, one directed test each. Each test is written so that removing its rule makes it fail
// (the mutation notes name the line to delete).
import { describe, expect, it } from 'vitest';
import { EXEC_RULES, NEVER_SYNC_INBOUND, execRule, foldComponent, neverSyncRule, parseLsTree, safeCopyLabel, scanTree, unsafeNameReason, type TreeEntry } from '../../../src/main/mesh/files/inbound';

const file = (p: string, extra: Partial<TreeEntry> = {}): TreeEntry => ({ mode: '100644', type: 'blob', oid: 'a'.repeat(40), size: 10, path: p, ...extra });

describe('unsafe names (G-1: nothing may be written outside the project or into git/app folders)', () => {
  const bad: Array<[string, string]> = [
    ['.git/hooks/pre-commit', 'git folder'], ['sub/.git/config', 'nested git folder'], ['.GIT/x', 'upper case'], ['.Git/x', 'mixed case'],
    ['.git /x', 'trailing space'], ['.git./x', 'trailing dot'], ['.git::$INDEX_ALLOCATION/x', 'NTFS stream'], ['.git:stream/x', 'NTFS stream 2'],
    ['git~1/x', '8.3 short name'], ['GIT~1/x', '8.3 short name upper'], ['.g\u200cit/x', 'HFS+ ignorable'], ['.git\u200d/x', 'HFS+ ignorable end'],
    ['.\uff27it/x', 'full-width look-alike (NFKC)'],
    ['.youcoded/sync.git/config', 'app folder'], ['.YouCoded/x', 'app folder case'], ['YOUCOD~1/x', 'app folder short name'],
    ['../escape.txt', 'dot-dot'], ['a/../../b', 'dot-dot inside'], ['./a', 'dot'], ['/etc/passwd', 'absolute'], ['a\\b', 'backslash'], ['C:/x', 'drive'],
    ['a//b', 'empty component'], ['', 'empty'], ['a\0b', 'NUL'],
    ['node_modules/x/index.js', 'skipped folder'], ['build/out.js', 'skipped folder 2'], ['a/__pycache__/x.pyc', 'skipped folder nested'],
    ['x'.repeat(1100), 'too long'],
  ];
  for (const [p, why] of bad) it(`refuses ${JSON.stringify(p.length > 40 ? p.slice(0, 20) + '...' : p)} (${why})`, () => { expect(unsafeNameReason(p)).not.toBeNull(); });
  const good = ['a.txt', 'docs/readme.md', 'build', '.gitignore', '.github/workflows/ci.yml', 'my.git/x', 'gitignore/x', 'a b/c d.txt', 'ünï/çödé.md'];
  for (const p of good) it(`allows ${p}`, () => { expect(unsafeNameReason(p)).toBeNull(); });
  it('a FILE named like a skipped folder is allowed (only folders are skipped)', () => { expect(unsafeNameReason('docs/build')).toBeNull(); });
  it('folding sees through case, form and trailing marks', () => { expect(foldComponent('.GIT. ')).toBe('.git'); expect(foldComponent('Ａ')).toBe('a'); });
});

describe('links and special entries are never materialised (CVE-2024-32002 family)', () => {
  it('a symlink makes the tip refused', () => {
    const s = scanTree([file('link', { mode: '120000' })]);
    expect(s.issues.map((i) => i.code)).toEqual(['link']);
  });
  it('a gitlink / submodule makes the tip refused', () => {
    expect(scanTree([file('mod', { mode: '160000', type: 'commit' })]).issues.map((i) => i.code)).toEqual(['link']);
  });
  it('an unexpected file mode is refused, not guessed at', () => { expect(scanTree([file('x', { mode: '100664' })]).issues[0].code).toBe('unsafe-name'); });
  it('regular and executable files pass', () => { expect(scanTree([file('a'), file('b', { mode: '100755' })]).issues).toEqual([]); });
});

describe('size and shape caps', () => {
  it('a file over the cap is refused on import', () => { expect(scanTree([file('big.bin', { size: 101 })], { maxFileBytes: 100 }).issues.map((i) => i.code)).toEqual(['too-big']); });
  it('a file at the cap passes', () => { expect(scanTree([file('ok.bin', { size: 100 })], { maxFileBytes: 100 }).issues).toEqual([]); });
  it('folders nested too deep are refused', () => { expect(scanTree([file(Array(70).fill('d').join('/') + '/f')]).issues.some((i) => i.code === 'too-deep')).toBe(true); });
});

describe('case and form collisions (only where the file system folds names)', () => {
  it('two entries that differ by case collide where names fold', () => {
    const s = scanTree([file('A.txt'), file('a.txt')], { foldsNames: true });
    expect(s.issues.map((i) => i.code)).toContain('collision');
  });
  it('NFC and NFD forms collide', () => { expect(scanTree([file('\u00e9.txt'), file('e\u0301.txt')], { foldsNames: true }).issues.length).toBeGreaterThan(0); });
  it('a file and a folder of the same folded name collide', () => { expect(scanTree([file('Docs'), file('docs/x')], { foldsNames: true }).issues.length).toBeGreaterThan(0); });
  it('the same entries are fine where names do not fold (Linux)', () => { expect(scanTree([file('A.txt'), file('a.txt')], { foldsNames: false }).issues).toEqual([]); });
});

describe('never-sync paths are dropped inbound, case-insensitively (G-7, D-11)', () => {
  for (const r of NEVER_SYNC_INBOUND) {
    it(`${r.id}: ${r.pattern}`, () => {
      expect(neverSyncRule(r.sample)).not.toBeNull();
      expect(neverSyncRule(r.sample.toUpperCase())).not.toBeNull();       // Prod.ENV style
      expect(neverSyncRule(`sub/dir/${r.sample}`)).not.toBeNull();         // anywhere in the tree
      const copy = r.sample.replace(/(\.[^./]*)?$/, ' (from Laptop, 2026-07-03)$1');
      expect(neverSyncRule(copy)).not.toBeNull();                          // and as a conflict copy
    });
  }
  it('ordinary files are not secrets', () => { for (const p of ['readme.md', 'src/env.ts', 'keynote.md', 'monkey.txt', 'docs/credentials-howto.md'.replace('credentials-howto', 'cred')]) expect(neverSyncRule(p)).toBeNull(); });
  it('an incoming .env is dropped from the scan (kept in history, not written) and listed', () => {
    const s = scanTree([file('.env'), file('Prod.ENV'), file('a.txt')]);
    expect(s.dropped).toEqual(['.env', 'Prod.ENV']);
    expect(s.issues).toEqual([]);
  });
});

describe('files that execute are named (held for confirmation, never applied silently)', () => {
  for (const r of EXEC_RULES) it(`${r.id}: ${r.sample}`, () => {
    expect(execRule(r.sample)).toBe(r.id);
    expect(execRule(r.sample.toUpperCase())).toBe(r.id);
  });
  it('a crafted .claude/settings.json (hooks) is listed as executing', () => {
    const s = scanTree([file('.claude/settings.json'), file('a.txt')]);
    expect(s.exec).toEqual([{ path: '.claude/settings.json', rule: 'claude' }]);
  });
  it('.mcp.json and .envrc are DROPPED (never-sync) rather than held', () => {
    const s = scanTree([file('.mcp.json'), file('.envrc')]);
    expect(s.dropped.sort()).toEqual(['.envrc', '.mcp.json']); expect(s.exec).toEqual([]);
  });
  it('a conflict COPY of an executing file does not execute, so a held file never needs a second approval for its copy', () => {
    expect(execRule('.claude/settings (from Laptop, 2026-07-03).json')).toBeNull();
  });
  it('ordinary files are not executing', () => { expect(execRule('src/claude.ts')).toBeNull(); expect(execRule('docs/vscode.md')).toBeNull(); });
});

describe('parsing and labels', () => {
  it('reads git ls-tree -r -l -z records, spaces in names included', () => {
    const out = '100644 blob ' + 'a'.repeat(40) + '      12\tdir/a b.txt\x00100755 blob ' + 'b'.repeat(40) + '       3\trun.sh\0';
    expect(parseLsTree(out)).toEqual([
      { mode: '100644', type: 'blob', oid: 'a'.repeat(40), size: 12, path: 'dir/a b.txt' },
      { mode: '100755', type: 'blob', oid: 'b'.repeat(40), size: 3, path: 'run.sh' },
    ]);
  });
  it('an unreadable listing is an error, not a guess', () => { expect(() => parseLsTree('garbage\0')).toThrow(); });
  it('a device name used in a copy name is cleaned and capped', () => {
    expect(safeCopyLabel('../../etc/passwd')).not.toContain('/');
    expect(safeCopyLabel('a'.repeat(100)).length).toBe(40);
    expect(safeCopyLabel('(x)')).not.toMatch(/[()]/);
    expect(safeCopyLabel('...')).toBe('device');
  });
});
