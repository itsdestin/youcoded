// Loads the PRODUCTION attention classifier (src/shared/attention-classifier.ts) for the
// probe scripts in this folder.
// WHY (2026-12 hygiene): the probes used to keep hand copies of the spinner regex and
// classifier, and the copies drifted from production. desktop/package.json is "commonjs", so
// Node cannot load the ES-module .ts file directly; the TypeScript compiler (a devDependency)
// strips the types in memory and we import the result.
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
