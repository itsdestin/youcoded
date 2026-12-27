// The two Devices switches and the followed-join notice against real services (mesh deck rounds 3 to 5): the cloud-caching switch reads the same on every
// device and really stops and restarts the relay holding; "Keep specialists’ work from old chats" is this computer's own.
import { afterEach, describe, expect, it } from 'vitest';
import { serviceWorld } from './service-world';

let W: ReturnType<typeof serviceWorld>;
afterEach(async () => { await W?.stopAll(); });

describe('cloud caching', () => {
  it('one switch for both devices: off stops the relay holding, on starts it again', async () => {
    W = serviceWorld(['A', 'B']);
    const A = await W.boot('A'); const B = await W.boot('B');
    await A.svc.createSet(); await W.pair('A', 'B');
    await W.until(() => A.svc.status().rosterCount >= 3 && B.svc.status().rosterCount >= 3, 'both know both', 60_000);
    expect(await A.svc.cloudCaching()).toBe(true);
    await A.svc.setCloudCaching(false);
    await W.until(() => W.hub.holdingOn === false, 'the relay stops holding', 30_000, 1_000);
    await W.until(async () => (await B.svc.cloudCaching()) === false, 'the other device shows off', 30_000, 1_000);
    await B.svc.setCloudCaching(true);
    await W.until(() => W.hub.holdingOn === true, 'the relay holds again', 30_000, 1_000);
    await W.until(async () => (await A.svc.cloudCaching()) === true, 'the first device shows on', 30_000, 1_000);
  }, 120_000);
});

describe('save old chats in full', () => {
  it('is off unless this computer is the super-host, and a choice is kept', async () => {
    W = serviceWorld(['A']);
    const A = await W.boot('A');
    await A.svc.createSet();
    expect(await A.svc.keepsOldChatsInFull()).toBe(A.svc.holdsRole());
    await A.svc.setKeepOldChats(true);
    expect(await A.svc.keepsOldChatsInFull()).toBe(true);
  }, 60_000);
});
