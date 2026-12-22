// Loads the production attention classifier for these probes by compiling the .ts in memory (the
// package is commonjs), so there is no copy to drift.
import fs from 'node:fs';
import path from 'node:path';
import url from 'node:url';
import ts from 'typescript';

const here = path.dirname(url.fileURLToPath(import.meta.url));
const src = fs.readFileSync(path.join(here, '..', 'src', 'shared', 'attention-classifier.ts'), 'utf8');
const { outputText } = ts.transpileModule(src, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
});
export const classifier = await import(
  'data:text/javascript;base64,' + Buffer.from(outputText).toString('base64')
);
