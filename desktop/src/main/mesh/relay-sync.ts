// What this device still owes the relay, kept on disk so a kill or a restart cannot lose it (review finding 1).
//
// A roster change is a TWO-STEP: the device writes the signed entry to its own log, then tells the relay (a signed statement) so the relay
// will let the new device in / cut the removed device off. The relay can be unreachable or can refuse at any moment, so the second step is a
// durable queue: `pending` lists the ids of this device's own entries the relay has not yet accepted, in log order. The service drains it
// whenever the relay is reachable and shows "removal pending" for a pending removal (status().removalsPending).
//
// `acked` is the id of this device's most recent entry the relay accepted. WHY: the relay judges a statement by its stated ancestry, which
// must lead back to the signer's own introduction through entries THE RELAY HAS HEARD OF. The statement's `seen` is therefore built from the
// introduction and this id, not from the whole log, so an entry the relay never learned of (a rename put while offline) cannot block later ones.
//
// `joins` are pairings this device hosted whose new device has not yet been seen on the relay: if it never shows up, the add is rolled
// back by an ordinary removal (service.ts), so a failed pairing cannot leave a phantom member behind.
//
// Kept inside the group file (keystore.ts). Public ids and public entry bytes only. An entry the relay is owed is recorded by the same
// save that writes it to the list (RosterStore.append with `tellRelay`).
import { nothingOwed, type MeshKeyStore, type PendingJoin, type RelayOwed } from './keystore';

export class RelaySyncState {
  constructor(private readonly keys: MeshKeyStore) {}
  private get s(): RelayOwed { return this.keys.current?.relay ?? nothingOwed(); }
  get pending(): readonly string[] { return this.s.pending; }
  get acked(): string | null { return this.s.acked; }
  get joins(): readonly PendingJoin[] { return this.s.joins; }
  private async save(change: (r: RelayOwed) => void): Promise<void> {
    await this.keys.update((k) => { change(k.relay); });
  }
  /** The relay accepted (`accepted` true) or finally refused this entry: it leaves the queue. */
  settle(id: string, accepted: boolean): Promise<void> {
    return this.save((r) => {
      r.pending = r.pending.filter((x) => x !== id);
      if (accepted) r.acked = id;
    });
  }
  /** The relay accepted an entry that was never queued (the pairing add is told directly, before it is written). */
  noteAccepted(id: string): Promise<void> {
    return this.save((r) => { r.acked = id; });
  }
  addJoin(j: PendingJoin): Promise<void> {
    return this.save((r) => { r.joins = [...r.joins.filter((x) => x.dev !== j.dev), j]; });
  }
  removeJoin(dev: string): Promise<void> {
    if (!this.joins.some((x) => x.dev === dev)) return Promise.resolve();
    return this.save((r) => { r.joins = r.joins.filter((x) => x.dev !== dev); });
  }
}
