// The files beside a moving chat, arriving slowly or breaking off halfway, on the test's own clock. A test mocks side-files/transfer with `slowTransfer`.
import type * as Transfer from '../../../src/main/mesh/side-files/transfer';

export const disk = {
  /** how long one batch of files takes to be received and written */
  ms: 0,
  /** how many of a chat's next batches break off halfway ('*': of any chat) */
  fail: new Map<string, number>(),
  /** called while a batch is on its way (what a person does meanwhile) */
  during: null as ((chat: string) => Promise<void>) | null,
  /** this chat's next request is never answered (the other device died with it in hand) */
  silent: null as string | null,
  timer: null as null | ((fn: () => void, ms: number) => unknown),
};
export const resetDisk = (): void => { disk.ms = 0; disk.fail.clear(); disk.during = null; disk.silent = null; };

export function slowTransfer(real: typeof Transfer): typeof Transfer {
  return { ...real, fetchBundle: async (a) => {
    if (disk.silent === a.chat) {
      disk.silent = null;
      await new Promise<void>((done) => { a.signal?.addEventListener('abort', () => done(), { once: true }); });
      return { ok: false as const, reason: 'cancelled' as const };
    }
    if (!a.want) return real.fetchBundle(a);
    const left = disk.fail.get(a.chat) ?? disk.fail.get('*') ?? 0; const breaks = left > 0;
    if (breaks) disk.fail.set(disk.fail.has(a.chat) ? a.chat : '*', left - 1);
    await disk.during?.(a.chat);
    const ms = breaks ? disk.ms / 2 : disk.ms;
    if (ms) {
      const gaveUp = await new Promise<boolean>((done) => { disk.timer!(() => done(false), ms); a.signal?.addEventListener('abort', () => done(true), { once: true }); });
      if (gaveUp) return { ok: false as const, reason: 'cancelled' as const };
    }
    return breaks ? { ok: false as const, reason: 'cut' as const } : real.fetchBundle(a);
  } };
}
