import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { NativeHome } from '../src/main/native-home';
import { ContextSizeStore } from '../src/main/harness/context-size-store';

describe('ContextSizeStore', () => {
  let root: string;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-context-sizes-')); });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }); });

  it('remembers each chat\'s size separately', async () => {
    const store = new ContextSizeStore(new NativeHome(root));
    await store.set('a', () => 'long');
    await store.set('b', () => 'standard');
    expect(store.get('a')).toBe('long');
    expect(store.get('b')).toBe('standard');
    expect(new ContextSizeStore(new NativeHome(root)).get('a')).toBe('long');
  });

  it('a chat with nothing saved reads as none, so the default applies', () => {
    expect(new ContextSizeStore(new NativeHome(root)).get('never')).toBeNull();
  });

  it('a hand-edited or broken value reads as none, never a guessed size', async () => {
    // A real save first, so the folder exists and the reads below are of the edited file.
    await new ContextSizeStore(new NativeHome(root)).set('a', () => 'long');
    fs.writeFileSync(path.join(root, '.youcoded', 'context-sizes.json'), JSON.stringify({ v: 1, sizes: { a: 'huge' } }));
    expect(new ContextSizeStore(new NativeHome(root)).get('a')).toBeNull();
    fs.writeFileSync(path.join(root, '.youcoded', 'context-sizes.json'), '{not json');
    expect(new ContextSizeStore(new NativeHome(root)).get('a')).toBeNull();
  });
});
