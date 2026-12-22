/**
* A ratchet on branches written `=== 'native'` / `!== 'native'`: "native, else Claude" silently gives
* any other provider (Antigravity) Claude's path. Use isClaudeCode()/capsOf() or an exhaustive switch,
* or mark `AGY-SILENT-DEFAULT` with a reason. Comparisons are counted per file in src/ against
* provider-native-branches.allowlist.json, which may only shrink (too high and too low both fail). Other
* unions with a 'native' member are counted too. A test because an ast-grep rule cannot count.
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

/** A text check before the parse: parsing every source file takes over 100 s on a busy machine, and a
*  comparison with 'native' cannot exist without the literal. */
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
