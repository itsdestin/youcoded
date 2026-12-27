#!/usr/bin/env node
// Writes docs/component-and-template-list.md from the templates' own header tags and shared-components.json.
//   node scripts/component-and-template-list.mjs          write it
//   node scripts/component-and-template-list.mjs --check  fail when it is out of date
// Guard: tests/component-and-template-list.test.ts.
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const DESKTOP = join(dirname(fileURLToPath(import.meta.url)), '..');
const REPO = join(DESKTOP, '..');
const RENDERER = join(DESKTOP, 'src/renderer');
const WORKBENCH = join(RENDERER, 'dev/workbench');
export const LIST_PATH = join(REPO, 'docs/component-and-template-list.md');

/** Finished surfaces kept out of the list: they are used to check that the list is enough on its own. */
export const NOT_MODELS = new Set(['chat/context', 'chat/session-context', 'office/home']);

const read = (p) => readFileSync(p, 'utf8');
const words = (s) => (s ?? '').split(',').map((w) => w.trim()).filter(Boolean);
const rel = (p) => relative(REPO, p).split('\\').join('/');

function header(file) {
  const src = read(file);
  const comment = src.match(/^\/\*\*[\s\S]*?\*\//)?.[0] ?? '';
  const tags = [...comment.matchAll(/^ \* @(\w+) (.+)$/gm)].map((m) => [m[1], m[2].trim()]);
  return { file, src, ...Object.fromEntries(tags), questions: tags.filter(([t]) => t === 'question').map(([, q]) => q) };
}

function headers(folder) {
  const dir = join(WORKBENCH, folder);
  return readdirSync(dir).filter((f) => f.endsWith('.tsx')).sort().map((f) => header(join(dir, f)));
}

/** The names a file takes from the shared components. */
export function importedComponents(src) {
  return [...src.matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+['"][./]*(?:components\/)?ui(?:\/\w+)?['"]/g)]
    .flatMap((m) => m[1].split(',')).map((n) => n.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0]).filter(Boolean);
}

export const templates = () => headers('templates').filter((t) => t.name);
export const donts = () => headers('donts');

/**
 * The shared components drawn inside each `<X screen="name">`, read from the code: what sits between its tags, and
 * what the file's own functions named there draw. Not what else the file imports. A popup inside it counts for itself.
 */
export function componentsByScreen(src, file = 'x.tsx') {
  const shared = new Set(importedComponents(src));
  const tree = ts.createSourceFile(file, src, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const local = new Map();
  const roots = [];
  const opening = (n) => (ts.isJsxElement(n) ? n.openingElement : ts.isJsxSelfClosingElement(n) ? n : null);
  const screenOf = (n) => opening(n)?.attributes.properties.find((p) => ts.isJsxAttribute(p) && p.name.getText() === 'screen' && p.initializer && ts.isStringLiteral(p.initializer))?.initializer.text;
  const collect = (n) => {
    if (ts.isFunctionDeclaration(n) && n.name) local.set(n.name.text, n);
    if (ts.isVariableDeclaration(n) && ts.isIdentifier(n.name) && n.initializer) local.set(n.name.text, n.initializer);
    if (screenOf(n)) roots.push(n);
    ts.forEachChild(n, collect);
  };
  collect(tree);
  const result = new Map();
  for (const root of roots) {
    const found = result.get(screenOf(root)) ?? new Set();
    const seen = new Set();
    const walk = (n) => {
      if (n !== root && screenOf(n)) return;
      if (ts.isIdentifier(n) && !(ts.isPropertyAccessExpression(n.parent) && n.parent.name === n) && !ts.isJsxAttribute(n.parent)) {
        if (shared.has(n.text)) found.add(n.text);
        else if (local.has(n.text) && !seen.has(n.text)) { seen.add(n.text); walk(local.get(n.text)); }
      }
      ts.forEachChild(n, walk);
    };
    walk(root);
    result.set(screenOf(root), found);
  }
  return result;
}

function surfacesByComponent() {
  const found = new Map();
  const listed = readdirSync(join(WORKBENCH, 'screens')).map((f) => read(join(WORKBENCH, 'screens', f))).join('\n');
  const walk = (dir) => readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1)).forEach((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return walk(p);
    if (!e.name.endsWith('.tsx') || e.name.endsWith('.test.tsx')) return;
    const src = read(p);
    if (!src.includes('screen="')) return;
    for (const [screen, names] of componentsByScreen(src, p)) {
      if (NOT_MODELS.has(screen) || !listed.includes(`'${screen}'`)) continue;
      for (const name of names) found.set(name, [...new Set([...(found.get(name) ?? []), screen])]);
    }
  });
  walk(join(RENDERER, 'components'));
  return found;
}

const sharedData = () => JSON.parse(read(join(WORKBENCH, 'templates/shared-components.json')));
/** Exported from components/ui and neither listed nor skipped with a reason. */
export function unlistedComponents() {
  const { listed, skipped } = sharedData();
  const known = new Set([...listed.map((c) => c.name), ...Object.keys(skipped)]);
  return [...read(join(RENDERER, 'components/ui/index.ts')).matchAll(/export \{([^}]*)\} from/g)]
    .flatMap((m) => m[1].split(',')).map((n) => n.trim()).filter((n) => n && !known.has(n));
}

