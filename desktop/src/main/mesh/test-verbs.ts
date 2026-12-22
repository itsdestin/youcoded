// TEST ONLY: ways for the rig (test-control.ts) and the tests to drive a running service that no screen or product code needs.
// WHY its own file: these sat inside the service and read as part of the product. A packaged build never calls them.
import { makeRenameEntry, seenForNextEntry } from './crypto/roster';
import { deriveRootId } from './replicator/directory';
import type { MeshService } from './service';

/** The rig's way to start a chat: the version id is DERIVED from the set, the chat, this device and a nonce (the first 16 bytes of `nonce`), like any adapter must; the derived id is returned. */
export async function repCreate(svc: MeshService, nonce: Buffer, chatId: string): Promise<Buffer> {
  const { rep, setId } = svc.repParts();
  const n = nonce.subarray(0, 16); const version = deriveRootId(setId, chatId, Buffer.from(svc.status().deviceId, 'hex'), n);
  await rep.createVersion({ version, chatId, runtime: 'claude-code', parent: null, forkLine: null, forkHash: null, token: null, nonce: n });
  return version;
}
/** The rig's append: the caller's "expected head" is this device's own current head (a real adapter keeps its own ledger of what it was told). */
export async function repAppend(svc: MeshService, version: Buffer, lines: Buffer[]): Promise<{ lines: number; hash: string; result: string }> {
  const { rep, store } = svc.repParts();
  const h = await store.head(await rep.localId(version));
  return rep.appendLocal(version, lines, { lines: h.lines, hash: h.hash });
}
export async function repRead(svc: MeshService, version: Buffer, from: number, to: number): Promise<Buffer[]> {
  const { rep, store } = svc.repParts();
  const r = await store.read(await rep.localId(version), 0, from, to);
  if (r === 'evicted') throw new Error('evicted');
  return r;
}
export async function repVerify(svc: MeshService, version: Buffer): Promise<boolean> {
  const { rep, store } = svc.repParts();
  return (await store.verify(await rep.localId(version))).ok;
}
/** Append `n` valid roster entries (renames) one by one, each fsynced, to give a kill something to interrupt. */
export async function stressAppend(svc: MeshService, n: number): Promise<number> {
  // WHY the private identity is reached through a cast: only this test helper signs entries outside the service.
  const id = (svc as unknown as { id: Parameters<typeof makeRenameEntry>[0] }).id;
  let done = 0;
  for (let i = 0; i < n; i++) {
    // Appends directly (no relay statement): a stand-in for entries the relay was never told about. The statement of a later add
    // is built from entries the relay knows (relaySeen), which is exactly what this exercises.
    await svc.roster.append(makeRenameEntry(id, `stress-${i}`, seenForNextEntry(svc.roster.entries, id.deviceId), Date.now()));
    done++;
  }
  return done;
}
