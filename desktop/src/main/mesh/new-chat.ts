// Starting a new chat on another device that is on. The asking device names choices (mesh/watch/policy.ts `newChatWish`); the device that will run the chat checks
// them, starts it, takes it as its own and answers the chat id and the version to watch. Live frames only: nothing is kept at the relay or delivered later.
//
// NEVER TWO CHATS FOR ONE REQUEST: the request id is written down BEFORE anything is started, so a repeat (a lost answer, "Try again", a restart in between) is
// answered from that record. NEVER A STRAY START: a start needs a number this device made up in the last two minutes, so a delayed or replayed frame does nothing.
import { randomBytes } from 'node:crypto';
import { asMap, asText, type CborValue } from './crypto/cbor';
import { MeshCryptoError, guard } from './crypto/errors';
import type { Link, LinkFrame } from './link';
import { newChatWish } from './watch/policy';
import type { NewChatStart } from './move-bridge';
import type { MeshNewChatFailure, MeshNewChatOffer, MeshNewChatWish } from '../../shared/mesh-devices-types';

export const GROUP_NEW_CHAT = 'mesh.newchat';
const KIND_ASK = 'newchat.ask';
const KIND_ANSWER = 'newchat.answer';
export const isNewChatKind = (kind: string): boolean => kind === KIND_ASK || kind === KIND_ANSWER;

const WORKING = 'working';
const REFUSALS: readonly MeshNewChatFailure[] = ['busy', 'bad-request', 'project-missing', 'model-missing', 'signed-out', 'claude-missing', 'agy-missing', 'agy-signed-out', 'agy-notice', 'cannot-start', 'unknown-result', 'not-available', 'update-needed'];
const NUMBER_MS = 120_000;
const WORKING_STEP_MS = 1_000;
const WORKING_LIMIT_MS = 100_000;
const KEEP_MS = 24 * 3600_000;
const KEEP_MAX = 200;
/** A paired device may start this many chats here in ten minutes, one at a time: enough for a person, not for a loop. */
const STARTS_PER_WINDOW = 20;
const WINDOW_MS = 600_000;
const DATA_MAX = 900_000;

/** One request as this device remembers it. No `result` = started, outcome never written (a quit in the middle). */
export interface NewChatRecord { key: string; at: number; result?: { ok: true; chat: string; version: string } | { ok: false; reason: MeshNewChatFailure; detail?: string } }
interface NewChatStore { load(): Promise<NewChatRecord[]>; save(records: NewChatRecord[]): Promise<void> }

/** What the device that runs the new chat does. */
interface NewChatPort {
  /** Null: this device cannot start chats for anyone (nothing bound to start them with). */
  offer(): Promise<MeshNewChatOffer | null>;
  start(wish: MeshNewChatWish): Promise<NewChatStart>;
  /** Take the started chat as this device's own, so it can be watched at once. The version to watch, or null. */
  claim(chat: string): Promise<string | null>;
  /** The chat could not be taken: end what was started, so nothing runs that the asking device was not given. */
  abandon(chat: string): Promise<void>;
}

export type NewChatOutcome<T> = ({ ok: true } & T) | { ok: false; reason: MeshNewChatFailure; detail?: string };

interface Answer { id: string; ok: boolean; reason?: string; num?: string; detail?: string; data?: string }
const ID = /^[A-Za-z0-9]{8,64}$/;
const NUM = /^([A-Za-z0-9]{8,64}|-)$/;
const OPS = ['offer', 'number', 'start'] as const;
type Op = (typeof OPS)[number];
const text = (v: unknown, what: string, re: RegExp, max: number): string => { const s = asText(v, what, max); if (!re.test(s)) throw new MeshCryptoError('malformed', what); return s; };

