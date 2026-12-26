// A received message that keeps failing to save is tried again by itself and shows on the Devices page, whether it came from the server now or had been kept here.
import { afterEach, describe, expect, it } from 'vitest';
import { MeshDevicesUi } from '../../src/main/mesh/devices-ui';
import type { LinkFrame } from '../../src/main/mesh/link';
import { FrameWait } from '../../src/main/mesh/link';
import { JoinWorld, until } from './join-world';

let W: JoinWorld;
afterEach(async () => { await W?.close(); });

type Owner = { onFrame(f: LinkFrame): Promise<void> };
/** Stands in for the part of B that applies test notes; `say` decides what goes wrong. */
function breakNotes(say: () => Error | null): void {
  const owner = (W.get('B') as unknown as { deviceOwner: Owner }).deviceOwner;
  const real = owner.onFrame.bind(owner);
  owner.onFrame = async (f) => { const e = f.header.kind === 'note' ? say() : null; if (e) throw e; return real(f); };
}
const broken = async (): Promise<boolean> => (await new MeshDevicesUi(W.get('B')).state()).listBroken === true;

async function pair(): Promise<void> {
  W = await new JoinWorld().init();
  await W.boot('A'); await W.makeSet('A');
  await W.boot('B');
  await W.pair('A', 'B');
}

describe('a message this device cannot save', () => {
  it('shows after it has failed again, and stops showing once it is saved', async () => {
    await pair();
    let fail = true;
    breakNotes(() => (fail ? new Error('the disk is full') : null));
    expect(await broken()).toBe(false);
    await W.note('A', 'kept on failing');
    await until(broken, 'the Devices page says something is wrong', 20_000);
    fail = false;
    await until(() => W.inboxTexts('B').includes('kept on failing'), 'saved at a later try', 30_000);
    await until(async () => !(await broken()), 'the notice is gone', 10_000);
  }, 90_000);

  it('is tried again by itself and shows when it had first been kept here to wait', async () => {
    await pair();
    let calls = 0; let fail = true;
    breakNotes(() => (calls++ === 0 ? new FrameWait('not yet') : fail ? new Error('the disk is full') : null));
    await W.note('A', 'waited, then failed');
    await until(() => calls > 0, 'B was given it', 20_000);
    (W.get('B') as unknown as { link: { retryPending(): void } }).link.retryPending();
    await until(broken, 'the Devices page says something is wrong', 20_000);
    fail = false;
    await until(() => W.inboxTexts('B').includes('waited, then failed'), 'saved at a later try, with nothing else asking', 30_000);
  }, 90_000);
});
