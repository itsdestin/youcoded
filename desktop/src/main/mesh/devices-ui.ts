// What the Devices screens read and do, as plain data over the Mesh service (the `mesh:*` channels, ipc/mesh.ts, are thin calls to this).
//
// WHY a layer between the screens and MeshService: the service speaks in bytes, hex ids and engine words; a screen needs rows, one
// snapshot to redraw from and NAMED failures. Nothing here decides anything about the engine: every verb calls the engine's own
// method (openPairingViaRelay, hostPairingDecide, joinWithCode, joinDecide, removeDevice) and reports what came back.
// WHY the unlock lives here: adding, removing or combining devices must pass the device's own unlock (design 2.4). The decision is made in
// unlock-gate.ts from presence.ts (the operating system's own prompt); the screen's `unlock()` only ASKS for it and never carries a yes. The app's
// own confirm screen (design B-6) counts only on a device the system says has no lock. It is a gate for people, not for programs (design 8).
import { toHex } from './crypto/bytes';
import { deviceIdFor } from './crypto/identity';
import { INVITE_LIFETIME_MS, type DeviceSummary } from './crypto/pairing';
import { MeshCryptoError } from './crypto/errors';
import { JoinRefused } from './join-sets';
import type { MeshService } from './service';
import { noLockPresence, type Presence } from './presence';
import { UnlockGate, type UnlockOutcome } from './unlock-gate';
import type { MeshUnlockIntent, MeshAck, MeshDeviceRow, MeshFailure, MeshHosting, MeshHoldings, MeshJoining, MeshRemovePreview, MeshRemoveResult, MeshStaleOffer, MeshState } from '../../shared/mesh-devices-types';

const DAY_MS = 24 * 60 * 60 * 1000;
/** A device not heard for this long gets the one-time offer (design 2.4). */
export const STALE_AFTER_DAYS = 30;
/** The words the operating system's prompt shows (draft wording; the system adds its own frame). */
const PROMPT_REASON: Record<MeshUnlockIntent['kind'], string> = {
  add: 'Confirm it is you to add a device to YouCoded.',
  remove: 'Confirm it is you to remove a device from YouCoded.',
  combine: 'Confirm it is you to combine your devices in YouCoded.',
  join: 'Confirm it is you to join this device to another set of devices in YouCoded.',
};

export const OFF_STATE: MeshState = { on: false };
const fail = (reason: MeshFailure['reason'], detail?: string | number): { ok: false; failure: MeshFailure } => ({ ok: false, failure: detail === undefined ? { reason } : { reason, detail } });

/** The engine's refusal words for two sets that cannot join, as the screen's named reasons. */
function refusalReason(why: string): MeshFailure['reason'] {
  switch (why) {
    case 'too-many-devices': case 'too-many-companions': case 'too-many-keys': case 'too-big': return 'too-many-devices';
    case 'device-known': return 'device-known';
    case 'same-set': return 'same-set';
    case 'removed-device': return 'removed-device';
    case 'set-receiving': return 'set-receiving';
    case 'set-leaving': return 'set-leaving';
    case 'joining-another': return 'joining-another';
    case 'hosting-invite': return 'hosting-invite';
    default: return 'refused-other';
  }
}
/** What the joining engine reports in `failed` (crypto words, `refused:<why>`, `join-refused:<why>`, or the service's own), as a named reason. Nothing is guessed: an unknown word is plain 'error'. */
export function failureFromJoin(failed: string, refusal?: { have: number; joining: number }): MeshFailure {
  if (failed === 'declined-here') return { reason: 'declined-here' };
  if (failed === 'declined') return { reason: 'declined' };
  if (failed === 'rejected') return { reason: 'wrong-code' };
  if (failed === 'closed') return { reason: 'code-closed' };
  if (failed === 'busy') return { reason: 'busy' };
  if (failed === 'meeting-ended') return { reason: 'meeting-ended' };
  if (failed.startsWith('refused:')) { const reason = refusalReason(failed.slice(8)); return reason === 'too-many-devices' && refusal ? { reason, detail: refusal.have + refusal.joining } : { reason }; }
  if (failed.startsWith('join-refused:')) return { reason: refusalReason(failed.slice(13)) };
  return { reason: 'error' };
}