function parseAsk(body: unknown): { id: string; op: Op; num: string; wish: string } {
  return guard(() => {
    const m = asMap(body, KIND_ASK); 
    const op = asText(m.op, 'op', 64) as Op;   // an op from a newer build is answered 'update-needed', not dropped
    const id = text(m.id, 'id', ID, 64);
    if (!(OPS as readonly string[]).includes(op)) return { id, op, num: '', wish: '' };   // WHY: its other fields are the newer build's business
    return { id, op, num: text(m.num, 'num', NUM, 64), wish: asText(m.wish, 'wish', 32_000) };
  });
}
function parseAnswer(body: unknown): Answer {
  return guard(() => {
    const m = asMap(body, KIND_ANSWER); 
    if (typeof m.ok !== 'boolean') throw new MeshCryptoError('malformed', 'ok');
    const said = m.reason === undefined ? undefined : asText(m.reason, 'reason', 40);
    const reason = said === undefined || said === WORKING || (REFUSALS as readonly string[]).includes(said) ? said : 'update-needed';   // a newer build's reason
    return {
      id: text(m.id, 'id', ID, 64), ok: m.ok, ...(reason === undefined ? {} : { reason }), ...(m.num === undefined ? {} : { num: text(m.num, 'num', NUM, 64) }),
      ...(m.detail === undefined ? {} : { detail: asText(m.detail, 'detail', 2_000) }), ...(m.data === undefined ? {} : { data: asText(m.data, 'data', DATA_MAX) }),
    };
  });
}

export interface NewChatOptions {
  self: string;
  link: Pick<Link, 'sendLive'>;
  isMember(device: string): boolean;
  setTimeout(fn: () => void, ms: number): { cancel(): void };
  now(): number;
  store: NewChatStore;
  port: NewChatPort;
  log?: (event: string, fields?: Record<string, string | number | boolean>) => void;
  /** Test seam: how long one answer is waited for, and how many silent asks before giving up. */
  /** Is `device` sending us something? Its answer then waits in line behind that (a slow link), so silence is not counted against it. */
  sending?: (device: string) => boolean;
  waitMs?: number;
  tries?: number;
}

