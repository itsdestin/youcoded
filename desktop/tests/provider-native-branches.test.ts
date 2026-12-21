/**
 * A ratchet on provider branches written as `=== 'native'` / `!== 'native'`.
 *
 * WHY: the sessions that existed first were claude and native, so dozens of sites were written "native, else Claude".
 * Adding Antigravity (and any later provider) made every such `else` silently take Claude's path. The census in
 * docs/archive/investigations/2026-12-13-agy-session-provider/04-provider-branch-census.md lists them; each one was
 * either rewritten (isClaudeCode / capsOf / an exhaustive switch) or marked `AGY-SILENT-DEFAULT` with the reason.
 *
 * HOW: every comparison of anything with the literal 'native' in src/ (tests excluded) is counted per file. A file
 * may hold at most the count in provider-native-branches.allowlist.json; a file that is not listed holds none. The
 * allowlist may only SHRINK: a count above it fails (a NEW site — use isClaudeCode()/capsOf() or a switch), and a
 * count below it fails as stale (lower the number, or delete the entry) so removed sites cannot come back unseen.
 * WHY a test and not an ast-grep rule: an ast-grep rule can exempt a whole file but cannot count, and nearly every
 * file here is already on the list, so a per-file exemption would admit exactly the new sites this guards against.
 *
 * Not every hit is a provider: `runtime`, `lane`, `format` and `kind` also have a 'native' member. They are counted
 * too — the cost of a false hit is one allowlist number, the cost of a missed provider site is a silent default.
 */
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as ts from 'typescript';

const SRC = fileURLToPath(new URL('../src/', import.meta.url));
const ALLOWLIST = fileURLToPath(new URL('./provider-native-branches.allowlist.json', import.meta.url));
const COMPARISONS = new Set([ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken, ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken]);

function isNativeLiteral(n: ts.Node): boolean {
  return (ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n)) && n.text === 'native';
}

function walkFiles(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walkFiles(full, out);
    else if (/\.(ts|tsx)$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) && !e.name.endsWith('.d.ts')) out.push(full);
  }
  return out;
}

/** Number of `x === 'native'`-style comparisons in one source text (either operand order). */
export function countNativeComparisons(text: string, fileName: string): number {
  const sf = ts.createSourceFile(fileName, text, ts.ScriptTarget.Latest, true, fileName.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
  let n = 0;
  const visit = (node: ts.Node) => {
    if (ts.isBinaryExpression(node) && COMPARISONS.has(node.operatorToken.kind) && (isNativeLiteral(node.left) || isNativeLiteral(node.right))) n += 1;
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return n;
}

/**
 * WHY a text check before the parse: parsing every one of ~1,800 source files took 3-4 s alone and over 100 s with the shared machine
 * busy (a verify run timed out at 30 s). Only ~90 files contain the literal at all; a comparison with 'native' cannot exist without it.
 * (A literal spelled with escapes, `'nat\\u0069ve'`, would be missed by both; nobody writes that.)
 */
const MAY_HOLD = /(['"`])native\1/;

function census(): Record<string, number> {
  const found: Record<string, number> = {};
  for (const file of walkFiles(SRC)) {
    const text = fs.readFileSync(file, 'utf8');
    if (!MAY_HOLD.test(text)) continue;
    const count = countNativeComparisons(text, file);
    if (count > 0) found[path.relative(SRC, file).split(path.sep).join('/')] = count;
  }
  return found;
}

describe('provider branches written as a comparison with \'native\'', () => {
  it('counts the comparisons a source text holds, in either operand order and in a ternary', () => {
    expect(countNativeComparisons(`const a = p === 'native'; const b = 'native' !== p ? 1 : 2; const c = p == "native";`, 'x.ts')).toBe(3);
    expect(countNativeComparisons(`switch (p) { case 'native': break; } const d = ['native'].includes(p); const e = p === 'claude';`, 'x.ts')).toBe(0);
  });

  it('holds no more of them than the allowlist names, and none the allowlist has outgrown', () => {
    const allowed = JSON.parse(fs.readFileSync(ALLOWLIST, 'utf8')) as Record<string, number>;
    const found = census();
    const grew = Object.entries(found).filter(([f, n]) => n > (allowed[f] ?? 0)).map(([f, n]) => `${f}: ${n} (allowed ${allowed[f] ?? 0})`);
    const shrank = Object.entries(allowed).filter(([f, n]) => (found[f] ?? 0) < n).map(([f, n]) => `${f}: ${found[f] ?? 0} (allowlist says ${n})`);
    expect(grew, 'a NEW `=== \'native\'` branch: use isClaudeCode()/capsOf(provider) or an exhaustive switch, or mark it AGY-SILENT-DEFAULT with a reason and raise the number here').toEqual([]);
    expect(shrank, 'sites were removed: lower these numbers (the allowlist only shrinks)').toEqual([]);
  });
});
