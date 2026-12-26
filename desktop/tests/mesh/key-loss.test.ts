import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { clearNeedsRepair, readNeedsRepair, repairAfterKeyLoss } from '../../src/main/mesh/key-loss';
import { clearNeedsRepairIfPaired, meshOffState, needsRepairNow, setNeedsRepair } from '../../src/main/mesh/active';
import { tmp } from './helpers';

const seed = (d: string): void => { fs.mkdirSync(path.join(d, 'mesh', 'store'), { recursive: true }); for (const f of ['group.bin', 'link-state.bin', 'store/chat.bin']) fs.writeFileSync(path.join(d, 'mesh', f), 'x'); };

describe('key loss on the phone', () => {
  it('removes only the old identity files, marks needs-repair and tells the app', async () => {
    const d = tmp('keyloss-'); seed(d); let acked = 0;
    expect(await repairAfterKeyLoss({ userData: d, acknowledge: async () => { acked++; } })).toBe(true);
    expect(acked).toBe(1);
    expect(fs.existsSync(path.join(d, 'mesh', 'group.bin'))).toBe(false);
    expect(fs.existsSync(path.join(d, 'mesh', 'link-state.bin'))).toBe(false);
    expect(fs.existsSync(path.join(d, 'mesh', 'store', 'chat.bin'))).toBe(true);   // chats stay
    expect(await readNeedsRepair(d)).toBe(true);
  });
  it('a phone that does not acknowledge leaves the Mesh refused (false) and the marker in place', async () => {
    const d = tmp('keyloss-'); seed(d);
    expect(await repairAfterKeyLoss({ userData: d, acknowledge: async () => { throw new Error('app gone'); } })).toBe(false);
    expect(await readNeedsRepair(d)).toBe(true);
  });
  it('repeating after a kill is harmless', async () => {
    const d = tmp('keyloss-'); seed(d);
    await repairAfterKeyLoss({ userData: d, acknowledge: async () => undefined });
    expect(await repairAfterKeyLoss({ userData: d, acknowledge: async () => undefined })).toBe(true);
  });
  it('mesh:state carries needsRepair until pairing clears it and the marker', async () => {
    const d = tmp('keyloss-'); seed(d); await repairAfterKeyLoss({ userData: d, acknowledge: async () => undefined });
    setNeedsRepair(true, d);
    expect(meshOffState().needsRepair).toBe(true);
    clearNeedsRepairIfPaired();
    expect(needsRepairNow()).toBe(false); expect(meshOffState().needsRepair).toBeUndefined();
    await (await import('vitest')).vi.waitFor(async () => { expect(await readNeedsRepair(d)).toBe(false); });
    await clearNeedsRepair(d);
  });
});
