import { readdirSync, readFileSync, statSync } from 'fs';
import { join, relative } from 'path';
import ts from 'typescript';
import { describe, it, expect } from 'vitest';
import { budgetCpuPerTest, CPU_BOUND_WALL_LIMIT_MS } from './helpers/cpu-budget';

// TSX never type-checks a hyphenated attribute, so an `aria-*` on a component that does not accept it is
// silently dropped. This asks the type checker, for each one in the renderer, whether the component's props
// have it (directly, spread HTML attributes, or index signature); one reaching the element only through
// untyped `...rest` is flagged too. A declared but unforwarded prop is not caught.
const DESKTOP = join(__dirname, '..');
const RENDERER = join(DESKTOP, 'src', 'renderer');
// A component tag with an aria-* attribute somewhere in its opening tag — only these files are
// handed to the checker (the rest of the renderer comes in through their imports).
const CANDIDATE = /<[A-Z][\w.]*\b[^>]*\baria-[a-z]+=/;

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    if (statSync(full).isDirectory()) return walk(full);
    return full.endsWith('.tsx') && !full.endsWith('.test.tsx') ? [full] : [];
  });
}

function compilerOptions(): ts.CompilerOptions {
  const cfg = ts.getParsedCommandLineOfConfigFile(join(DESKTOP, 'tsconfig.json'), {}, {
    ...ts.sys, onUnRecoverableConfigFileDiagnostic: (d) => { throw new Error(ts.flattenDiagnosticMessageText(d.messageText, '\n')); },
  });
  return { ...cfg!.options, noEmit: true };
}

/** `file:line <Tag aria-x>` for every aria-* prop whose component's props do not have it. */
function droppedAriaProps(program: ts.Program, files: string[]): string[] {
  const checker = program.getTypeChecker();
  const out: string[] = [];
  for (const f of files) {
    const sf = program.getSourceFile(f);
    if (!sf) continue;
    const visit = (n: ts.Node): void => {
      if ((ts.isJsxOpeningElement(n) || ts.isJsxSelfClosingElement(n)) && /^[A-Z]/.test(n.tagName.getText(sf).split('.').pop() ?? '')) {
        const props = checker.getContextualType(n.attributes);
        for (const a of n.attributes.properties) {
          if (!ts.isJsxAttribute(a)) continue;
          const name = a.name.getText(sf);
          if (!name.startsWith('aria-')) continue;
          const accepted = !!props && (!!props.getProperty(name)
            || (props.isUnion() && props.types.every((t) => !!t.getProperty(name)))
            || !!checker.getIndexInfoOfType(props, ts.IndexKind.String));
          if (!accepted) out.push(`${relative(DESKTOP, f).split('\\').join('/')}:${sf.getLineAndCharacterOfPosition(a.getStart(sf)).line + 1} <${n.tagName.getText(sf)} ${name}>`);
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }
  return out;
}

// Building the type checker is ~10 s of pure CPU, so it is budgeted in CPU time (cpu-budget.ts).
const CHECKER_CPU_BUDGET_MS = 60_000;

describe('aria-* props on components', { timeout: CPU_BOUND_WALL_LIMIT_MS }, () => {
  budgetCpuPerTest(CHECKER_CPU_BUDGET_MS);
  it('the scan flags a component without the prop and passes one that takes HTML attributes', () => {
    // Self-test on a file that exists only in memory, so the guard cannot go blind unnoticed.
    const probe = join(RENDERER, '__aria-probe__.tsx');
    const source = [
      "import React from 'react';",
      'function Plain({ title }: { title: string }) { return <div>{title}</div>; }',
      'function Forwards(props: React.HTMLAttributes<HTMLDivElement>) { return <div {...props} />; }',
      'export const A = () => <><Plain title="x" aria-label="lost" /><Forwards aria-label="kept" /></>;',
    ].join('\n');
    const options = compilerOptions();
    const host = ts.createCompilerHost(options);
    const read = host.getSourceFile.bind(host);
    // WHY: TypeScript normalizes Windows paths to forward slashes before asking the host.
    // Both spellings must reach the virtual fixture, or the guard's self-test sees no source.
    const isProbe = (name: string) => name.replaceAll('\\', '/') === probe.replaceAll('\\', '/');
    host.getSourceFile = (name, lang, ...rest) => (isProbe(name) ? ts.createSourceFile(name, source, lang, true, ts.ScriptKind.TSX) : read(name, lang, ...rest));
    host.fileExists = ((exists) => (name: string) => isProbe(name) || exists(name))(host.fileExists.bind(host));
    expect(host.getSourceFile(probe.replaceAll('/', '\\'), ts.ScriptTarget.Latest)?.text).toBe(source);
    const program = ts.createProgram([probe], options, host);
    expect(droppedAriaProps(program, [probe])).toEqual(['src/renderer/__aria-probe__.tsx:4 <Plain aria-label>']);
  });

  it('no aria-* prop in the renderer is written on a component that drops it', () => {
    const files = walk(RENDERER).filter((f) => CANDIDATE.test(readFileSync(f, 'utf8')));
    expect(files.length, 'non-vacuity: components with aria props exist').toBeGreaterThan(10);
    const program = ts.createProgram(files, compilerOptions());
    const dropped = droppedAriaProps(program, files);
    expect(dropped, `These aria-* props are written on components whose props do not take them, so they vanish:\n  ${dropped.join('\n  ')}\n\n`
      + 'Add the prop to the component (and pass it to the element that should carry it), or put it on that element directly.').toEqual([]);
  });
});
