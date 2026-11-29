// Guards the per-event naming lookup against the folder walk it used to do (naming-identity.ts has the measurement).
import { describe, expect, it } from 'vitest';
import { createNamingIdentity } from '../src/main/naming-identity';

describe('naming identity is answered from memory, never the disk', () => {
  it('a live native chat is native; a hook-named Claude Code chat is claude; an unknown chat is not knowable yet', () => {
    const map = new Map([['n1', 'n1'], ['d1', 'cc-1']]);
    const live = new Set(['n1']);
    const identify = createNamingIdentity({ sessionIdMap: map, isLiveNative: (id) => live.has(id) });
    expect(identify('n1')).toEqual({ provider: 'native', storeId: 'n1' });
    expect(identify('d1')).toEqual({ provider: 'claude', storeId: 'cc-1' });
    expect(identify('nobody')).toBeNull();
  });

  it('a native chat seen live stays native after it ends, so a late name still goes to its own store', () => {
    const map = new Map([['n1', 'n1']]);
    const live = new Set(['n1']);
    const identify = createNamingIdentity({ sessionIdMap: map, isLiveNative: (id) => live.has(id) });
    identify('n1');
    live.delete('n1');
    expect(identify('n1')).toEqual({ provider: 'native', storeId: 'n1' });
  });

  it('create-runtime no longer asks the folder-walking question on this path', async () => {
    const { readFileSync } = await import('node:fs');
    const src = readFileSync(new URL('../src/main/create-runtime.ts', import.meta.url), 'utf8');
    const block = src.slice(src.indexOf('const namingIdentity'), src.indexOf('const namingIdentity') + 400);
    expect(block).toContain('createNamingIdentity');
    expect(block).not.toContain('isNativeSessionId');
  });
});
