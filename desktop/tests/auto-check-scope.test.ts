import { describe, expect, it } from 'vitest';
import { checkedDespiteAutoEdit } from '../src/main/harness/auto-check-scope';

const edit = (p: string, tool = 'Edit') => checkedDespiteAutoEdit(tool, p, { file_path: p });
const fetched = (url: string) => checkedDespiteAutoEdit('WebFetch', 'example.com', { url });

describe('helper hires', () => {
  it('checks a helper that can change things', () => {
    expect(checkedDespiteAutoEdit('Task', 'read-write:/p', {})).toBe(true);
    expect(checkedDespiteAutoEdit('Task', 'read-write:file:x@1', {})).toBe(true);
  });
  it('leaves read-only hires and listing alone', () => {
    expect(checkedDespiteAutoEdit('Task', 'read-only:/p', {})).toBe(false);
    expect(checkedDespiteAutoEdit('Task', undefined, { list: true })).toBe(false);
  });
});

describe('edits to files that run later or steer assistants', () => {
  it.each([
    '.git/hooks/pre-commit', '/p/.husky/pre-push', '.claude/settings.json', 'a/b/.youcoded/x.json',
    '.vscode/tasks.json', '.mcp.json', 'sub/.npmrc', '/home/u/.bashrc', '.zshenv', '.profile',
    '/home/u/.config/fish/config.fish', 'AGENTS.md', 'deep/er/CLAUDE.md', 'claude.MD', '.GIT/config',
    'C:\\p\\.Claude\\settings.json', 'CLAUDE.md.', 'CLAUDE.local.md', '.envrc', '.gitconfig',
    'Microsoft.PowerShell_profile.ps1',
  ])('checks %s', (p) => {
    expect(edit(p)).toBe(true);
    expect(edit(p, 'Write')).toBe(true);
    expect(edit(p, 'MakeDocument')).toBe(true);
  });
  it.each(['src/a.ts', '.gitignore', '.github/workflows/ci.yml', 'claude.md.bak', 'docs/git/x.md', 'profile.txt', 'notes.docx'])(
    'leaves %s alone', (p) => expect(edit(p)).toBe(false));
  it('reads the path from the input when there is no subject', () => {
    expect(checkedDespiteAutoEdit('Write', undefined, { file_path: '.git/config' })).toBe(true);
  });
  it('only applies to tools that write', () => {
    expect(checkedDespiteAutoEdit('Read', 'CLAUDE.md', { file_path: 'CLAUDE.md' })).toBe(false);
  });
});

describe('web addresses', () => {
  it.each(['https://example.com', 'http://www.example.com/docs/page.html', 'https://example.com:8443/a', `https://example.com/${'a'.repeat(99)}`])(
    'opens a plain address freely: %s', (u) => expect(fetched(u)).toBe(false));
  it.each([
    'https://example.com/?q=1', 'https://example.com/?', 'https://example.com/#x', 'https://u@example.com/', 'https://u:p@example.com/',
    'https://@example.com/', 'ftp://example.com/', 'file:///etc/hosts', 'http://127.0.0.1/', 'http://0x7f000001/', 'http://[::1]/',
    'http://localhost:3000/', 'http://app.localhost/', 'http://router/', 'http://nas.local/', 'http://db.internal/',
    `https://example.com/${'a'.repeat(100)}`, `https://${'a'.repeat(60)}.${'b'.repeat(30)}.com/`, 'example.com', '',
  ])('checks %s', (u) => expect(fetched(u)).toBe(true));
  it('checks a fetch with no address', () => expect(checkedDespiteAutoEdit('WebFetch', undefined, null)).toBe(true));
});

describe('everything else', () => {
  it.each(['Read', 'Glob', 'Grep', 'WebSearch', 'TodoWrite', 'Bash', 'mcp__x__send'])('%s is not added here', (t) => {
    expect(checkedDespiteAutoEdit(t, 'x', {})).toBe(false);
  });
});
