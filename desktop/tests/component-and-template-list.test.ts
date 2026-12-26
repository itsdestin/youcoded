// The list agents design from must name only things that exist, and match the files it is made from.
import { describe, it, expect } from 'vitest';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { SCREENS } from '../src/renderer/dev/workbench/screens';
import { COMPONENT_NAMES, DONT_NAMES, QUESTION_NAMES, TEMPLATE_NAMES } from '../src/renderer/dev/workbench/templates/names';
// @ts-expect-error plain .mjs script, no types
import * as list from '../scripts/component-and-template-list.mjs';

type Header = Record<string, string> & { questions: string[] };
const screens = new Set(SCREENS.map((s) => s.name));
const words = (s = '') => s.split(',').map((w) => w.trim()).filter(Boolean);
const templates: Header[] = list.templates();
const donts: Header[] = list.donts();
const components: { name: string; file?: string; surfaces: string[]; pictures: string[] }[] = list.components();

describe('component and template list', () => {
  it('is up to date with the files it is made from', () => {
    expect(readFileSync(list.LIST_PATH, 'utf8'), 'run: node scripts/component-and-template-list.mjs (from desktop/)').toBe(list.buildList());
  });

  it('every template says what it is, and names only pictures and surfaces that exist', () => {
    expect(templates.length).toBeGreaterThanOrEqual(12);
    for (const t of templates) {
      for (const tag of ['name', 'kind', 'job', 'picture', 'instead', 'surfaces', 'dont']) expect(t[tag], `${t.file}: @${tag}`).toBeTruthy();
      expect(['component', 'surface template'], t.file).toContain(t.kind);
      for (const s of [...words(t.picture), ...words(t.surfaces), t.dont]) expect(screens.has(s), `${t.file}: no screen "${s}"`).toBe(true);
      for (const s of words(t.surfaces)) expect(list.NOT_MODELS.has(s.split('#')[0]), `${t.file}: ${s} is kept out of the list`).toBe(false);
    }
  });

  it('every mistake quotes Destin with its source, and points at what to copy', () => {
    for (const d of donts) {
      expect(d.said, `${d.file}: @said`).toMatch(/“.+”.*\(.+#.+\)/);
      for (const s of [d.picture, ...words(d.copy)]) expect(screens.has(s), `${d.file}: no screen "${s}"`).toBe(true);
      expect(readFileSync(d.file, 'utf8'), d.file).toContain('DO NOT COPY');
    }
  });

  it('every picture belongs to a file, and every file to a picture', () => {
    const claimed = [...templates, ...donts].flatMap((t) => words(t.picture)).filter((p) => !p.includes('#')).sort();
    const drawn = [...TEMPLATE_NAMES.map((n) => `template/${n}`), ...COMPONENT_NAMES.map((n) => `component/${n}`), ...DONT_NAMES.map((n) => `dont/${n}`)].sort();
    expect([...new Set(claimed)]).toEqual(drawn);
  });

  it('every shared component is still exported from components/ui', () => {
    for (const c of components) {
      expect(c.file && existsSync(c.file), `${c.name} is no longer exported from components/ui`).toBe(true);
      for (const s of [...c.surfaces, ...c.pictures]) expect(screens.has(s), `${c.name}: no screen "${s}"`).toBe(true);
    }
  });

  it('every shared component is listed, or skipped with a reason', () => {
    expect(list.unlistedComponents(), 'add it to templates/shared-components.json').toEqual([]);
  });

  it('a component counts for the popup that draws it, not for whatever else the file imports', () => {
    const found: Map<string, Set<string>> = list.componentsByScreen(`
      import { Button, Chip, Dialog, Pill, Toggle } from "../ui";
      function Foot() { return <Button />; }
      const Other = () => <Dialog screen="b"><Pill /></Dialog>;
      export const A = () => <><Chip /><Dialog screen="a" footer={<Foot />}><Toggle /></Dialog></>;`);
    expect([...found.get('a')!].sort()).toEqual(['Button', 'Dialog', 'Toggle']);
    expect([...found.get('b')!].sort()).toEqual(['Dialog', 'Pill']);
  });

  it('every open question names two pictures that exist, and every question picture is asked about', () => {
    const asked = [...templates].flatMap((t) => t.questions).flatMap((q) => [...q.matchAll(/\bquestion\/[\w-]+|\bmarketplace(?:#[\w-]+)?/g)].map((m) => m[0]));
    for (const s of asked) expect(screens.has(s), `no screen "${s}"`).toBe(true);
    expect([...new Set(asked.filter((s) => s.startsWith('question/')))].sort()).toEqual(QUESTION_NAMES.map((n) => `question/${n}`).sort());
  });

  it('no shipped file uses a template, component, mistake or question screen name', () => {
    const used: string[] = [];
    const root = resolve(__dirname, '../src');
    const walk = (dir: string) => readdirSync(dir, { withFileTypes: true }).forEach((e) => {
      const p = join(dir, e.name);
      if (p === join(root, 'renderer/dev/workbench')) return;
      if (e.isDirectory()) return walk(p);
      if (!/\.tsx?$/.test(e.name)) return;
      const hit = readFileSync(p, 'utf8').match(/\bscreen=\{?["'`](?:template|component|dont|question)\/|(?:useScreenOpen\(|<ScreenMark name=)["'`](?:template|component|dont|question)\b/);
      if (hit) used.push(`${p}: ${hit[0]}`);
    });
    walk(root);
    expect(used, 'copied from a template: give the popup its own screen name').toEqual([]);
  });

  it('nothing copied imports from the mistakes or the workbench around it', () => {
    for (const t of templates) expect(readFileSync(t.file, 'utf8'), t.file).not.toMatch(/from '(\.\.\/donts|\.\/frames|\.\/TemplateScreens)/);
  });
});
