import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { NativeHome } from '../src/main/native-home';
import { EffortStore } from '../src/main/harness/reasoning/store';

describe('EffortStore', () => {
  let root: string;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-efforts-')); });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }); });

  it("remembers each chat's thinking level separately, across a restart", async () => {
    const store = new EffortStore(new NativeHome(root));
    await store.set('a', () => 'high');
    await store.set('b', () => 'off');
    expect(store.get('a')).toBe('high');
    expect(store.get('b')).toBe('off');
    expect(new EffortStore(new NativeHome(root)).get('a')).toBe('high');
  });

  it('a new chat, or one with nothing saved, is Auto', () => {
    expect(new EffortStore(new NativeHome(root)).get('never')).toBe('auto');
  });

  it('a hand-edited or broken value reads as Auto, never a guessed level', async () => {
    await new EffortStore(new NativeHome(root)).set('a', () => 'high');
    fs.writeFileSync(path.join(root, '.youcoded', 'effort-levels.json'), JSON.stringify({ v: 1, efforts: { a: 'extreme' } }));
    expect(new EffortStore(new NativeHome(root)).get('a')).toBe('auto');
    fs.writeFileSync(path.join(root, '.youcoded', 'effort-levels.json'), '{not json');
    expect(new EffortStore(new NativeHome(root)).get('a')).toBe('auto');
  });
});
