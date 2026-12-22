/**
 * A ratchet on base64 conversions in the app (engine, page and shared code): every one is listed, with a reason, in
 * tests/whole-file-text.allowlist.json, and the list only shrinks.
 *
 * WHY (2026-12-21, owner report: the Files pane froze with many pictures; sweep card #378 found the same shape in 18
 * places): turning a whole file into base64 text, or back, runs on the one thread that serves every window (the engine)
 * or draws the page, so a large file freezes the app. The fix each time was to send bytes: Electron's bridge carries a
 * Uint8Array as is, and a worker can decode off the page's thread. This catches the shape when new code adds it.
 * Matched on the TypeScript syntax tree (comments and strings never count). The workbench's fake backend is exempt.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'fs';
import { join, relative, sep } from 'path';
import * as ts from 'typescript';

const SRC = join(__dirname, '..', 'src');
const ROOTS = ['main', 'renderer', 'shared'];
const EXEMPT = ['renderer/dev/workbench/'];

function files(dir: string, out: string[] = []): string[] {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) files(p, out);
    else if (/\.tsx?$/.test(e.name) && !e.name.endsWith('.d.ts')) out.push(p);
  }
  return out;
}

/** base64 conversions in one source text: x.toString('base64'), Buffer.from(x, 'base64'), atob(x), btoa(x). */
export function countConversions(text: string, name = 'x.ts'): number {
  const sf = ts.createSourceFile(name, text, ts.ScriptTarget.Latest, true);
  let n = 0;
  const visit = (node: ts.Node) => {
    if (ts.isCallExpression(node)) {
      const c = node.expression;
      const [a0, a1] = node.arguments;
      const lit = (a?: ts.Expression) => !!a && ts.isStringLiteral(a) && a.text === 'base64';
      if (ts.isPropertyAccessExpression(c) && c.name.text === 'toString' && lit(a0)) n++;
      else if (ts.isPropertyAccessExpression(c) && c.name.text === 'from' && c.expression.getText(sf) === 'Buffer' && lit(a1)) n++;
      else if (ts.isIdentifier(c) && (c.text === 'atob' || c.text === 'btoa')) n++;
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  return n;
}

describe('base64 conversions in app code', () => {
  it('recognises each conversion shape and ignores comments and strings', () => {
    expect(countConversions("buf.toString('base64'); Buffer.from(s, 'base64'); atob(s); btoa(s);")).toBe(4);
    expect(countConversions("// buf.toString('base64')\nconst t = \"atob(x)\"; buf.toString('utf8');")).toBe(0);
  });

  it('every one is on the allowlist with its exact count (a new one fails; a removed one must be struck off)', () => {
    const allow: Record<string, { count: number; reason: string }> = JSON.parse(readFileSync(join(__dirname, 'whole-file-text.allowlist.json'), 'utf8')).files;
    const found: Record<string, number> = {};
    for (const root of ROOTS) for (const f of files(join(SRC, root))) {
      const rel = relative(SRC, f).split(sep).join('/');
      if (EXEMPT.some((e) => rel.startsWith(e))) continue;
      const text = readFileSync(f, 'utf8');
      // WHY first a plain word search: building the syntax tree of every source file took over 30 s on a busy machine and timed out; only a file with one of these words can match.
      if (!/base64|atob|btoa/.test(text)) continue;
      const n = countConversions(text, f);
      if (n) found[rel] = n;
    }
    const problems: string[] = [];
    for (const [f, n] of Object.entries(found)) {
      const a = allow[f];
      if (!a) problems.push(`NEW: ${f} has ${n} base64 conversion(s). Send bytes instead (Electron IPC carries a Uint8Array; decode in a worker), or, for small bounded data, list it with a reason.`);
      else if (a.count !== n) problems.push(`${f}: ${n} found, ${a.count} listed. ${n < a.count ? 'Lower the count (the list only shrinks).' : 'A new conversion was added: send bytes instead.'}`);
    }
    for (const f of Object.keys(allow)) if (!found[f]) problems.push(`STALE: ${f} has none now — delete its entry.`);
    expect(problems, `\n${problems.join('\n')}\n`).toEqual([]);
  });
});
