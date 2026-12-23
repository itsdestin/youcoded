// Which engine slot each local chat uses. A chat reusing its slot skips re-reading its history, but left to
// choose, the engine picks by similarity and chats sharing instructions take each other's. So chats pin an
// `id_slot` (LRU); non-chat requests share the LAST slot. A slot number past the end is ignored, not refused.

/** Until the engine reports (only once the model is loaded): llama.cpp's automatic `--parallel`. */
const DEFAULT_SLOTS = 4;

export class SlotPins {
  private counts = new Map<string, number>();
  /** model → (chat key → slot), in least- to most-recently-used order. */
  private pins = new Map<string, Map<string, number>>();

  /** The engine's real slot count for a model (from its /props). */
  setSlotCount(modelId: string, n: number): void {
    // Compared with the count IN USE (the default before the engine answered):
    // the engine confirming the default must not drop every chat's slot.
    if ((this.counts.get(modelId) ?? DEFAULT_SLOTS) === n) { this.counts.set(modelId, n); return; }
    this.counts.set(modelId, n);
    // slot numbers from the old count may not exist; their helper marks go with them
    for (const k of this.pins.get(modelId)?.keys() ?? []) this.helpers.delete(k);
    this.pins.delete(modelId);
  }

  /** Keys that belong to helper agents (specialist children), not to a chat
   *  the user opened. */
  private helpers = new Set<string>();

  /** The slot to use, or undefined to let the engine choose (single slot). No key = not a chat.
   *  A helper agent takes only a free or helper slot, else the shared spare, so helpers never push the
   *  user's chats off theirs; a chat takes a helper's slot before another chat's. */
  slotFor(modelId: string, key?: string, helper = false): number | undefined {
    const n = this.counts.get(modelId) ?? DEFAULT_SLOTS;
    if (n < 2) return undefined;
    const spare = n - 1;
    if (!key) return spare;
    let m = this.pins.get(modelId);
    if (!m) this.pins.set(modelId, (m = new Map()));
    const had = m.get(key);
    if (had !== undefined) {
      m.delete(key); // re-insert last: most recently used
      m.set(key, had);
      return had;
    }
    const used = new Set(m.values());
    let slot = -1;
    for (let s = 0; s < spare; s++) if (!used.has(s)) { slot = s; break; }
    if (slot < 0) {
      // Every chat slot taken. A helper's slot goes first (oldest helper);
      // only a CHAT may then take the chat used longest ago.
      let victim: string | undefined;
      for (const k of m.keys()) if (this.helpers.has(k)) { victim = k; break; }
      if (victim === undefined) {
        if (helper) return spare;
        victim = m.keys().next().value!;
      }
      slot = m.get(victim)!;
      m.delete(victim);
      this.helpers.delete(victim);
    }
    m.set(key, slot);
    if (helper) this.helpers.add(key); else this.helpers.delete(key);
    return slot;
  }
}

/** The request-body field naming a slot (llama.cpp `id_slot`), or nothing. */
export function slotField(slot: number | undefined): { id_slot?: number } {
  return slot === undefined ? {} : { id_slot: slot };
}
