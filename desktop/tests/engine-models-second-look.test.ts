// Faults found reading the engine and model work as one change.
import { describe, it, expect, vi, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { NativeSessionHost } from '../src/main/harness/native-session-host';
import { OpenRouterHealth } from '../src/main/providers/openrouter-health';
import { AssistantStore } from '../src/main/harness/preset-store';
import { NativeHome } from '../src/main/native-home';
import { completeAddress } from '../src/shared/endpoint-address';

const dirs: string[] = [];
const temp = () => { const d = mkdtempSync(path.join(tmpdir(), 'engine-look-')); dirs.push(d); return d; };
afterEach(() => { vi.unstubAllGlobals(); for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true }); });

describe('a skill while messages wait after a failed reply', () => {
  it('says the messages are waiting, not that a reply is running', async () => {
    const entry = { inFlight: false, compacting: false, queueHeld: true, queue: [{ id: 'q' }], session: {} };
    const fake = { entryReady: () => true, live: new Map([['s', entry]]) };
    expect(await NativeSessionHost.prototype.invokeSkill.call(fake as any, 's', 'some-skill'))
      .toEqual({ ok: false, reason: 'messages-waiting' });
  });
});

describe('saving the same key again', () => {
  it('leaves an open chat still able to report that the key was refused', async () => {
    const health = new OpenRouterHealth({ dir: temp() });
    health.adoptOrClear('ref', 'key-1');
    const { ProviderRegistry } = await import('../src/main/providers/provider-registry');
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 401 })));
    const chat = (ProviderRegistry.prototype as any).keyVerdictFetch.call({ health }, 'ref', 'key-1');
    health.adoptOrClear('ref', 'key-1');
    await chat('https://example.invalid');
    expect(health.get('ref')?.verdict).toBe('rejected');
  });

  it('still ignores the answers of a chat holding a replaced or removed key', async () => {
    const health = new OpenRouterHealth({ dir: temp() });
    health.adoptOrClear('ref', 'key-1');
    const { ProviderRegistry } = await import('../src/main/providers/provider-registry');
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 401 })));
    const chat = (ProviderRegistry.prototype as any).keyVerdictFetch.call({ health }, 'ref', 'key-1');
    health.adoptOrClear('ref', 'key-2');
    await chat('https://example.invalid');
    expect(health.get('ref')).toBeUndefined();
    health.clear('ref');
    await chat('https://example.invalid');
    expect(health.get('ref')).toBeUndefined();
  });
});

describe('a new assistant named like a deleted one', () => {
  it('gets its own id, so the old one\u2019s chats do not come back to it', async () => {
    const store = new AssistantStore(new NativeHome(temp()));
    const draft = { name: 'Chef', description: '', instructions: 'Cook.', toolGroups: [], permissionMode: 'ask' as const };
    const first = await store.save(draft);
    expect(first).toEqual({ ok: true, id: 'chef' });
    await store.remove('chef', (file) => import('node:fs/promises').then((fs) => fs.rm(file)));
    expect(await store.save(draft)).toEqual({ ok: true, id: 'chef-2' });
  });
});

describe('a Tailscale name typed with a model server port', () => {
  it('is completed to http; the ports Tailscale serves https on stay https', () => {
    expect(completeAddress('box.tail1234.ts.net:11434')).toBe('http://box.tail1234.ts.net:11434');
    for (const t of ['box.tail1234.ts.net', 'box.tail1234.ts.net:443', 'box.tail1234.ts.net:8443', 'box.tail1234.ts.net:10000', 'box.example.com:11434']) {
      expect(completeAddress(t)).toBe(`https://${t}`);
    }
  });
});
