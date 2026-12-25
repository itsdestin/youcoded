#!/usr/bin/env node
// Writes docs/component-and-template-list.md from the templates' own header tags and shared-components.json.
//   node scripts/component-and-template-list.mjs          write it
//   node scripts/component-and-template-list.mjs --check  fail when it is out of date
// Guard: tests/component-and-template-list.test.ts.
import { existsSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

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
  return { file, src, ...Object.fromEntries([...comment.matchAll(/^ \* @(\w+) (.+)$/gm)].map((m) => [m[1], m[2].trim()])) };
}

function headers(folder) {
  const dir = join(WORKBENCH, folder);
  return readdirSync(dir).filter((f) => f.endsWith('.tsx')).sort().map((f) => header(join(dir, f)));
}

/** The names a file takes from the shared components. */
export function importedComponents(src) {
  return [...src.matchAll(/import\s+(?:type\s+)?\{([^}]*)\}\s+from\s+'[./]*(?:components\/)?ui(?:\/\w+)?'/g)]
    .flatMap((m) => m[1].split(',')).map((n) => n.trim().replace(/^type\s+/, '').split(/\s+as\s+/)[0]).filter(Boolean);
}

export const templates = () => headers('templates').filter((t) => t.name);
export const donts = () => headers('donts');

/** Popups whose own file draws with a component: `<Dialog screen="…">` beside the import. */
function surfacesByComponent() {
  const found = new Map();
  const listed = readdirSync(join(WORKBENCH, 'screens')).map((f) => read(join(WORKBENCH, 'screens', f))).join('\n');
  const walk = (dir) => readdirSync(dir, { withFileTypes: true }).sort((a, b) => (a.name < b.name ? -1 : 1)).forEach((e) => {
    const p = join(dir, e.name);
    if (e.isDirectory()) return walk(p);
    if (!e.name.endsWith('.tsx') || e.name.endsWith('.test.tsx')) return;
    const src = read(p);
    const screen = src.match(/\bscreen="([^"]+)"/)?.[1];
    if (!screen || NOT_MODELS.has(screen) || !listed.includes(`'${screen}'`)) return;
    for (const name of new Set(importedComponents(src))) found.set(name, [...(found.get(name) ?? []), screen]);
  });
  walk(join(RENDERER, 'components'));
  return found;
}

export function components() {
  const uiIndex = read(join(RENDERER, 'components/ui/index.ts'));
  const surfaces = surfacesByComponent();
  const all = templates();
  return JSON.parse(read(join(WORKBENCH, 'templates/shared-components.json'))).map((c) => {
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
    t.approved === 'yes' ? '' : 'Not approved yet', t.question ? `Open question: ${t.question}` : '',
  ]);
  const all = templates();
  return `# Components and surface templates

Made by \`desktop/scripts/component-and-template-list.mjs\`; do not edit. See a picture: \`node scripts/shoot/shoot.mjs <name>\` (add \`#phone\` for phone width). Copy only from the files named here, never from \`donts/\`.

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
