import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
// @ts-expect-error - plain .mjs build script, no types
import { pruneRenderer } from '../scripts/prune-renderer-tsc.mjs';

let dist = '';
const put = (file: string, text = '') => {
  fs.mkdirSync(path.dirname(path.join(dist, file)), { recursive: true });
  fs.writeFileSync(path.join(dist, file), text);
};
afterEach(() => fs.rmSync(dist, { recursive: true, force: true }));

describe('prune-renderer-tsc', () => {
  it('keeps only the renderer files the backend loads, directly or through each other', () => {
    dist = fs.mkdtempSync(path.join(os.tmpdir(), 'prune-renderer-'));
    put('main/a.js', 'require("../renderer/state/client");\nawait import(\'../renderer/themes/validator\');');
    put('shared/b.js', 'require("../renderer/data/list.json")');
    put('renderer/state/client.js', 'require("./types")');
    put('renderer/state/types.js');
    put('renderer/themes/validator.js');
    put('renderer/data/list.json', '{}');
    put('renderer/dev/workbench/mock.js', 'require("../../App")');
    put('renderer/App.js');

    expect(pruneRenderer(dist)).toEqual([
      'renderer/data/list.json', 'renderer/state/client.js', 'renderer/state/types.js', 'renderer/themes/validator.js',
    ]);
    expect(fs.existsSync(path.join(dist, 'renderer/dev'))).toBe(false);
    expect(fs.existsSync(path.join(dist, 'renderer/App.js'))).toBe(false);
  });

  it('fails on a renderer file named any other way than require, but allows the asset folders', () => {
    dist = fs.mkdtempSync(path.join(os.tmpdir(), 'prune-renderer-'));
    put('main/a.js', 'path.join(__dirname, "../renderer/index.html"); path.join(__dirname, "..", "renderer", \'data\', "x.json"); path.join(d, "..", "renderer");');
    expect(() => pruneRenderer(dist)).not.toThrow();
    put('main/b.js', "path.join(__dirname, '..', 'renderer', 'x.js')");
    expect(() => pruneRenderer(dist)).toThrow(/x\.js/);
  });

  it('refuses to run before the backend is compiled, so it cannot delete everything', () => {
    dist = fs.mkdtempSync(path.join(os.tmpdir(), 'prune-renderer-'));
    put('renderer/App.js');
    expect(() => pruneRenderer(dist)).toThrow();
    expect(fs.existsSync(path.join(dist, 'renderer/App.js'))).toBe(true);
  });
});