/** The 30-day offer is judged only after this device has been getting "who is on" answers for this long without a break (review F3); longer when this device itself was off or its clock moved (F4b). */
const OFFER_GRACE_MS = 10 * 60_000;
const OFFER_LONG_GRACE_MS = 24 * 3600_000;
export interface MeshDevicesUiOptions {
  now?: () => number; graceMs?: number; longGraceMs?: number;
  /** Proves the person is at this device. The boot hook passes the real system one; the default says "no lock", so nothing here ever opens a system prompt by accident (tests). */
  presence?: Presence;
}

/** A typed or scanned code with spacing and case removed, so the slip and the join compare the same thing. */
const normalCode = (c: string): string => c.replace(/[^A-Za-z0-9]/g, '').toUpperCase();

export class MeshDevicesUi {
  readonly #svc: MeshService;
  readonly #now: () => number;
  readonly #gate: UnlockGate;
  /** The invitation this device is showing (its code), and the new device's identity once one typed it. */
  #hosting: { code: string; expiresAtMs: number; decided: 'yes' | 'no' | null; who?: { name: string; platform: string }; number?: string; combine?: MeshHosting['combine'] } | null = null;
  #joinStarted = false;
  /** For each device a preview was made for: the devices it added, which are the only others a removal may name (review F5). */
  readonly #previews = new Map<string, Set<string>>();
  readonly #grace: { ms: number; longMs: number };
  constructor(svc: MeshService, o: MeshDevicesUiOptions = {}) {
    this.#svc = svc;
    this.#now = o.now ?? Date.now;
    this.#grace = { ms: o.graceMs ?? OFFER_GRACE_MS, longMs: o.longGraceMs ?? OFFER_LONG_GRACE_MS };
    this.#gate = new UnlockGate(o.presence ?? noLockPresence, this.#now);
  }

