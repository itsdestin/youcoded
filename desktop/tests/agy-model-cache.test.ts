import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { AgyModelCache, parseAgyModels } from '../src/main/agy/model-cache';

// The families agy offered (and each one's thinking levels), kept between runs. Plain file in the app's data folder; no credentials.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-agy-models-'));
afterAll(() => { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

const lv = (...v: string[]) => v.map((value) => ({ value, name: value === 'xhigh' ? 'Extra' : value[0].toUpperCase() + value.slice(1) }));
// What the real agy answered (measured 2026-12-14): families in configOptions, plus the legacy flat list.
const setup = {
  sessionId: 'S',
  models: { availableModels: [
    { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' }, { modelId: 'gemini-4-neon-low', name: 'Gemini 4 Neon (Low)' },
    { modelId: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon (High)' }, { modelId: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon (Medium)' },
    { modelId: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' },
  ], currentModelId: 'gemini-4-neon-high' },
  configOptions: [
    { id: 'model', category: 'model', currentValue: 'gemini-4-neon', options: [
      { value: 'gemini-4-neon', name: 'Gemini 4 Neon' }, { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' }, { value: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)' }] },
    { id: 'thought_level', category: 'thought_level', currentValue: 'high', options: lv('low', 'medium', 'high', 'xhigh') },
  ],
};
const parsed = {
  families: [
    { id: 'gemini-4-neon', name: 'Gemini 4 Neon', levels: lv('low', 'medium', 'high', 'xhigh') }, // live list wins for the current family
    { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', levels: lv('medium', 'high') }, // not seen live: from the legacy ids
    { id: 'gemini-pro-orchestrator', name: 'Orchestrator (Carbon)', levels: [] },
  ],
  current: { family: 'gemini-4-neon', level: 'high' },
};

describe('parseAgyModels', () => {
  it("lists agy's families in its own order and names, with per-family levels", () => {
    expect(parseAgyModels(setup)).toEqual(parsed);
  });
  it('a family with no thought_level option has no levels and no current level', () => {
    const r = parseAgyModels({ ...setup, configOptions: [{ ...setup.configOptions[0], currentValue: 'gemini-pro-orchestrator' }] });
    expect(r?.current).toEqual({ family: 'gemini-pro-orchestrator' });
    expect(r?.families.find((f) => f.id === 'gemini-pro-orchestrator')?.levels).toEqual([]);
  });
  it('without configOptions, rebuilds families and the current pair from the legacy list', () => {
    const r = parseAgyModels({ sessionId: 'S', models: setup.models });
    expect(r?.families.map((f) => f.id)).toEqual(['gemini-4-neon', 'gemini-4-carbon', 'gemini-pro-orchestrator']);
    expect(r?.current).toEqual({ family: 'gemini-4-neon', level: 'high' });
  });
  it('is null when agy offered nothing (or junk)', () => {
    expect(parseAgyModels({ sessionId: 'S' })).toBeNull();
    expect(parseAgyModels({ sessionId: 'S', models: { availableModels: [] } })).toBeNull();
    expect(parseAgyModels({ sessionId: 'S', models: { availableModels: [{ nope: 1 }, null, 'x'] as never } })).toBeNull();
  });
});

describe('AgyModelCache', () => {
  it('writes atomically with owner-only permissions and reads back what was written', async () => {
    const file = path.join(tmp, 'one', 'agy-models.json');
    const cache = new AgyModelCache(file, () => 1234);
    expect(await cache.read()).toBeNull();
    await cache.record(setup);
    expect(await new AgyModelCache(file).read()).toEqual({ ...parsed, at: 1234 });
    if (process.platform !== 'win32') expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    expect(fs.readdirSync(path.dirname(file))).toEqual(['agy-models.json']); // no temp file left behind
  });
  it('a torn or foreign file reads as "no cache", never throws', async () => {
    const file = path.join(tmp, 'torn.json');
    fs.writeFileSync(file, '{"families":[{"id":');
    expect(await new AgyModelCache(file).read()).toBeNull();
    fs.writeFileSync(file, JSON.stringify({ families: 'x' }));
    expect(await new AgyModelCache(file).read()).toBeNull();
  });
  it('rebuilds an OLD-format cache (flat composite list) into families', async () => {
    const file = path.join(tmp, 'old.json');
    fs.writeFileSync(file, JSON.stringify({ models: setup.models.availableModels, currentModelId: 'gemini-4-neon-high', at: 5 }));
    const r = await new AgyModelCache(file).read();
    expect(r?.families.map((f) => f.id)).toEqual(['gemini-4-neon', 'gemini-4-carbon', 'gemini-pro-orchestrator']);
    expect(r?.families[0].levels.map((l) => l.value)).toEqual(['low', 'high']);
    expect(r?.current).toEqual({ family: 'gemini-4-neon', level: 'high' });
    expect(r?.at).toBe(5);
  });
  it('keeps the good families of a partly bad file', async () => {
    const file = path.join(tmp, 'part.json');
    fs.writeFileSync(file, JSON.stringify({ families: [{ id: 'ok', name: 'Ok', levels: [{ value: 'low', name: 'Low' }, { nope: 1 }] }, { name: 'no id' }], current: { family: 'ok' }, at: 5 }));
    expect(await new AgyModelCache(file).read()).toEqual({ families: [{ id: 'ok', name: 'Ok', levels: [{ value: 'low', name: 'Low' }] }], current: { family: 'ok' }, at: 5 });
  });
  it('a newer list replaces the cache; an empty one never does', async () => {
    const file = path.join(tmp, 'two.json');
    const cache = new AgyModelCache(file);
    await cache.record(setup);
    await cache.record({ sessionId: 'S', models: { availableModels: [] } });
    expect((await cache.read())?.families).toHaveLength(3);
    await cache.record({ sessionId: 'S', models: { availableModels: [{ modelId: 'z', name: 'Z' }] } });
    expect((await cache.read())?.families).toEqual([{ id: 'z', name: 'Z', levels: [] }]);
  });
});
