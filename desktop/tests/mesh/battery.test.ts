import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { batteryRequest, batteryStatus, readBatteryAskShown, writeBatteryAskShown, type BatteryHost } from '../../src/main/mesh/battery';
import { meshChannels } from '../../src/main/ipc/mesh';
import { tmp } from './helpers';

const host = (answers: Record<string, unknown | Error>, has = true): BatteryHost => ({ has: () => has, call: async (m) => { const a = answers[m]; if (a instanceof Error) throw a; return a; } });

describe('battery exemption', () => {
  it('is not available without a phone app', async () => { expect(await batteryStatus(host({}, false))).toEqual({ available: false, on: false }); expect(await batteryRequest(host({}, false))).toEqual({ ok: false }); });
  it('reports what the phone says', async () => {
    expect(await batteryStatus(host({ batteryExemption: true }))).toEqual({ available: true, on: true });
    expect(await batteryStatus(host({ batteryExemption: false }))).toEqual({ available: true, on: false });
  });
  it('a phone that does not answer reads as not available, never as off', async () => { expect(await batteryStatus(host({ batteryExemption: new Error('x') }))).toEqual({ available: false, on: false }); });
  it('asks the phone to open its question; a refusal is ok:false', async () => {
    expect(await batteryRequest(host({ batteryExemptionRequest: null }))).toEqual({ ok: true });
    expect(await batteryRequest(host({ batteryExemptionRequest: new Error('not on screen') }))).toEqual({ ok: false });
  });
  it('remembers that the one-time question was shown', async () => {
    const d = tmp('battery-');
    expect(await readBatteryAskShown(d)).toBe(false);
    await writeBatteryAskShown(d, true); expect(await readBatteryAskShown(d)).toBe(true);
    fs.writeFileSync(path.join(d, 'mesh-battery-ask.json'), 'not json'); expect(await readBatteryAskShown(d)).toBe(false);
  });
  it('the channels exist and are window-only', () => {
    for (const n of ['mesh:battery-exemption-status', 'mesh:battery-exemption-request', 'mesh:battery-ask-shown', 'mesh:battery-ask-shown-set']) expect(meshChannels.find((c) => c.name === n)?.remoteAllowed, n).toBe(false);
  });
});
