import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { AgyModelCache, parseAgyModels } from '../src/main/agy/model-cache';

// The list of models agy offered, kept between runs. Plain file in the app's data folder; no credentials.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-agy-models-'));
afterAll(() => { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

const setup = { sessionId: 'S', models: { availableModels: [{ modelId: 'a-1', name: 'Alpha One' }, { modelId: 'b-2' }], currentModelId: 'a-1' } };
const parsed = { models: [{ modelId: 'a-1', name: 'Alpha One' }, { modelId: 'b-2', name: 'b-2' }], currentModelId: 'a-1' };

describe('parseAgyModels', () => {
  it("keeps agy's own order and name; a missing name falls back to the id", () => {
    expect(parseAgyModels(setup)).toEqual(parsed);
  });
  it('is null when agy offered no models (or junk)', () => {
    expect(parseAgyModels({ sessionId: 'S' })).toBeNull();
    expect(parseAgyModels({ sessionId: 'S', models: { availableModels: [] } })).toBeNull();
    expect(parseAgyModels({ sessionId: 'S', models: { availableModels: [{ nope: 1 }, null, 'x'] as never } })).toBeNull();
  });
  it('drops a currentModelId that is not in the list', () => {
    expect(parseAgyModels({ sessionId: 'S', models: { availableModels: [{ modelId: 'a' }], currentModelId: 'zzz' } })?.currentModelId).toBeUndefined();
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
    fs.writeFileSync(file, '{"models":[{"modelId":');
    expect(await new AgyModelCache(file).read()).toBeNull();
    fs.writeFileSync(file, JSON.stringify({ models: 'x' }));
    expect(await new AgyModelCache(file).read()).toBeNull();
  });
  it('tolerates a partly bad file: keeps the good rows', async () => {
    const file = path.join(tmp, 'part.json');
    fs.writeFileSync(file, JSON.stringify({ models: [{ modelId: 'ok', name: 'Ok' }, { name: 'no id' }], currentModelId: 'ok', at: 5 }));
    expect(await new AgyModelCache(file).read()).toEqual({ models: [{ modelId: 'ok', name: 'Ok' }], currentModelId: 'ok', at: 5 });
  });
  it('a newer list replaces the cache; an empty one never does', async () => {
    const file = path.join(tmp, 'two.json');
    const cache = new AgyModelCache(file);
    await cache.record(setup);
    await cache.record({ sessionId: 'S', models: { availableModels: [] } });
    expect((await cache.read())?.models).toHaveLength(2);
    await cache.record({ sessionId: 'S', models: { availableModels: [{ modelId: 'z', name: 'Z' }] } });
    expect((await cache.read())?.models).toEqual([{ modelId: 'z', name: 'Z' }]);
  });
});