export class NewChats {
  readonly #o: NewChatOptions;
  readonly #waiting = new Map<string, (a: Answer) => void>();
  readonly #working = new Set<string>();
  readonly #numbers = new Map<string, { from: string; at: number }>();
  readonly #starts = new Map<string, number[]>();
  #records: Promise<Map<string, NewChatRecord>> | null = null;
  #writing: Promise<unknown> = Promise.resolve();
  #stopped = false;
  constructor(o: NewChatOptions) { this.#o = o; }
  stop(): void { this.#stopped = true; }

  // ---------------------------------------------------------------- the asker
  async offer(device: string): Promise<NewChatOutcome<{ offer: MeshNewChatOffer }>> {
    const a = await this.call(device, this.newId(), 'offer', '-', '');
    if (a === 'offline') return { ok: false, reason: 'device-offline' };
    if (!a) return { ok: false, reason: 'no-answer' };
    if (!a.ok) return { ok: false, reason: (a.reason ?? 'not-available') as MeshNewChatFailure };
    try { return { ok: true, offer: JSON.parse(a.data ?? '') as MeshNewChatOffer }; }
    catch { return { ok: false, reason: 'not-available' }; /* benign: an answer that is not one */ }
  }
  /** `request` is the caller's, kept across its retries. */
  async start(device: string, request: string, wish: MeshNewChatWish): Promise<NewChatOutcome<{ chatId: string; version: string }>> {
    if (!ID.test(request) || !newChatWish(wish)) return { ok: false, reason: 'bad-request' };
    const num = await this.call(device, this.newId(), 'number', '-', '');
    if (num === 'offline') return { ok: false, reason: 'device-offline' };
    if (!num?.ok || !num.num) return { ok: false, reason: (num?.reason as MeshNewChatFailure | undefined) ?? 'no-answer' };
    const a = await this.call(device, request, 'start', num.num, JSON.stringify(wish));
    // (a frame that could not be sent here was sent once before or not at all; either way the same request asks again safely)
    if (a === 'offline') return { ok: false, reason: 'device-offline' };
    if (!a) return { ok: false, reason: 'no-answer' };
    if (!a.ok) return { ok: false, reason: (a.reason ?? 'cannot-start') as MeshNewChatFailure, ...(a.detail ? { detail: a.detail } : {}) };
    try {
      const d = JSON.parse(a.data ?? '') as { chat?: unknown; version?: unknown };
      if (typeof d.chat === 'string' && /^(claude-code|native|antigravity):[A-Za-z0-9._-]{1,160}$/.test(d.chat) && typeof d.version === 'string' && /^[0-9a-f]{2,128}$/.test(d.version)) return { ok: true, chatId: d.chat, version: d.version };
    } catch { /* benign: falls through to the refusal below */ }
    return { ok: false, reason: 'unknown-result' };
  }
  private async call(to: string, id: string, op: Op, num: string, wish: string): Promise<Answer | null | 'offline'> {
    if (!this.#o.isMember(to) || to === this.#o.self) return 'offline';
    const tries = this.#o.tries ?? 3; const waitMs = this.#o.waitMs ?? 6000; const until = this.#o.now() + WORKING_LIMIT_MS;
    let silent = 0; let sent = false;
    while (silent < tries && this.#o.now() < until && !this.#stopped) {
      const answer = this.listen(`${to}|${id}`, waitMs);
      if (!this.#o.link.sendLive({ group: GROUP_NEW_CHAT, kind: KIND_ASK, body: { id, op, num, wish }, to: Buffer.from(to, 'hex') })) { this.#waiting.delete(`${to}|${id}`); if (!sent) return 'offline'; silent++; await this.delay(waitMs); continue; }
      sent = true;
      const a = await answer;
      if (!a) { if (!this.#o.sending?.(to)) silent++; continue; }
      if (a.reason !== WORKING) return a;
      silent = 0; await this.delay(WORKING_STEP_MS);
    }
    return null;
  }
  private listen(key: string, ms: number): Promise<Answer | null> {
    return new Promise((resolve) => {
      const t = this.#o.setTimeout(() => { this.#waiting.delete(key); resolve(null); }, ms);
      this.#waiting.set(key, (a) => { t.cancel(); this.#waiting.delete(key); resolve(a); });
    });
  }
  private delay(ms: number): Promise<void> { return new Promise((r) => { this.#o.setTimeout(r, ms); }); }
  private newId(): string { return randomBytes(12).toString('hex'); }

  // ---------------------------------------------------------------- the device asked
  async onFrame(f: LinkFrame): Promise<void> {
    const from = f.header.from.toString('hex');
    if (f.header.kind === KIND_ANSWER) { const a = parseAnswer(f.body); this.#waiting.get(`${from}|${a.id}`)?.(a); return; }
    const ask = parseAsk(f.body);
    if (!this.#o.isMember(from) || this.#stopped) return;
    const send = (a: Omit<Answer, 'id'>): void => { this.#o.link.sendLive({ group: GROUP_NEW_CHAT, kind: KIND_ANSWER, body: { id: ask.id, ...a } as unknown as CborValue, to: f.header.from }); };
    // WHY not awaited: a start takes many seconds and the frames behind this one must not wait for it
    void this.answer(from, ask, send).catch(() => { this.#o.log?.('new-chat-failed'); send({ ok: false, reason: 'cannot-start' }); });
  }
  private async answer(from: string, ask: { id: string; op: Op; num: string; wish: string }, send: (a: Omit<Answer, 'id'>) => void): Promise<void> {
    if (!(OPS as readonly string[]).includes(ask.op)) return send({ ok: false, reason: 'update-needed' });   // WHY first: an operation a newer build added must never be taken as "start"
    if (ask.op === 'offer') {
      const offer = await this.#o.port.offer();
      return send(offer ? { ok: true, data: JSON.stringify(fit(offer)) } : { ok: false, reason: 'not-available' });
    }
    if (ask.op === 'number') {
      const num = this.newId(); this.#numbers.set(num, { from, at: this.#o.now() });
      for (const k of this.#numbers.keys()) { if (this.#numbers.size <= KEEP_MAX) break; this.#numbers.delete(k); }
      return send({ ok: true, num });
    }
    const key = `${from}|${ask.id}`;
    if (this.#working.has(key)) return send({ ok: false, reason: WORKING });
    this.#working.add(key);
    try {
      const records = await this.records();
      const before = records.get(key);
      if (before) return send(reply(before.result ?? { ok: false, reason: 'unknown-result' }));
      const n = this.#numbers.get(ask.num); this.#numbers.delete(ask.num);
      if (!n || n.from !== from || this.#o.now() - n.at > NUMBER_MS) return send({ ok: false, reason: 'bad-request' });
      let wish: MeshNewChatWish | null = null;
      try { wish = newChatWish(JSON.parse(ask.wish)); } catch { /* benign: not JSON: refused below */ }
      if (!wish) return send({ ok: false, reason: 'bad-request' });
      const recent = (this.#starts.get(from) ?? []).filter((t) => this.#o.now() - t < WINDOW_MS);
      // one at a time per asking device as well: `#working` holds this request, so any other of the same device is a second one
      if (recent.length >= STARTS_PER_WINDOW || [...this.#working].some((k) => k !== key && k.startsWith(`${from}|`))) return send({ ok: false, reason: 'busy' });
      this.#starts.set(from, [...recent, this.#o.now()]);
      const record: NewChatRecord = { key, at: this.#o.now() };
      records.set(key, record);
      await this.persist(records);   // before the start; if this cannot be written, nothing is started (the caller answers cannot-start)
      record.result = await this.startAndClaim(wish);
      await this.persist(records).catch(() => { this.#o.log?.('new-chat-record-failed'); /* benign: the answer is still sent; after a restart a repeat reads "unknown", never starts again */ });
      send(reply(record.result));
    } finally { this.#working.delete(key); }
  }
  private async startAndClaim(wish: MeshNewChatWish): Promise<NonNullable<NewChatRecord['result']>> {
    const failed = (): { ok: false; reason: 'cannot-start' } => { this.#o.log?.('new-chat-failed'); return { ok: false, reason: 'cannot-start' }; };
    let started: NewChatStart;
    try { started = await this.#o.port.start(wish); } catch { return failed(); /* benign: said to the asking device */ }
    if (!started.ok) return started;
    let version: string | null = null;
    try { version = await this.#o.port.claim(started.chat); } catch { this.#o.log?.('new-chat-claim-failed'); /* benign: ended and refused below */ }
    if (version) return { ok: true, chat: started.chat, version };
    await this.#o.port.abandon(started.chat).catch(() => { this.#o.log?.('new-chat-abandon-failed'); /* benign: it stays in this device's own open chats */ });
    return failed();
  }
  /** The chats started here for other devices (as far back as the record goes). */
  async startedChats(): Promise<string[]> {
    return [...(await this.records()).values()].flatMap((r) => (r.result?.ok ? [r.result.chat] : []));
  }
  private records(): Promise<Map<string, NewChatRecord>> {
    return (this.#records ??= this.#o.store.load().then((all) => new Map(all.map((r) => [r.key, r]))));
  }
  private persist(records: Map<string, NewChatRecord>): Promise<unknown> {
    for (const [k, r] of records) if (!this.#working.has(k) && (this.#o.now() - r.at > KEEP_MS || records.size > KEEP_MAX)) records.delete(k);   // (oldest first)
    const next = this.#writing.then(() => this.#o.store.save([...records.values()]));
    this.#writing = next.catch(() => { /* benign: only the queue's copy */ });
    return next;
  }
}

function reply(r: NonNullable<NewChatRecord['result']>): Omit<Answer, 'id'> {
  return r.ok ? { ok: true, data: JSON.stringify({ chat: r.chat, version: r.version }) } : { ok: false, reason: r.reason, ...(r.detail ? { detail: r.detail.slice(0, 500) } : {}) };
}
/** An offer is one message. WHY the model list goes whole or not at all: a shortened one silently loses whole providers. */
function fit(offer: MeshNewChatOffer): MeshNewChatOffer {
  return Buffer.byteLength(JSON.stringify(offer)) <= DATA_MAX ? offer : { ...offer, nativeModels: { ...offer.nativeModels, catalog: [] } };
}
