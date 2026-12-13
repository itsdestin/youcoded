// The peer arbiter (design 5.4 "Reserving the host role", walk-through C, 5.7 "sequencer"): when two devices tap "Continue here" at once
// and NO keeper (relay or super-host) is reachable but the devices reach each other, "the lowest-ranked online device plays the register" (rank = id hashed with a shared per-meeting random value).
//
// WHAT A REGISTER IS (6.4): a small value per key, changed by compare-and-swap: "set it to X if it is still the version I last saw". The
// first of two racing devices wins; the other is told "conflict" and shows "Phone just took over this chat".
// WHAT THIS DOES NOT PROMISE (and the design does not ask it to): two devices that disagree about who is online can both think they are the
// arbiter, and both win. That is allowed: `decide` (the control log's own rule) settles it when they meet, and gives the same answer whatever a
// register said. Registers live only in the arbiter's memory; if the arbiter changes, they start empty. A request that gets no answer returns
// `no-arbiter` and the caller does what the design says for "nothing in reach": it publishes directly.
//
// This file is pure: it makes and reads the request/answer bodies and keeps the registers. The service sends them over the live lane (they are
// ordinary sealed frames of kinds `reg-ask` and `reg-answer`, so a keeper-less peer cannot forge another device's request).
import { asBytes, asMap, asText, asUint, onlyKeys, type CborValue } from '../crypto/cbor';
import { guard } from '../crypto/errors';
import { LABEL, sha256, utf8 } from '../crypto/bytes';

export const KIND_REG_ASK = 'reg-ask';
export const KIND_REG_ANSWER = 'reg-answer';
const MAX_REGISTER_BYTES = 16 * 1024;   // the relay refuses a register over 16 KiB; the arbiter plays by the same rule
const MAX_REGISTERS = 256;
const MAX_KEY_CHARS = 100;
const MAX_PENDING = 64;

/** The arbiter among the devices online right now, this one included: the device whose id, hashed together with `salt`, is lowest.
 *  WHY hashed with a salt and not the raw lowest id (review F21-23): a member could pick (grind) its own id to be the lowest and so always be the arbiter. The salt is a random value made fresh for each
 *  meeting of the devices and shared by all of them (the caller supplies it; every device must be given the same one), so no id can be chosen to win ahead of time. */
export function arbiterOf(online: readonly Buffer[], self: Buffer, salt: Buffer): Buffer {
  const rank = (d: Buffer): Buffer => sha256(utf8(`${LABEL}direct/arbiter\0`), salt, d);
  let low = self; let lowRank = rank(self);
  for (const d of online) { const r = rank(d); if (Buffer.compare(r, lowRank) < 0 || (Buffer.compare(r, lowRank) === 0 && Buffer.compare(d, low) < 0)) { low = d; lowRank = r; } }
  return low;
}

interface RegAsk { id: number; key: string; /** 'get' reads; 'set' swaps if `expect` is the token last seen (0 = never set). */ op: 'get' | 'set'; expect: number; value?: Buffer }
interface RegAnswer { id: number; res: 'ok' | 'conflict' | 'not-arbiter'; token: number; value?: Buffer }
const askBody = (a: RegAsk): CborValue => ({ id: a.id, key: a.key, op: a.op, expect: a.expect, ...(a.value ? { value: a.value } : {}) });
const answerBody = (a: RegAnswer): CborValue => ({ id: a.id, res: a.res, token: a.token, ...(a.value ? { value: a.value } : {}) });
function parseAskBody(body: unknown): RegAsk {
  return guard(() => {
    const m = asMap(body, 'reg ask'); onlyKeys(m, ['id', 'key', 'op', 'expect', 'value'], 'reg ask');
    const op = asText(m.op, 'op', 3); if (op !== 'get' && op !== 'set') throw new RangeError('op');
    const value = m.value === undefined ? undefined : asBytes(m.value, 'value');
    if (value && value.length > MAX_REGISTER_BYTES) throw new RangeError('value');
    if (op === 'set' && !value) throw new RangeError('set without value');
    return { id: asUint(m.id, 'id', 0xffffffff), key: asText(m.key, 'key', MAX_KEY_CHARS), op, expect: asUint(m.expect, 'expect'), ...(value ? { value } : {}) };
  });
}
function parseAnswerBody(body: unknown): RegAnswer {
  return guard(() => {
    const m = asMap(body, 'reg answer'); onlyKeys(m, ['id', 'res', 'token', 'value'], 'reg answer');
    const res = asText(m.res, 'res', 12); if (res !== 'ok' && res !== 'conflict' && res !== 'not-arbiter') throw new RangeError('res');
    const value = m.value === undefined ? undefined : asBytes(m.value, 'value');
    if (value && value.length > MAX_REGISTER_BYTES) throw new RangeError('value');
    return { id: asUint(m.id, 'id', 0xffffffff), res, token: asUint(m.token, 'token'), ...(value ? { value } : {}) };
  });
}

export type Reserve = { result: 'ok'; token: number; value?: Buffer } | { result: 'conflict'; token: number; value?: Buffer } | { result: 'no-arbiter' };

