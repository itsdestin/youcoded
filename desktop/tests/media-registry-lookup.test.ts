// ProviderRegistry.rowsOfType / keyForRow — the lookups media uses to find the paying account (design §2).
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'fs'; import * as path from 'path'; import * as os from 'os';
import { NativeHome } from '../src/main/native-home';
import { SecretsStore } from '../src/main/providers/secrets-store';
import { getSecretStorage } from '../src/main/providers/secret-storage';
import { ProviderRegistry } from '../src/main/providers/provider-registry';

describe('ProviderRegistry media lookups', () => {
  let root: string; let reg: ProviderRegistry;
  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-media-reg-'));
    reg = new ProviderRegistry(new NativeHome(root), new SecretsStore(root, getSecretStorage()));
    await reg.init();
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('rowsOfType lists every row of a type in file order, including disabled ones', async () => {
    const a = await reg.upsert({ type: 'openai', label: 'A', enabled: true });
    const b = await reg.upsert({ type: 'openai', label: 'B', enabled: false });
    await reg.upsert({ type: 'google', label: 'G', enabled: true });
    expect(reg.rowsOfType('openai').map((r) => r.id)).toEqual([a, b]);
    expect(reg.rowsOfType('google')).toHaveLength(1);
    expect(reg.rowsOfType('anthropic')).toEqual([]);
  });
  it('keyForRow answers the saved key and never throws', async () => {
    const a = await reg.upsert({ type: 'openai', label: 'A', enabled: true });
    expect(await reg.keyForRow(a)).toBeUndefined();
    await reg.setKey(a, 'sk-abc');
    expect(await reg.keyForRow(a)).toBe('sk-abc');
    expect(await reg.keyForRow('missing')).toBeUndefined();
  });
  it('rowsOfType answers [] instead of throwing when providers.json is unreadable', () => {
    fs.mkdirSync(path.join(root, '.youcoded'), { recursive: true });
    fs.writeFileSync(path.join(root, '.youcoded', 'providers.json'), '{{{');
    expect(reg.rowsOfType('openai')).toEqual([]);
  });
});