export function components() {
  const uiIndex = read(join(RENDERER, 'components/ui/index.ts'));
  const surfaces = surfacesByComponent();
  const all = templates();
  return sharedData().listed.map((c) => {
    const from = [...uiIndex.matchAll(/export \{([^}]*)\} from '\.\/(\w+)'/g)].find((m) => m[1].split(',').some((n) => n.trim() === c.name))?.[2];
    const file = from && ['tsx', 'ts'].map((x) => join(RENDERER, 'components/ui', `${from}.${x}`)).find(existsSync);
    return {
      ...c, file,
      pictures: c.picture ? [c.picture] : all.filter((t) => importedComponents(t.src).includes(c.name)).slice(0, 2).map((t) => words(t.picture)[0]),
      surfaces: (surfaces.get(c.name) ?? []).slice(0, 3),
    };
  });
}

export function buildList() {
  const code = (list) => list.map((w) => `\`${w}\``).join(', ');
  const line = (parts) => `- ${parts.filter(Boolean).join(' · ')}`;
  const entry = (t) => line([
    `**${t.name}**: ${t.job}`, `Picture: ${code(words(t.picture))}`, `Copy: \`${rel(t.file)}\``,
    `Use instead of: ${t.instead}`, `Real surfaces: ${code(words(t.surfaces))}`, `Mistake: \`${t.dont}\``,
    t.approved === 'yes' ? 'Approved' : 'Not approved yet', t.basis, ...t.questions.map((q) => `Open question: ${q}`),
  ]);
  const all = templates();
  return `# Components and surface templates

Made by \`desktop/scripts/component-and-template-list.mjs\`; do not edit. See a picture: \`node scripts/shoot/shoot.mjs <name>\` (add \`#phone\` for phone width). Copy only from the files named here, never from \`donts/\`.

“Approved” means Destin approved the look: copy it as it is. An open question beside it does not change the look. “Not approved yet” is drawn from the app’s own components, and its open question says what he has not decided.

Some pictures show a look he has picked that the shared components do not have yet (\`templates/decided-looks.css\` says which). Use the component the way the template does and do not restyle it: a new screen gets the look when the component does. Where a real surface looks different from an approved picture, follow the picture.

## Surface templates

${all.filter((t) => t.kind === 'surface template').map(entry).join('\n')}

## Components

${all.filter((t) => t.kind === 'component').map(entry).join('\n')}

Shared, imported from \`components/ui\`:

${components().map((c) => line([
    `**${c.name}**: ${c.job}`, c.pictures.length ? `Picture: ${code(c.pictures)}` : '', `File: \`${c.file ? rel(c.file) : 'MISSING'}\``,
    `Use instead of: ${c.instead}`, c.surfaces.length ? `Real surfaces: ${code(c.surfaces)}` : '',
  ])).join('\n')}

## Mistakes Destin corrected

${donts().map((d) => line([`**${d.dont}**: ${d.mistake}`, `Picture: \`${d.picture}\``, `Destin: ${d.said}`, `Copy this instead: ${code(words(d.copy))}`])).join('\n')}
`;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const text = buildList();
  if (!process.argv.includes('--check')) writeFileSync(LIST_PATH, text);
  else if (!existsSync(LIST_PATH) || read(LIST_PATH) !== text) {
    console.error('docs/component-and-template-list.md is out of date: run node scripts/component-and-template-list.mjs from desktop/');
    process.exit(1);
  }
}
