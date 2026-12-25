// The list agents design from must name only things that exist, and match the files it is made from.
import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { SCREENS } from '../src/renderer/dev/workbench/screens';
import { COMPONENT_NAMES, DONT_NAMES, TEMPLATE_NAMES } from '../src/renderer/dev/workbench/templates/names';
// @ts-expect-error plain .mjs script, no types
import * as list from '../scripts/component-and-template-list.mjs';

type Header = Record<string, string>;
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

  it('nothing copied imports from the mistakes or the workbench around it', () => {
    for (const t of templates) expect(readFileSync(t.file, 'utf8'), t.file).not.toMatch(/from '(\.\.\/donts|\.\/frames|\.\/TemplateScreens)/);
  });
});