export interface ArbiterOptions {
  self: Buffer;
  /** Ids of the OTHER devices online (reachable) right now. */
  online: () => Buffer[];
  /** Send a request or answer to one device over the live lane; false = could not be sent. */
  send: (to: Buffer, kind: typeof KIND_REG_ASK | typeof KIND_REG_ANSWER, body: CborValue) => boolean;
  /** The random value of this meeting of the devices, the SAME on every device (see arbiterOf). */
  salt: () => Buffer;
  timeoutMs?: number;
  /** A timer (a test's clock); default a real, unreferenced one. */
  timer?: (fn: () => void, ms: number) => { cancel(): void };
}

export class PeerArbiter {
  readonly #o: ArbiterOptions;
  readonly #regs = new Map<string, { token: number; value: Buffer }>();
  readonly #pending = new Map<number, { to: string; done: (r: Reserve) => void; timer: { cancel(): void } }>();
  #next = 1;
  constructor(o: ArbiterOptions) { this.#o = o; }

  private arbiter(): Buffer { return arbiterOf(this.#o.online(), this.#o.self, this.#o.salt()); }
  /** Try to swap register `key` to `value` if it still holds the version with token `expect` (0 = unset). */
  async reserve(key: string, expect: number, value: Buffer): Promise<Reserve> {
    if (key.length > MAX_KEY_CHARS || value.length > MAX_REGISTER_BYTES) throw new RangeError('register key or value too large');
    return this.ask({ id: 0, key, op: 'set', expect, value });
  }
  /** Read register `key` (token 0 = never set). */
  async read(key: string): Promise<Reserve> { return this.ask({ id: 0, key, op: 'get', expect: 0 }); }

  private ask(a: RegAsk): Promise<Reserve> {
    const arb = this.arbiter();
    if (arb.equals(this.#o.self)) return Promise.resolve(this.apply(a));
    if (this.#pending.size >= MAX_PENDING) return Promise.resolve({ result: 'no-arbiter' });
    return new Promise((resolve) => {
      const id = this.#next++;
      const to = arb.toString('hex');
      const finish = (r: Reserve): void => { const p = this.#pending.get(id); if (!p) return; this.#pending.delete(id); p.timer.cancel(); resolve(r); };
      const ms = this.#o.timeoutMs ?? 3000;
      const timer = this.#o.timer ? this.#o.timer(() => finish({ result: 'no-arbiter' }), ms) : (() => { const t = setTimeout(() => finish({ result: 'no-arbiter' }), ms); t.unref?.(); return { cancel: () => clearTimeout(t) }; })();
      this.#pending.set(id, { to, done: finish, timer });
      if (!this.#o.send(arb, KIND_REG_ASK, askBody({ ...a, id }))) finish({ result: 'no-arbiter' });
    });
  }
  private apply(a: RegAsk): Reserve {
    const cur = this.#regs.get(a.key) ?? { token: 0, value: Buffer.alloc(0) };
    if (a.op === 'get') return { result: 'ok', token: cur.token, ...(cur.token ? { value: cur.value } : {}) };
    if (cur.token !== a.expect) return { result: 'conflict', token: cur.token, value: cur.value };
    if (!this.#regs.has(a.key) && this.#regs.size >= MAX_REGISTERS) return { result: 'no-arbiter' }; // (full: the caller publishes directly, as with nothing in reach)
    const token = cur.token + 1;
    this.#regs.set(a.key, { token, value: a.value as Buffer });
    return { result: 'ok', token };
  }

  /** A verified `reg-ask` frame from device `from`. Answers it (as the arbiter) or says "not-arbiter". Never throws on a bad body: the frame is just not answered. */
  onAsk(from: Buffer, body: unknown): void {
    let a: RegAsk;
    try { a = parseAskBody(body); } catch { return; /* benign: a malformed request from a paired device is ignored; the asker times out into "no-arbiter" */ }
    if (!this.arbiter().equals(this.#o.self)) { this.#o.send(from, KIND_REG_ANSWER, answerBody({ id: a.id, res: 'not-arbiter', token: 0 })); return; }
    const r = this.apply(a);
    if (r.result === 'no-arbiter') return;
    this.#o.send(from, KIND_REG_ANSWER, answerBody({ id: a.id, res: r.result, token: r.token, ...(r.value ? { value: r.value } : {}) }));
  }
  /** A verified `reg-answer` frame from `from`. Only the device that was asked can answer. */
  onAnswer(from: Buffer, body: unknown): void {
    let a: RegAnswer;
    try { a = parseAnswerBody(body); } catch { return; /* benign: a malformed answer is ignored; the ask times out */ }
    const p = this.#pending.get(a.id);
    if (!p || p.to !== from.toString('hex')) return;
    if (a.res === 'not-arbiter') p.done({ result: 'no-arbiter' });
    else if (a.res === 'ok') p.done({ result: 'ok', token: a.token, ...(a.value ? { value: a.value } : {}) });
    else p.done({ result: 'conflict', token: a.token, ...(a.value ? { value: a.value } : {}) });
  }
}
