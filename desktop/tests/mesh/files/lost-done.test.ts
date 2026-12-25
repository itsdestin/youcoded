// A link that drops right as an update lands: the receiver has it, its "done" is lost, and the sender sends the pieces again. Also: what sends again after the self-resend has given up.
import { describe, expect, it, vi } from 'vitest';
vi.mock('../../../src/main/report-failure', () => ({ reportFailure: () => undefined }));
import { decode } from '../../../src/main/mesh/crypto/cbor';
import { FilesWorld } from './world';

const KIND = { chunk: 'files.bundle-chunk', have: 'files.bundle-have' };

/** A has one update on its way to B; everything B answers about it is lost until this returns (B has the file). */
async function lostDone(w: FilesWorld): Promise<Set<string>> {
  const ids = new Set<string>();
  const note = (): void => { for (const m of w.queue) if (m.kind === KIND.chunk && m.from === w.hexOf('A')) ids.add((decode(m.body) as { bundle: Buffer }).bundle.toString('hex')); };
  await w.all();
  expect(await w.quiesce()).not.toBeNull();
  w.write('A', 'notes.txt', 'hello\n');
  for (let i = 0; i < 40 && w.read('B', 'notes.txt') === null; i++) {
    w.tick++;
    await w.devs.get('A')!.project.pump();
    note();
    w.queue = w.queue.filter((m) => !(m.from === w.hexOf('B')));
    await w.deliver();
    await w.devs.get('B')!.project.pump();
    w.queue = w.queue.filter((m) => !(m.from === w.hexOf('B')));
  }
  expect(w.read('B', 'notes.txt')).toBe('hello\n');
  expect(ids.size).toBe(1);
  return ids;
}

describe('the "done" answer is lost with the link', () => {
  for (const restart of [false, true]) {
    it(`the pieces sent again are answered "done"${restart ? ', also after the receiver restarted' : ''}: no second copy, nothing refused`, async () => {
      const w = new FilesWorld(['A', 'B']);
      const ids = await lostDone(w);
      if (restart) await w.device('B');
      const a = w.devs.get('A')!;
      for (let round = 0; round < 8; round++) {
        w.tick += 11;   // past the wait for an answer
        await a.project.pump();
        for (const m of w.queue) if (m.kind === KIND.chunk && m.from === w.hexOf('A')) ids.add((decode(m.body) as { bundle: Buffer }).bundle.toString('hex'));
        await w.deliver(); await w.deliver();
      }
      expect((a.project as unknown as { out: Map<string, unknown> }).out.size, 'the transfer is finished').toBe(0);
      expect(ids.size, 'never cut and sent afresh').toBe(1);
      expect(a.log.filter((l) => /refusing|could not use/.test(l))).toEqual([]);
    }, 120_000);
  }
});