  // ---------------------------------------------------------------- reading
  /** Who added whom, from the signed roster (same reading as MeshService.newDeviceNotices). */
  private lineage(): Map<string, { by: string; at: number }> {
    const out = new Map<string, { by: string; at: number }>();
    const v = this.#svc.roster.verified;
    if (!v) return out;
    for (const e of this.#svc.roster.entries) {
      if (e.kind !== 'add' || v.facts.get(toHex(e.id))?.void) continue;
      const key = (e.body as { signKey?: Uint8Array }).signKey;
      if (!key) continue;
      const dev = toHex(deviceIdFor(key));
      if (dev === toHex(e.device)) continue; // the first device added itself
      if (!out.has(dev)) out.set(dev, { by: toHex(e.device), at: e.at });
    }
    return out;
  }
  private rows(online: Set<string>): { rows: MeshDeviceRow[]; byId: Map<string, string | null> } {
    const self = this.#svc.status().deviceId;
    const lineage = this.lineage();
    const confirmed = this.#svc.roster.confirmedIds();
    const keepers = new Set(this.#svc.keepers());
    const active = this.#svc.roster.activeDevices();
    const nameOf = new Map(active.map((d) => [toHex(d.deviceId), d.name]));
    const byId = new Map<string, string | null>();
    const rows = active.map((d): MeshDeviceRow => {
      const id = toHex(d.deviceId);
      const adder = lineage.get(id)?.by ?? null;
      byId.set(id, adder);
      const isThis = id === self;
      if (!isThis) this.#svc.seen.firstSeen(id); // when THIS device first saw it listed (review F6)
      return { id, name: d.name, platform: d.platform, isThis, online: !isThis && online.has(id), lastSeenMs: isThis ? null : this.#svc.seen.get(id), addedBy: adder ? (nameOf.get(adder) ?? null) : null, pending: !isThis && !confirmed.has(id), alwaysOn: keepers.has(id) };
    });
    // This device first, then the others in the order they joined.
    rows.sort((a, b) => Number(b.isThis) - Number(a.isThis));
    return { rows, byId };
  }

  async state(): Promise<MeshState> {
    const svc = this.#svc;
    const st = svc.status();
    const inSet = svc.inSet();
    const online = new Set(inSet ? await svc.devicesOnline() : []);
    const { rows } = this.rows(online);
    return {
      on: true, inSet, relay: st.relay,
      devices: inSet ? rows : [],
      hosting: this.hostingView(),
      joining: this.joiningView(),
      unlock: { method: 'in-app', fresh: this.#gate.fresh() },
      stale: inSet ? this.staleOffer(rows) : null,
    };
  }

  private combineView(them: { devices: Array<Pick<DeviceSummary, 'name'>>; counts: MeshHoldings | null }, mine: MeshHoldings | null): NonNullable<MeshHosting['combine']> {
    return { together: them.devices.map((d) => ({ name: d.name })), theirs: them.counts, mine };
  }

  private hostingView(): MeshHosting | null {
    const h = this.#hosting;
    if (!h) return null;
    const prompt = this.#svc.pairingPrompt();
    if (prompt) {
      h.who = { name: prompt.name, platform: prompt.platform };
      h.number = prompt.sas;
      h.combine = prompt.joining ? this.combineView(prompt.joining, this.#svc.holdingCounts()) : undefined;
    }
    const last = this.#svc.pairingState().events.at(-1);
    let stage: MeshHosting['stage'];
    if (prompt) stage = 'asking';
    else if (h.decided === 'no' || last === 'joiner-declined') stage = 'declined';
    else if (last === 'welcome-sent') stage = 'added';
    else if (last === 'offer-sent') stage = 'waiting-agree';
    else if (this.#now() >= h.expiresAtMs) stage = 'closed';
    else stage = 'waiting';
    // WHY the code is dropped once it has been used, declined or has run out (review F12): there is no reason to keep sending it
    const live = stage === 'waiting' || stage === 'asking';
    return { stage, code: live ? h.code : '', expiresAtMs: h.expiresAtMs, ...(h.who ? { who: h.who } : {}), ...(h.number ? { number: h.number } : {}), ...(h.combine ? { combine: h.combine } : {}) };
  }

  private joiningView(): MeshJoining | null {
    if (!this.#joinStarted) return null;
    const j = this.#svc.joinStatus();
    if (j.failed) return { stage: 'failed', failure: failureFromJoin(j.failed, j.refusal) };
    if (j.done) return { stage: 'done' };
    if (j.stage === 'merging') return { stage: 'adding', ...(j.sas ? { number: j.sas } : {}) };
    const p = this.#svc.joinPrompt();
    if (p) return { stage: 'combine', ...(p.sas ? { number: p.sas } : {}), combine: this.combineView(p.host, p.mine.counts) };
    if (j.sas) return { stage: 'number', number: j.sas };
    return { stage: 'connecting' };
  }

  /** Is it fair to judge "not seen for 30 days" now? Only when this device is connected, the relay has answered "who is on" without a break for a while, and (after this device itself was off or its clock moved) a longer while (review F3, F4b). */
  private offerGateOpen(): boolean {
    const since = this.#svc.presenceOkSince();
    if (since === null || this.#svc.status().relay !== 'ready') return false;
    return this.#now() - since >= (this.#svc.downtimeSuspect() ? this.#grace.longMs : this.#grace.ms);
  }
  /** The one-time 30-day offer: a device not heard from for 30 days, not on now, and not offered before. Counted from the LATER of its last sighting, the date its "add" entry carries (another device wrote that) and when this device first saw it listed (review F6). */
  private staleOffer(rows: MeshDeviceRow[]): MeshStaleOffer | null {
    if (!this.offerGateOpen()) return null;
    const lineage = this.lineage();
    const now = this.#now();
    for (const r of rows) {
      if (r.isThis || r.online || this.#svc.seen.wasOffered(r.id)) continue;
      const baseline = Math.max(r.lastSeenMs ?? 0, lineage.get(r.id)?.at ?? 0, this.#svc.seen.firstSeen(r.id));
      if (baseline > 0 && now - baseline >= STALE_AFTER_DAYS * DAY_MS) return { id: r.id, name: r.name, platform: r.platform, days: Math.floor((now - baseline) / DAY_MS) };
    }
    return null;
  }

  /** True for a device that is not in a set or is the only one in it (no combine question can follow its join). The screens read the same thing from the snapshot's device list. */
  private isAlone(): boolean { return !this.#svc.inSet() || this.#svc.roster.activeDevices().length <= 1; }

  // ---------------------------------------------------------------- unlock
  // WHY the target is worked out HERE from what the engine says is happening (the asking device's prompt, the joining set's offer) and not taken from the
  // caller: a screen cannot name a different target than the one on the engine's own screen. Only a removal's list comes from the screen, and the removal
  // itself recomputes the same key from its own list.
  private unlockKey(i: MeshUnlockIntent): string | null {
    // WHY the number the person SAW is checked against the engine's current question (F14): a newer pairing that appeared while they were reading
    // must not take the yes meant for the first one. A mismatch gives no key, so nothing is confirmed.
    if (i.kind === 'add') { const p = this.#svc.pairingPrompt(); return p && p.sas === i.number ? `add:${p.conn}:${p.sas}` : null; }
    if (i.kind === 'combine') { const p = this.#svc.joinPrompt(); return p && (p.sas ?? '') === i.number ? `combine:${p.sas ?? ''}` : null; }
    // WHY joining is gated too (F1): entering a set is about to trust it, even for a lone device with nothing to lose; the slip is tied to the code typed.
    if (i.kind === 'join') { const c = normalCode(i.code); return c ? `join:${c}` : null; }
    return `remove:${[...new Set(i.devices)].sort().join(',')}`;
  }
  /** Ask the operating system to prove the person is here, for ONE action. `inApp` = they pressed the app's own Confirm (counts only where there is no lock). */
  async unlock(intent: MeshUnlockIntent, inApp = false): Promise<MeshAck> {
    const key = this.unlockKey(intent);
    if (key === null && (intent.kind === 'add' ? this.#svc.pairingPrompt() : intent.kind === 'combine' ? this.#svc.joinPrompt() : null)) return fail('question-changed');
    if (key === null || (intent.kind === 'remove' && intent.devices.length === 0)) return fail('error');
    const r: UnlockOutcome = await this.#gate.request(key, PROMPT_REASON[intent.kind], inApp);
    return r.ok ? { ok: true } : fail(r.reason);
  }
  private takeUnlock(i: MeshUnlockIntent): boolean {
    const key = this.unlockKey(i);
    if (key === null) { this.#gate.burn(); return false; } // no key (the question changed or is gone): any slip still held is thrown away too
    return this.#gate.take(key); // one unlock, one action, one target
  }

  // ---------------------------------------------------------------- adding a device (this device shows the code)
  async addOpen(): Promise<MeshAck> {
    const svc = this.#svc;
    if (!svc.inSet()) return fail('not-in-set');
    if (svc.status().relay !== 'ready') return fail('relay-not-ready');
    try {
      const { code } = await svc.openPairingViaRelay();
      this.#hosting = { code, expiresAtMs: this.#now() + INVITE_LIFETIME_MS, decided: null };
      return { ok: true };
    } catch (e) {
      if (e instanceof JoinRefused) return fail(refusalReason(e.why));
      return fail('error');
    }
  }
  addClose(): MeshAck { this.#svc.closeInvite(); this.#hosting = null; return { ok: true }; }
  async addDecide(approve: boolean): Promise<MeshAck> {
    const prompt = this.#svc.pairingPrompt();
    // WHY the slip is spent BEFORE the other checks (F2): a refused or failed attempt must not leave a usable confirmation behind. The slip is tied to the question's own number.
    const confirmed = approve && !!prompt && this.takeUnlock({ kind: 'add', number: prompt.sas });
    if (!prompt || !this.#hosting) return fail('error');
    if (approve && !confirmed) return fail('needs-unlock');
    this.#hosting.decided = approve ? 'yes' : 'no';
    try { await this.#svc.hostPairingDecide(prompt.conn, approve); return { ok: true }; } catch (e) {
      if (e instanceof JoinRefused) return fail(refusalReason(e.why));
      return fail('error');
    }
  }

  // ---------------------------------------------------------------- joining (this device types or scans the code)
  async join(code: string): Promise<MeshAck> {
    // WHY ONE confirmation for a whole join: a device that is alone has no combine question to answer later, so the person confirms here, tied to the typed code (F1, F2). A device that already has
    // companions is asked "combine your devices?" after the other side agrees, and that question is where the person confirms (joinDecide, tied to its number): asking here as well would make it two.
    // WHY that is never zero: the engine does not enter or combine until joinDecide(true) is called, and joinDecide refuses without the confirmation tied to the question.
    if (this.isAlone() && !this.takeUnlock({ kind: 'join', code })) return fail('needs-unlock');
    try {
      this.#joinStarted = true;
      await this.#svc.joinWithCode(code);
      return { ok: true };
    } catch (e) {
      this.#joinStarted = false;
      if (e instanceof MeshCryptoError && e.code === 'invalid-code') return fail('bad-code');
      if (e instanceof JoinRefused) return fail(refusalReason(e.why));
      return fail('error');
    }
  }
  joinDecide(approve: boolean): MeshAck {
    // WHY no unlock for a plain join: the person at this device is the one who typed the code; the ASK is on the device already in the set (design 2.4).
    // WHY an unlock for combining two sets (threat model P-7): one side's tap must never merge two sets, so BOTH sides need the unlock. Saying no never needs one.
    const q = this.#svc.joinPrompt();
    if (approve && q && !this.takeUnlock({ kind: 'combine', number: q.sas ?? '' })) return fail('needs-unlock');
    // WHY a yes with no question pending is refused (F1): there is nothing for it to answer, and the engine must not be told yes out of turn.
    if (approve && !q) return fail('error');
    this.#svc.joinDecide(approve);
    return { ok: true };
  }
  joinCancel(): MeshAck { this.#svc.cancelJoin(); this.#joinStarted = false; return { ok: true }; }

  // ---------------------------------------------------------------- removing
  async removePreview(device: string): Promise<{ ok: true; preview: MeshRemovePreview } | { ok: false; failure: MeshFailure }> {
    if (!this.#svc.inSet()) return fail('not-in-set');
    const { rows, byId } = this.rows(new Set());
    const target = rows.find((r) => r.id === device);
    if (!target || target.isThis) return fail('not-an-active-device');
    const added = rows.filter((r) => byId.get(r.id) === device);
    this.#previews.set(device, new Set(added.map((r) => r.id)));
    return { ok: true, preview: { device: target, added } };
  }
  /** `devices[0]` is the device the person pressed Remove on; the rest are the boxes they ticked. Both must be what removePreview showed for that device (review F5). */
  async remove(devices: string[]): Promise<MeshRemoveResult> {
    const svc = this.#svc;
    const none = { removed: [] as string[], pending: [] as string[], notRemoved: devices };
    if (!svc.inSet()) return { ...fail('not-in-set'), ...none };
    const self = svc.status().deviceId;
    const active = new Set(svc.roster.activeDevices().map((d) => toHex(d.deviceId)));
    // WHY the slip is spent BEFORE the list is checked (unlock F2): a removal refused for a bad list must not leave the confirmation fresh for the next action. The slip is bound to exactly this list.
    const confirmed = this.takeUnlock({ kind: 'remove', devices });
    if (devices.length === 0 || devices.some((d) => d === self || !active.has(d))) return { ...fail('not-an-active-device'), ...none };
    const allowed = this.#previews.get(devices[0]);
    this.#previews.delete(devices[0]); // one preview, one removal attempt
    if (!allowed || new Set(devices).size !== devices.length || devices.slice(1).some((d) => !allowed.has(d))) return { ...fail('not-in-preview'), ...none };
    if (!confirmed) return { ...fail('needs-unlock'), ...none };
    const removed: string[] = [];
    const pending: string[] = [];
    for (const d of devices) {
      try { ((await svc.removeDevice(d)) === 'done' ? removed : pending).push(d); } catch {
        // WHY the answer names all three groups (review F10): the person must be told which devices ARE gone, which are saved but unconfirmed, and which were not removed.
        return { ...fail('error'), removed, pending, notRemoved: devices.filter((x) => !removed.includes(x) && !pending.includes(x)) };
      }
    }
    return { ok: true, removed, pending };
  }
  async staleAnswer(device: string, remove: boolean): Promise<MeshAck | MeshRemoveResult> {
    if (!this.#svc.isMember(device)) return fail('not-an-active-device');
    if (!remove) { await this.#svc.seen.markOffered(device); return { ok: true }; }
    // WHY looked at again right here (review F3): a popup can be minutes old. A device that is on now, or that no longer qualifies, is never removed from a stale popup.
    const online = await this.#svc.devicesOnline();
    if (online.includes(device)) return fail('device-is-on');
    const { rows } = this.rows(new Set(online));
    if (this.staleOffer(rows)?.id !== device) return fail('not-stale-now');
    await this.#svc.seen.markOffered(device);
    const pv = await this.removePreview(device);
    if (!pv.ok) return pv;
    return this.remove([device]);
  }
}
