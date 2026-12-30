// "Run it there": move a chat to another of the person's devices. Only the device running the chat (the OWNER) gives it away.
//
//   asker  --give-->  owner   "run this chat on B" (with `check`: only ask; the answer carries a number the owner made up, which names the move for 2 minutes)
//   owner  --ready->  B       "can you run it, and do you hold THIS copy to line N?"
//   owner              closes its program, reads the file to the end, asks `ready` again, then writes the hand-over entry: that one write is the move
//   owner  --yours->  B       "it is yours": B starts it and answers whether it runs
//
// Before the write a failure leaves the chat where it was; after it the chat is B's, running or not. Clocks decide one thing only (a close against a press that had not heard of it: session-opens.ts `outlived`), and no timer lets a message through.
import { splitChatId } from './transcript-place';
import { WOULD_NOT_END } from './move-bridge';
import { asMap, asText, asUint, type CborValue } from './crypto/cbor';
import { MeshCryptoError, guard } from './crypto/errors';
import type { LinkFrame } from './link';
import type { FinalCopy } from './host-change';
import { randomBytes } from 'node:crypto';
import { Presses } from './presses';

export const GROUP_MOVE = 'mesh.move';
const KIND_MOVE_ASK = 'move.ask';
const KIND_MOVE_ANSWER = 'move.answer';
export const isMoveKind = (kind: string): boolean => kind === KIND_MOVE_ASK || kind === KIND_MOVE_ANSWER;

/** The named reasons a move is refused. Letters and dashes only: they travel as words and become `MeshFailure` reasons at the asker. */
export type MoveRefusal = 'busy' | 'project-missing' | 'chat-not-found' | 'chat-checking' | 'chat-unreachable' | 'chat-arriving' | 'chat-too-big' | 'reply-running' | 'message-waiting' | 'model-missing' | 'signed-out' | 'claude-missing' | 'agy-missing' | 'agy-signed-out' | 'agy-notice' | 'cannot-start' | 'stale' | 'error' | 'update-needed' | 'cancelled' | 'no-room';
const REFUSALS: readonly string[] = ['busy', 'project-missing', 'chat-not-found', 'chat-checking', 'chat-unreachable', 'chat-arriving', 'chat-too-big', 'reply-running', 'message-waiting', 'model-missing', 'signed-out', 'claude-missing', 'agy-missing', 'agy-signed-out', 'agy-notice', 'cannot-start', 'stale', 'error', 'update-needed', 'cancelled', 'no-room'];
/** The running device's answer to "may I move it?", asked while the target still fetches its files. */
export interface Ahead { owner: string; at: number; said: AnswerBody | null | 'offline' }
type AskOptions = { press?: string; act?: number; model?: string; provider?: string; talk?: boolean; start?: boolean; copy?: CopyStep };
const wishOf = (o: AskOptions): MoveWish => ({ ...(o.press ? { press: o.press } : {}), ...(o.act ? { act: o.act } : {}), model: o.model ?? null, prov: o.provider ?? null, talk: o.talk === true, start: o.start !== false, ...(o.copy ? { copy: o.copy } : {}) });

/** `give` = asker to owner; `ready` and `yours` = owner to target; `take` = asker to target when no device runs the chat, so there is nobody to give it.
 *  `prepare` = asker to target, before any `give`: fetch the chat's files while it stays usable. `cancel` = asker to owner and target. An older build answers both `update-needed`. */
type MoveRole = 'give' | 'ready' | 'yours' | 'take' | 'prepare' | 'cancel' | 'press' | 'release';
const ROLES: readonly string[] = ['give', 'ready', 'yours', 'take', 'prepare', 'cancel', 'press', 'release'];
/** How long waiting messages are held back with no word from the move's asker (it asks again every few seconds). */
const PAUSE_LEASE_MS = 60_000;
/** Refusals after which the same press asks again. */
const WAITS: readonly string[] = ['reply-running', 'message-waiting', 'chat-arriving'];
/** The answer to a repeat of a request that is still being worked on. */
const WORKING = 'working';
/** How long a move's number is good for, by the owner's own clock: a request that arrives later does nothing. */
const NUMBER_MS = 120_000;
/** Longer than the longest a start on the target may take (move-follow.ts START_LIMIT_MS, 60 s). */
const START_ANSWER_MS = 75_000;
/** The longest a device keeps asking about a request the other says it is still working on. */
const WORKING_LIMIT_MS = 180_000;
/** How long a chat already handed over is waited for on its target (within the asker's WORKING_LIMIT_MS, after the start it may still make). */
const SETTLE_LIMIT_MS = 90_000;
const END_AGAIN_MS = 3_000;
const WORKING_STEP_MS = 1_000;
/** How long the device a chat is going to may leave "are the files in?" unanswered before the move ends as no answer. */
const FILES_SILENCE_MS = 60_000;
const NONE = '-';

/** What travels with a move, the same at every step. */
export interface MoveWish {
  /** The model alias the person picked because the target lacks the chat's own (null: the chat's own). */
  model: string | null;
  /** The provider the chat runs on (null: not known / not an assistant chat). */
  prov: string | null;
  /** The target starts it without the project folder. */
  talk: boolean;
  /** False: the target's own window opens it, so nothing is started for it. */
  start: boolean;
  /** Not a move: a question about, or the start of, a copy of the chat's project onto the target. Answered as `project-missing` with the answer as its detail. */
  copy?: CopyStep;
  /** The id of the person's press (presses.ts): a Cancel names it, a close marks it dead, and it travels with every ask. */
  press?: string;
  /** Set only for a chat with no message yet: the target starts it new, under the same id, with these. */
  fresh?: FreshChat;
  /** When the person pressed, by the clock of the computer they pressed on: a close made later ends the chat wherever this press put it. */
  act?: number;
  /** ready: the bytes the chat takes (its transcript; the helpers' work and attached files beside it), so a target without room says so before anything is closed. */
  size?: { chat: number; side: number };
  /** yours: the leaving device's mark of the files beside the chat (side-files/sync.ts `mark`) */
  side?: string;
}
/** A chat with no message yet has nothing in the store to say where and how it runs, so the device running it says so with the move. `cwd` null: "No folder". */
export interface FreshChat { cwd: string | null; model: string | null; mode: string | null; effort: string | null; fast: boolean | null; /** `cwd` is the sender's home folder */ home?: true }
export type CopyStep = 'facts' | 'start' | 'combine' | 'apart' | 'status' | 'stop';
const COPY_STEPS: readonly string[] = ['facts', 'start', 'combine', 'apart', 'status', 'stop'];
interface AskBody { act?: number; size?: string; id: string; chat: string; role: MoveRole; check: boolean; /** give: the target */ to: string; /** give: the number a check answered ('-' = none) */ num: string; prov: string; press?: string; mdl: string; talk: boolean; start: boolean; copy?: string; fresh?: string; /** ready: the copy the target must hold */ fin?: string; /** yours: the hand-over entry */ entry?: string; side?: string }
interface AnswerBody { id: string; ok: boolean; reason?: string; num?: string; /** `cannot-start`: what the program said */ detail?: string }
const SIZE = /^[0-9]{1,15}\.[0-9]{1,15}$/;
const sizeParse = (s: string | undefined): MoveWish['size'] => { if (!s) return undefined; const [chat, side] = s.split('.').map(Number); return { chat, side }; };
const FIN = /^[0-9a-f]{2,128}\.[0-9]{1,10}\.[0-9a-f]{64}$/;
const finText = (f: FinalCopy): string => `${f.v}.${f.lines}.${f.hash}`;
const finParse = (s: string | undefined): FinalCopy | undefined => { if (!s || !FIN.test(s)) return undefined; const [v, l, h] = s.split('.'); return { v, lines: Number(l), hash: h }; };
const ID = /^[A-Za-z0-9]{8,64}$/;
const NUM = /^([A-Za-z0-9]{8,64}|-)$/;
const DEV = /^([0-9a-f]{32}|-)$/;
const PROV = /^([A-Za-z0-9._:/-]{1,80}|-)$/;
const MODEL = /^([A-Za-z0-9._:/[\]-]{1,80}|-)$/;
const ENTRY = /^[0-9a-f]{16,64}$/;
const MARK = /^[0-9a-f]{64}$/;
const PRESS = /^[A-Za-z0-9-]{1,64}$/;
const DETAIL_MAX = 600;
/** A `model-missing` refusal carries the refusing device's WHOLE model list as its detail: one message, with room for thousands of models under the 1 MiB frame limit. */
const OFFER_MAX = 900_000;
const text = (v: unknown, what: string, re: RegExp, max: number): string => { const s = asText(v, what, max); if (!re.test(s)) throw new MeshCryptoError('malformed', what); return s; };
const chatId = (v: unknown): string => { const s = asText(v, 'chat', 200); if (!splitChatId(s)) throw new MeshCryptoError('malformed', 'chat'); return s; };
const bool = (v: unknown, what: string): boolean => { if (typeof v !== 'boolean') throw new MeshCryptoError('malformed', what); return v; };

function copyStep(v: unknown): string { return asText(v, 'copy', 8); }
const FRESH_MAX = 4_000;
function parseFresh(s: string): FreshChat {
  let v: Partial<FreshChat>;
  try { v = JSON.parse(s) as Partial<FreshChat>; } catch { throw new MeshCryptoError('malformed', 'fresh'); }
  const str = (x: unknown): string | null => { if (x !== null && typeof x !== 'string') throw new MeshCryptoError('malformed', 'fresh'); return x; };
  if (!v || typeof v !== 'object' || (v.fast !== null && typeof v.fast !== 'boolean')) throw new MeshCryptoError('malformed', 'fresh');
  return { cwd: str(v.cwd), model: str(v.model), mode: str(v.mode), effort: str(v.effort), fast: v.fast, ...(v.home === true ? { home: true as const } : {}) };
}
function freshText(v: unknown): string { const s = asText(v, 'fresh', FRESH_MAX); parseFresh(s); return s; }
function parseAsk(body: unknown): AskBody {
  return guard(() => {
    const m = asMap(body, 'move.ask'); 
    const role = asText(m.role, 'role', 16);   // a role from a newer build is answered 'update-needed' (serve), not dropped
    return { ...(m.size === undefined ? {} : { size: text(m.size, 'size', SIZE, 32) }), id: text(m.id, 'id', ID, 64), chat: chatId(m.chat), role: role as MoveRole, check: bool(m.check, 'check'), to: text(m.to, 'to', DEV, 32), num: text(m.num, 'num', NUM, 64), prov: text(m.prov, 'prov', PROV, 80), mdl: text(m.mdl, 'mdl', MODEL, 80), talk: bool(m.talk, 'talk'), start: bool(m.start, 'start'), ...(m.copy === undefined ? {} : { copy: copyStep(m.copy) }), ...(m.fresh === undefined ? {} : { fresh: freshText(m.fresh) }), ...(m.press === undefined ? {} : { press: text(m.press, 'press', PRESS, 64) }), ...(m.fin === undefined ? {} : { fin: text(m.fin, 'fin', FIN, 300) }), ...(m.entry === undefined ? {} : { entry: text(m.entry, 'entry', ENTRY, 64) }), ...(m.side === undefined ? {} : { side: text(m.side, 'side', MARK, 64) }), ...(m.act === undefined ? {} : { act: asUint(m.act, 'act') }) };
  }) as AskBody;
}
function parseAnswer(body: unknown): AnswerBody {
  return guard(() => {
    const m = asMap(body, 'move.answer'); 
    const said = m.reason === undefined ? undefined : asText(m.reason, 'reason', 40);
    // WHY not refused: a reason this build does not know comes from a newer one; dropping the answer would read as no answer at all
    const reason = said === undefined || said === WORKING || REFUSALS.includes(said) ? said : 'update-needed';
    const num = m.num === undefined ? undefined : text(m.num, 'num', NUM, 64);
    const detail = m.detail === undefined ? undefined : asText(m.detail, 'detail', OFFER_MAX);
    return { id: text(m.id, 'id', ID, 64), ok: bool(m.ok, 'ok'), ...(reason === undefined ? {} : { reason }), ...(num === undefined ? {} : { num }), ...(detail === undefined ? {} : { detail }) };
  }) as AnswerBody;
}

/** What the asker is told. `no-answer`: nothing came back in time (the asker checks the control log before saying so). `offline`: the frame could not even be sent. */
export type MoveOutcome =
  | { ok: true }
  | { ok: false; reason: MoveRefusal | 'offline' | 'no-answer'; detail?: string };
export type PortAnswer = { ok: true } | { ok: false; reason: MoveRefusal; detail?: string };

/** What this device is asked to do, as the owner or as the target. */
export interface MoveTargetPort {
  /** Where and how a chat with no message yet runs; null for a chat that has messages (its own file says it). */
  fresh?(chat: string): Promise<FreshChat | null>;
  /** Which device the control log names as running the chat NOW ('pending': not settled), read fresh. Throws when it cannot be read. */
  hostNow(chat: string): Promise<string | null>;
  // ---- the owner
  runsHere(chat: string): boolean;
  startUnderWay(chat: string): boolean;
  replyRunning(chat: string): boolean;
  replyWhy?(chat: string): string;
  /** Is a message waiting to be sent, or sent and not yet proven to have arrived? */
  messageWaiting(chat: string): boolean;
  /** Stop sending what is waiting, without changing it, and name it. A real move marks it "not sent" when it ends the session. */
  pauseWaiting?(chat: string): Promise<string[]>;
  /** The move did not happen: those are sent as they would have been, in their old order (also after the chat was closed and reopened). */
  resumeWaiting?(chat: string, ids: string[]): Promise<void>;
  providerOf(chat: string): string | null;
  /** The provider this device last ran the chat on, for a chat not open here. */
  savedProvider?(chat: string): Promise<string | null>;
  modeOf(chat: string): string | null;
  /** This device's own final copy of the chat, after everything in the chat's file was copied into the store. Throws 'behind' when the store cannot catch up; null: none to name. */
  finalOf(chat: string): Promise<FinalCopy | null>;
  /** Close the chat's program. Resolves only when it has exited. */
  endSession(chat: string): Promise<{ windowId: number | null; sessionId?: string }>;
  /** Write the hand-over. Null: there is no host entry of this device's to hand over. */
  handOver(chat: string, to: string, fin: FinalCopy, mode: string | null): Promise<string | null>;
  /** The mark of the files beside the chat, read once its program has closed; null: none to give. */
  sideMark?(chat: string): Promise<string | null>;
  /** Open the chat again after a move that did not happen. */
  reopen(chat: string): Promise<void>;
  /** The chat is gone: show its copy on the other device in the window that had it (unless that window made the move). */
  gone(chat: string, to: string, windowId: number | null, sessionId: string | undefined, askedHere: boolean): void;
  // ---- the target
  /** Can this device run the chat, and does it hold `fin` readably? null = yes (and a yes is remembered for that copy, briefly). Without `fin` only the first question is asked. */
  ready(chat: string, fin: FinalCopy | null, wish: MoveWish): Promise<MoveRefusal | null>;
  /** The owner: what the chat weighs, for the target's room check. null: not known, and nothing is refused for it. */
  sizeOf?(chat: string): Promise<MoveWish['size'] | null>;
  /** Fetch the chat's files ahead of a move; nothing is held or changed. `chat-arriving`: ask again. */
  prepare?(chat: string, wish: MoveWish): Promise<MoveRefusal | null>;
  /** The person cancelled: stop that fetch. */
  cancelPrepare?(chat: string, press: string | undefined): void;
  /** After `ready` said `model-missing`: this device's models for the chat, as text (undefined: none to offer). */
  offer?(chat: string): Promise<string | undefined>;
  /** The hand-over `entry` names this device: take the chat in and, if `wish.start` and the yes is recent, start it. */
  yours(chat: string, entry: string, from: string, wish: MoveWish): Promise<PortAnswer>;
  /** No device runs the chat: take it, as "Continue here" does. */
  take(chat: string, wish: MoveWish): Promise<PortAnswer>;
}
export interface MoverOptions {
  self: string;
  presses?: Presses;
  link: { sendLive(a: { group: string; kind: string; body: CborValue; to?: Buffer }): boolean };
  /** The chat holds something a newer YouCoded wrote: it is not handed over or started by this one. */
  needsUpdate?(chat: string): boolean;
  isMember(deviceHex: string): boolean;
  port: MoveTargetPort;
  setTimeout(fn: () => void, ms: number): { cancel(): void };
  /** A device's name for the "moving to <name>" answer a refused message gets. */
  nameOf?(deviceHex: string): string | null;
  now?(): number;
  /** Test seam: how long the asker waits for one answer, and how many times it asks (with the SAME request id). */
  waitMs?: number;
  tries?: number;
  newId?: () => string;
  log?: (event: string, fields?: Record<string, string | number>) => void;
  /** Is `device` sending us something? Its answer then waits in line behind that (a slow link), so silence is not counted against it. */
  sending?: (device: string) => boolean;
}

const REMEMBER = 200;
const bounded = <K, V>(m: Map<K, V>, k: K, v: V): void => { m.set(k, v); if (m.size > REMEMBER) m.delete(m.keys().next().value as K); };
// WHY a list is never cut (it is sent whole or not at all): a shortened one silently loses whole providers
const fitted = (reason: MoveRefusal, detail: string): string | undefined => (reason === 'model-missing' || reason === 'project-missing' ? (Buffer.byteLength(detail) <= OFFER_MAX ? detail : undefined) : detail.slice(0, DETAIL_MAX));
const no = (id: string, reason: MoveRefusal, detail?: string): AnswerBody => { const d = detail ? fitted(reason, detail) : undefined; return { id, ok: false, reason, ...(d ? { detail: d } : {}) }; };

/** One move of one chat to one computer, and every press that asked for it. */
interface Giving {
  to: string;
  joined: { press: string | undefined; asker: string; wish: MoveWish }[];
  /** The hand-over is written: no Cancel undoes it. */
  written?: true;
  /** It was stopped because nobody wanted it: a press arriving now starts its own. */
  over?: true;
  done?: Promise<AnswerBody>;
}
const oneGive = (to: string, wish: MoveWish, asker: string): Giving => ({ to, joined: [{ press: wish.press, asker, wish }] });

export class ChatMover {
  readonly #o: MoverOptions;
  /** Request id -> the answer already given, so a repeat is answered and never done twice. Memory only: the log covers a restart. */
  get #presses(): Presses { return (this.#o.presses ??= new Presses()); }
  readonly #done = new Map<string, AnswerBody>();
  /** Request ids being worked on here. */
  readonly #working = new Set<string>();
  /** Gives under way, by chat. */
  readonly #giving = new Map<string, Giving>();
  /** The numbers this device made up for moves of its chats. */
  readonly #numbers = new Map<string, { chat: string; at: number }>();
  /** Chats being given away from here: sends and starts are refused -> the name to say. */
  readonly #leaving = new Map<string, string>();
  /** Asker side: press -> since when its "are the files in?" has gone unanswered. */
  readonly #unansweredSince = new Map<string, number>();
  /** Asker side: request id -> who waits for its answer. */
  readonly #waiting = new Map<string, (a: AnswerBody) => void>();
  constructor(o: MoverOptions) { this.#o = o; }
  private now(): number { return (this.#o.now ?? Date.now)(); }
  private newId(): string { return (this.#o.newId ?? (() => randomBytes(12).toString('hex')))(); }
  #stopped = false;
  stop(): void { this.#stopped = true; for (const chat of [...this.#paused.keys()]) this.forgetPause(chat); }
  /** Chats whose waiting messages this device holds back for a move. */
  readonly #paused = new Map<string, { ids: Set<string>; timer?: { cancel(): void } }>();
  private async pauseFor(chat: string): Promise<void> {
    const ids = await this.#o.port.pauseWaiting?.(chat);
    if (!ids) return;
    const held = this.#paused.get(chat) ?? { ids: new Set<string>() };
    for (const id of ids) held.ids.add(id);
    this.#paused.set(chat, held);
    this.lease(chat);
  }
  // WHY a time limit: the computer that pressed may sleep or lose the network, and its retries are the only sign it still wants the move
  private lease(chat: string): void {
    const held = this.#paused.get(chat); if (!held) return;
    held.timer?.cancel();
    held.timer = this.#o.setTimeout(() => { if (this.#giving.has(chat)) this.lease(chat); else void this.letGo(chat); }, PAUSE_LEASE_MS);
  }
  private forgetPause(chat: string): void { this.#paused.get(chat)?.timer?.cancel(); this.#paused.delete(chat); }
  private async letGo(chat: string): Promise<void> {
    const held = this.#paused.get(chat); if (!held) return;
    this.forgetPause(chat);
    try { await this.#o.port.resumeWaiting?.(chat, [...held.ids]); } catch { this.#o.log?.('move-resume-failed'); /* benign: they stay listed, each with its send button */ }
  }
  /** The asker gave up for a reason the running device never hears: let what is waiting there go. */
  async release(chat: string): Promise<void> {
    const owner = await this.#o.port.hostNow(chat).catch(() => null /* benign: the time limit lets go */);
    if (owner === this.#o.self) await this.letGo(chat);
    else if (owner && owner !== 'pending') await this.call(owner, { id: this.newId(), chat, role: 'release', check: false, wish: { model: null, prov: null, talk: false, start: false } }, { tries: 2 });
  }
  private delay(ms: number): Promise<void> { return new Promise((r) => { this.#o.setTimeout(r, ms); }); }

  /** Is `chat` being moved away from here right now? null = no, otherwise the name to say ("Moving this chat to Desktop"). */
  sendHeld(chat: string): string | null { return this.#leaving.get(chat) ?? (this.#unended.has(chat) ? '' : null); }

  /** Chats whose program is still running after being forced: they take no message until it has ended. */
  readonly #unended = new Set<string>();
  private async keepEnding(chat: string, press: string | undefined): Promise<void> {
    if (this.#unended.has(chat)) return;
    this.#unended.add(chat);
    const p = this.#o.port;
    try {
      for (;;) {
        await this.delay(END_AGAIN_MS);
        if (this.#stopped) return;
        try { await p.endSession(chat); break; } catch { /* benign: still running: asked again */ }
      }
    } finally { this.#unended.delete(chat); }
    try { if ((await p.hostNow(chat)) === this.#o.self && !p.runsHere(chat) && !this.#presses.get(press)?.closed) await p.reopen(chat); } catch { this.#o.log?.('move-reopen-failed'); /* benign: the chat is still this device's and opens from the list */ }
  }

  // ---------------------------------------------------------------- the asker
  /** Move `chat` to `target` (hex), or with `check` only ask whether it could. Each call is a fresh request; one call's own retries share one id. */
  async move(target: string, chat: string, check = false, o: AskOptions & { tries?: number; waitMs?: number; ahead?: Promise<Ahead | null> } = {}): Promise<MoveOutcome> {
    const wish = wishOf(o);
    let owner: string | null;
    try { owner = await this.#o.port.hostNow(chat); } catch { this.#o.log?.('move-host-read-failed'); return { ok: false, reason: 'error' }; }
    if (owner === 'pending') return { ok: false, reason: 'chat-checking' };
    if (owner === null) return this.outcome(target === this.#o.self ? await this.take(this.newId(), chat, wish) : await this.call(target, { id: this.newId(), chat, role: check ? 'ready' : 'take', check, wish }, o));
    // WHY asked of the computer that had it at the press: if it has given the chat away since, another press won, and this one is told so rather than taking the chat from the winner
    const held = this.#presses.get(o.press)?.from;
    if (held && held !== owner && held !== target && owner !== target) {
      if (held === this.#o.self) return { ok: false, reason: 'stale' };
      const said = await this.call(held, { id: this.newId(), chat, role: 'give', check: true, to: target, wish }, o);
      // (no answer from it: nothing to go by, so the move goes on with whoever has the chat now)
      if (said && said !== 'offline' && !said.ok) return this.outcome(said);
    }
    if (owner === this.#o.self) return this.outcome(await this.give(this.newId(), chat, target, check, wish, this.#o.self));
    // WHY a number is fetched first: it is how the owner tells this request from a late or replayed one without comparing clocks
    const early = await o.ahead;
    // WHY only a recent yes is taken: a refusal may no longer hold after the fetch, and an old number is refused at the move
    const asked = early && early.owner === owner && this.now() - early.at < NUMBER_MS / 2 && early.said !== 'offline' && early.said?.ok
      ? early.said : await this.call(owner, { id: this.newId(), chat, role: 'give', check: true, to: target, wish }, o);
    // (a yes with no number: the chat is already where it was asked to be, so there is nothing to ask twice)
    if (asked === 'offline' || !asked?.ok || check || !asked.num) return this.outcome(asked);
    const dead = this.#presses.refusal(o.press); if (dead) return { ok: false, reason: dead };
    const id = this.newId();
    const said = await this.call(owner, { id, chat, role: 'give', check: false, to: target, num: asked.num, wish }, o);
    if (said) return this.outcome(said);
    // WHY the log is read before "no answer": the owner may have written the hand-over and lost only its answer
    try { if ((await this.#o.port.hostNow(chat)) === target) return { ok: true }; } catch { this.#o.log?.('move-host-read-failed'); /* benign: the log could not be read, so "moved" is not claimed */ }
    return { ok: false, reason: 'no-answer' };
  }
  /** Note who has the chat as `press` is made: `move` then hears it from that computer if another press has won meanwhile. Unreadable or unsettled: nothing is noted. */
  async pressedOn(chat: string, press: string): Promise<void> {
    const owner = await this.#o.port.hostNow(chat).catch(() => null /* benign: not known: the move goes by who has it then */);
    if (owner && owner !== 'pending') this.#presses.of(chat, press).from ??= owner;
  }
  /** `move`'s first question, sent early so it shares the wait with the target's fetch. It changes nothing on either device. Null: there is nobody else to ask. */
  async askAhead(target: string, chat: string, o: AskOptions = {}): Promise<Ahead | null> {
    try {
      const owner = await this.#o.port.hostNow(chat);
      if (!owner || owner === 'pending' || owner === target || owner === this.#o.self) return null;
      const at = this.now();
      return { owner, at, said: await this.call(owner, { id: this.newId(), chat, role: 'give', check: true, to: target, wish: wishOf(o) }) };
    } catch { return null; /* benign: the move asks again and says why */ }
  }
  /** Ask `target` about, or start, a copy of the chat's project onto it. Straight to the target: nothing about who runs the chat is asked, held or changed. */
  async askCopy(target: string, chat: string, copy: CopyStep): Promise<MoveOutcome> {
    return this.outcome(await this.call(target, { id: this.newId(), chat, role: 'ready', check: true, wish: { model: null, prov: null, talk: false, start: false, copy } }, { tries: 1, waitMs: 20_000 }));
  }
  /** Before a hand-over: let `target` fetch the chat's files. `arriving`: ask again. `cancelled`: it was closed there. Anything else (ready, refused, an older build, silence) is for the move itself to find out. */
  async prepare(target: string, chat: string, o: { model?: string; provider?: string; talk?: boolean; press?: string; act?: number } = {}): Promise<'chat-arriving' | 'cancelled' | 'error' | 'no-answer' | null> {
    let owner: string | null;
    try { owner = await this.#o.port.hostNow(chat); } catch { return null; /* benign: the move reads it again and says so */ }
    if (!owner || owner === 'pending' || owner === target) return null;
    const said = (why: string | null | undefined): 'chat-arriving' | 'cancelled' | 'error' | null => (why === 'chat-arriving' || why === 'cancelled' || why === 'error' ? why : null);
    // WHY the running computer is told of the press now, before the long fetch: a close it learns of must find the press there. Not waited for.
    if (owner !== this.#o.self) void this.call(owner, { id: this.newId(), chat, role: 'press', check: false, wish: { ...(o.press ? { press: o.press } : {}), model: null, prov: null, talk: false, start: false } }, { tries: 2 });
    const wish: MoveWish = { ...(o.press ? { press: o.press } : {}), ...(o.act ? { act: o.act } : {}), model: o.model ?? null, prov: o.provider ?? null, talk: o.talk === true, start: true };
    if (target === this.#o.self) return said(await this.#o.port.prepare?.(chat, wish));
    const asked = this.now();
    const a = await this.call(target, { id: this.newId(), chat, role: 'prepare', check: false, wish }, { tries: 2 });
    const press = o.press ?? chat;
    // WHY silence is not a yes: over a slow link the question waits behind the very files it is about, and handing over then leaves the person unable to type anywhere
    if (a === null) {
      const since = this.#unansweredSince.get(press) ?? asked;
      // (a target that is still sending is waited for longer: its answer is in line behind that)
      if (this.now() - since >= (this.#o.sending?.(target) ? WORKING_LIMIT_MS : FILES_SILENCE_MS)) { this.#unansweredSince.delete(press); return 'no-answer'; }
      bounded(this.#unansweredSince, press, since);
      return 'chat-arriving';
    }
    this.#unansweredSince.delete(press);
    return a !== 'offline' && !a.ok ? said(a.reason) : null;
  }
  /** The person cancelled a move to `target`: tell the device that would give the chat and the one fetching for it. Not waited for. */
  async cancel(target: string, chat: string, press?: string): Promise<void> {
    const owner = await this.#o.port.hostNow(chat).catch(() => null /* benign: the target is still told */);
    for (const to of new Set([owner, target])) {
      if (!to || to === 'pending') continue;
      if (to === this.#o.self) this.cancelHere(chat, press);
      else void this.call(to, { id: this.newId(), chat, role: 'cancel', check: false, wish: { ...(press ? { press } : {}), model: null, prov: null, talk: false, start: false } }, { tries: 2 });
    }
  }
  private cancelHere(chat: string, press: string | undefined): void {
    if (press) this.#presses.cancel(chat, press);
    this.#o.port.cancelPrepare?.(chat, press);
    void this.letGo(chat);
  }
  /** Has the log been told that `chat` is `device`'s? Then a press that asked for it can no longer be cancelled. */
  async hostIs(chat: string, device: string): Promise<boolean> { return (await this.#o.port.hostNow(chat).catch(() => null /* benign: not known to be handed over */)) === device; }
  private outcome(a: AnswerBody | null | 'offline'): MoveOutcome {
    if (a === 'offline') return { ok: false, reason: 'offline' };
    if (!a) return { ok: false, reason: 'no-answer' };
    if (!a.ok && a.reason === 'error' && (a.detail === 'offline' || a.detail === 'no-answer')) return { ok: false, reason: a.detail };
    return a.ok ? { ok: true } : { ok: false, reason: a.reason as MoveRefusal, ...(a.detail ? { detail: a.detail } : {}) };
  }

  /** Send a request until it is answered. null: silence. A device that says it is still working is asked again, up to a limit. */
  private async call(to: string, r: { id: string; chat: string; role: MoveRole; check: boolean; to?: string; num?: string; fin?: FinalCopy; entry?: string; wish: MoveWish }, o: { tries?: number; waitMs?: number; limitMs?: number } = {}): Promise<AnswerBody | null | 'offline'> {
    const tries = o.tries ?? this.#o.tries ?? 3; const waitMs = o.waitMs ?? this.#o.waitMs ?? 6000;
    const until = this.now() + (o.limitMs ?? WORKING_LIMIT_MS);
    const body = { id: r.id, chat: r.chat, role: r.role, check: r.check, to: r.to ?? NONE, num: r.num ?? NONE, prov: r.wish.prov ?? NONE, mdl: r.wish.model ?? NONE, talk: r.wish.talk, start: r.wish.start, ...(r.wish.act ? { act: r.wish.act } : {}), ...(r.role === 'ready' && r.wish.size ? { size: `${r.wish.size.chat}.${r.wish.size.side}` } : {}), ...(r.wish.copy ? { copy: r.wish.copy } : {}), ...(r.wish.fresh ? { fresh: JSON.stringify(r.wish.fresh) } : {}), ...(r.fin ? { fin: finText(r.fin) } : {}), ...(r.entry ? { entry: r.entry } : {}), ...(r.wish.side ? { side: r.wish.side } : {}), ...(r.wish.press ? { press: r.wish.press } : {}) };
    let sentOnce = false; let silent = 0; let unheard = 0; const asked = this.now();
    const said = (event: string): void => { this.#o.log?.(event, { chat: r.chat.slice(-8), role: r.role, ms: this.now() - asked, unanswered: unheard }); };
    while (silent < tries && this.now() < until) {
      const answer = this.listen(r.id, waitMs);
      if (!this.#o.link.sendLive({ group: GROUP_MOVE, kind: KIND_MOVE_ASK, body, to: Buffer.from(to, 'hex') })) { this.#waiting.delete(r.id); if (!sentOnce) return 'offline'; silent++; await this.delay(WORKING_STEP_MS); continue; }
      sentOnce = true;
      const a = await answer;
      // WHY logged on both sides (and every ask at the other end): a question that went unanswered says which side lost it only when the two logs can be compared
      if (!a) { if (!this.#o.sending?.(to)) silent++; unheard++; said('move-ask-unanswered'); continue; }
      if (a.reason !== WORKING) { if (unheard) said('move-ask-answered-late'); return a; }
      silent = 0;
      // WHY listened through the gap and not only slept: the answer is sent once, whenever the work ends
      const sent = await this.listen(r.id, WORKING_STEP_MS);
      if (sent && sent.reason !== WORKING) return sent;
    }
    if (sentOnce) said('move-ask-gave-up');
    return null;
  }
  private listen(reqId: string, ms: number): Promise<AnswerBody | null> {
    return new Promise<AnswerBody | null>((resolve) => {
      const t = this.#o.setTimeout(() => { this.#waiting.delete(reqId); resolve(null); }, ms);
      this.#waiting.set(reqId, (a) => { t.cancel(); this.#waiting.delete(reqId); resolve(a); });
    });
  }

  // ---------------------------------------------------------------- the owner
  /** Why this device may not give the chat away right now, or null. */
  /** A chat still starting is moved when the start has ended, either way (it is answered "arrived" before its program is up). */
  private async started(chat: string): Promise<void> {
    for (const until = this.now() + SETTLE_LIMIT_MS; this.#o.port.startUnderWay(chat) && this.now() < until && !this.#stopped;) await this.delay(WORKING_STEP_MS);
  }
  private stays(chat: string): MoveRefusal | null {
    const p = this.#o.port;
    if (p.startUnderWay(chat)) return 'busy';
    // WHY logged: a turn whose end is never heard holds every move, and only the reason says which signal stuck
    if (p.replyRunning(chat)) { this.#o.log?.('move-reply-running', { chat: chat.slice(-8), why: p.replyWhy?.(chat) ?? '' }); return 'reply-running'; }
    return p.messageWaiting(chat) ? 'message-waiting' : null;
  }
  /** A move stops only when no press joined to it still wants it: then, what to say. */
  private unwanted(g: Giving): 'cancelled' | 'error' | null {
    const off = g.joined.map((j) => this.#presses.refusal(j.press));
    return off.every((o) => o !== null) ? off[0] : null;
  }
  private async give(id: string, chat: string, to: string, check: boolean, wish: MoveWish, asker: string): Promise<AnswerBody> {
    // WHY a `check` takes no hold: it changes nothing, and a real move pressed while its answer is still out was refused as "busy"
    if (check) return this.giving(id, chat, check, wish, oneGive(to, wish, asker));
    // WHY joined and not refused: two presses for one destination are one move, and both are answered when it is done
    let g = this.#giving.get(chat);
    // WHY another destination is waited for, never refused: who has the chat is undecided until the move under way ends; then this press is told it moved, or, if that move failed, moves it
    if (g && (g.to !== to || g.over)) {
      await g.done;
      const off = this.#presses.refusal(wish.press); if (off) return no(id, off);
      return this.give(id, chat, to, check, wish, asker);
    }
    if (g) g.joined.push({ press: wish.press, asker, wish });
    else {
      g = oneGive(to, wish, asker);
      this.#giving.set(chat, g);
      g.done = this.giving(id, chat, check, wish, g).then(async (a) => {
        if (a.ok) this.forgetPause(chat); else if (!WAITS.includes(a.reason ?? '')) await this.letGo(chat);
        return a;
      }).finally(() => { this.#giving.delete(chat); this.#leaving.delete(chat); });
    }
    return { ...(await this.answerFor(g, wish.press)), id };
  }
  /** The move's answer, or at once "cancelled" for a press withdrawn while another still wants the move. */
  private answerFor(g: Giving, press: string | undefined): Promise<AnswerBody> {
    const mine = this.#presses.get(press);
    if (!mine) return g.done!;
    const withdrawn = new Promise<AnswerBody>((resolve) => {
      // (looked at a moment later: a close ends every press at once, and then none is "withdrawn while another wants it")
      const look = (): void => queueMicrotask(() => { if (!g.written && !this.unwanted(g)) resolve(no('', this.#presses.refusal(press)!)); });
      if (mine.ended.signal.aborted) look(); else mine.ended.signal.addEventListener('abort', look, { once: true });
    });
    return Promise.race([g.done!, withdrawn]);
  }
  private async giving(id: string, chat: string, check: boolean, wish: MoveWish, g: Giving): Promise<AnswerBody> {
    const p = this.#o.port;
    const to = g.to;
    try {
      const cur = await p.hostNow(chat);
      if (cur === 'pending') return no(id, 'chat-checking');
      // already where it was asked to be; an owner asked to keep its own chat makes sure it is running
      if (cur === to && to !== this.#o.self) return { id, ok: true };
      if (cur !== this.#o.self) return no(id, 'stale');
      if (to === this.#o.self) {
        // WHY a number here too: an asker that is neither device asks twice, and without one the second ask is refused and never starts the chat
        if (check) { const num = this.newId(); bounded(this.#numbers, num, { chat, at: this.now() }); return { id, ok: true, num }; }
        if (!wish.start || p.runsHere(chat)) return { id, ok: true };
        const why = await p.ready(chat, null, wish);
        return why ? no(id, why) : this.answerOf(id, await p.take(chat, wish));
      }
      // WHY waited before it is judged: a start under way ends by itself, and refusing it would tell a person the computer is busy
      await this.started(chat);
      // WHY held at the press, before "is a reply running": a move waits for that reply only. Left waiting, the next message would start here when it ends.
      if (!check) await this.pauseFor(chat);
      const stays = this.stays(chat); if (stays) return no(id, stays);
      // WHY the hold comes before anything is read: nothing may be written to the chat from here until it is given or kept
      if (!check) this.#leaving.set(chat, this.#o.nameOf?.(to) ?? 'another device');
      const fresh = await p.fresh?.(chat);
      return await this.giveHeld(id, chat, check, fresh ? { ...wish, fresh } : wish, g);
    } catch (e) {
      this.#o.log?.('move-failed', { reason: e instanceof Error ? e.message.slice(0, 40) : 'error' });
      return no(id, e instanceof Error && e.message === 'behind' ? 'chat-checking' : 'error');
    }
  }
  private async askReady(to: string, chat: string, fin: FinalCopy | null, check: boolean, wish: MoveWish): Promise<MoveRefusal | 'offline' | 'no-answer' | null> {
    const a = await this.call(to, { id: this.newId(), chat, role: 'ready', check, wish, ...(fin ? { fin } : {}) });
    if (a === 'offline') return 'offline';
    if (!a) return 'no-answer';
    if (!a.ok && a.detail) this.#offers.set(chat, a.detail); else this.#offers.delete(chat);
    return a.ok ? null : (a.reason as MoveRefusal);
  }
  private async giveHeld(id: string, chat: string, check: boolean, wish: MoveWish, g: Giving): Promise<AnswerBody> {
    const p = this.#o.port;
    const to = g.to;
    // WHY a model named WITH its provider stands: the asking device picked it because it lacks the chat's own
    let w: MoveWish = wish.model && wish.prov ? wish : { ...wish, prov: p.providerOf(chat) ?? (await p.savedProvider?.(chat)) ?? wish.prov };
    // WHY silence from the target travels as 'error' with its word in `detail`: it is not a refusal (an older asker would read an unknown reason as "update needed")
    const refused = (why: MoveRefusal | 'offline' | 'no-answer'): AnswerBody => why === 'model-missing' || why === 'project-missing' ? no(id, why, this.#offers.get(chat)) : why === 'offline' || why === 'no-answer' ? no(id, 'error', why) : why === 'no-room' ? no(id, 'error', `no-room:${this.#offers.get(chat) ?? ''}`) : no(id, why);
    // (timed for the log: the file is read to its end here and again after the program quits)
    const read = async (): Promise<FinalCopy | null> => { const at = this.now(); try { return await p.finalOf(chat); } finally { this.#o.log?.('move-file-read', { chat: chat.slice(-8), ms: this.now() - at }); } };
    let fin = check ? null : await read();
    if (!check && !fin) return no(id, 'chat-checking');
    // WHY refused without `fresh`: a chat nothing has been said in has no file to resume, so the target could not start it and it would run on neither computer (only one that can be started new under its id moves)
    if (fin && fin.lines === 0 && !w.fresh) return no(id, 'error');
    const size = check ? null : await p.sizeOf?.(chat);
    if (size) w = { ...w, size };
    // WHY another press's model: joined presses are one move, and a person who picked a model must not be told it is missing because the first press picked none, or a missing one
    const tried = new Set<string | null>();
    const another = (): MoveWish | undefined => g.joined.map((j) => j.wish).find((x) => x.model !== null && !tried.has(x.model) && !this.#presses.refusal(x.press));
    const take = (x: MoveWish): void => { w = { ...w, model: x.model, prov: x.prov ?? w.prov }; };
    const askModel = async (copy: FinalCopy | null): Promise<MoveRefusal | 'offline' | 'no-answer' | null> => {
      for (;;) {
        const mine = w.model === null ? another() : undefined; if (mine) take(mine);
        const why = await this.askReady(to, chat, copy, check, w);
        if (why !== 'model-missing') return why;
        tried.add(w.model);
        const next = another();
        // (said at once, so a press arriving from here on starts its own move)
        if (!next) { g.over = true; return why; }
        take(next);
      }
    };
    const first = await askModel(fin);
    if (first) return refused(first);
    if (check) { const num = this.newId(); bounded(this.#numbers, num, { chat, at: this.now() }); return { id, ok: true, num }; }
    const again = this.stays(chat); if (again) return no(id, again);
    const off = this.unwanted(g); if (off) { g.over = true; return no(id, off); }
    const mode = p.modeOf(chat);
    const open = p.runsHere(chat);
    let ended: { windowId: number | null; sessionId?: string } = { windowId: null };
    // WHY nothing is given when the program will not end: it could still write, and two programs would then run the chat
    // WHY asked twice: the second ask forces it. If it still runs, nothing is given and nothing reopened; keepEnding goes on.
    if (open) {
      const at = this.now();
      const stop = async (): Promise<boolean> => { try { ended = await p.endSession(chat); return true; } catch (e) { this.#o.log?.('move-end-failed'); if (e instanceof Error && e.message === WOULD_NOT_END) return false; throw e; } };
      try { if (!(await stop()) && !(await stop())) { void this.keepEnding(chat, wish.press); return no(id, 'error'); } } catch { return no(id, 'error'); }
      finally { this.#o.log?.('move-quit', { chat: chat.slice(-8), ms: this.now() - at }); }
    }
    let kept: MoveRefusal | 'offline' | 'no-answer' | null = null;
    try {
      // (read beside the second question to the target, which waits for the link anyway)
      const marking = p.sideMark?.(chat).catch(() => null /* benign: the target then asks for the list itself */);
      // the file is read to its end, now that nothing writes it
      const last = await read();
      if (!last) kept = 'chat-checking';
      else if (finText(last) !== finText(fin!) || (w.model === null && another())) kept = await askModel(last);
      fin = last;
      // the last moment a Cancel counts: once the hand-over is written the chat has moved
      if (!kept) { kept = this.unwanted(g); if (kept) g.over = true; }
      if (!kept) {
        const side = await marking; if (side) w = { ...w, side };
        const entry = await p.handOver(chat, to, fin!, mode);
        if (entry) {
          g.written = true;
          this.#leaving.delete(chat);
          const wanting = g.joined.filter((j) => !this.#presses.refusal(j.press));
          p.gone(chat, to, ended.windowId, ended.sessionId, (wanting.length ? wanting : g.joined).some((j) => j.asker === this.#o.self));
          const answer = await this.askStart(g, chat, entry, w);
          return answer ? no(id, answer.reason, answer.detail) : { id, ok: true };
        }
        kept = 'chat-checking';
      }
    } catch (e) {
      this.#o.log?.('move-failed', { reason: e instanceof Error ? e.message.slice(0, 40) : 'error' });
      kept = e instanceof Error && e.message === 'behind' ? 'chat-checking' : 'error';
    }
    this.#leaving.delete(chat);
    // WHY asked again: a chat a person closed meanwhile is never started again by a move that did not happen
    if (g.joined.some((j) => this.#presses.get(j.press)?.closed)) { const shut = this.unwanted(g); return shut ? no(id, shut) : refused(kept); }
    if (open) { try { await p.reopen(chat); } catch { this.#o.log?.('move-reopen-failed'); /* benign: the chat is still this device's and opens from the list */ } }
    return refused(kept);
  }

  /** Ask the target to take the chat in and start it, until it answers. null: it did (or the chat opens there when looked at). */
  private async askStart(g: Giving, chat: string, entry: string, w: MoveWish): Promise<{ reason: MoveRefusal; detail?: string } | null> {
    const ask = (reqId: string): Promise<AnswerBody | null | 'offline'> => this.call(g.to, { id: reqId, chat, role: 'yours', check: false, entry, wish: w }, { limitMs: START_ANSWER_MS });
    const until = this.now() + SETTLE_LIMIT_MS;
    let reqId = this.newId();
    let a = await ask(reqId);
    // WHY asked again and never passed on: the chat HAS moved; "still checking" only says the target has not read or settled the entry yet
    const unsettled = (): boolean => !!a && a !== 'offline' && !a.ok && a.reason === 'chat-checking';
    // WHY silence is asked again too: a request lost on the link leaves the chat running nowhere, with nothing else to start it
    const silent = (): boolean => w.start && (a === null || a === 'offline');
    while ((unsettled() || silent()) && this.now() < until && !this.#stopped) {
      await this.delay(WORKING_STEP_MS);
      // a close, or a later press that took the chat elsewhere, ends the asking
      if (g.joined.some((j) => this.#presses.get(j.press)?.closed)) break;
      const at = await this.#o.port.hostNow(chat).catch(() => null /* benign: not readable now: asked on */);
      if (at && at !== 'pending' && at !== g.to) return { reason: 'stale' };
      // WHY the same id after silence: the target then does the start once, however many of these reach it
      if (unsettled()) reqId = this.newId();
      a = await ask(reqId);
    }
    if (a && a !== 'offline') return a.ok ? null : { reason: unsettled() ? 'chat-arriving' : a.reason as MoveRefusal, ...(a.detail ? { detail: a.detail } : {}) };
    if (!w.start || g.joined.some((j) => this.#presses.get(j.press)?.closed)) return null;
    // WHY two answers: the computer the chat went to is itself asking (and goes on to start it from its window); anyone else is told the truth about a chat that has moved
    return g.joined.every((j) => j.asker === g.to) ? { reason: 'error', detail: 'no-answer' } : { reason: 'cannot-start' };
  }

  // ---------------------------------------------------------------- the target
  private async refusal(id: string, chat: string, why: MoveRefusal): Promise<AnswerBody> {
    return no(id, why, why === 'model-missing' || why === 'project-missing' || why === 'no-room' ? await this.#o.port.offer?.(chat) : undefined);
  }
  /** The target's model list from its last `model-missing` answer, kept while the refusal is passed on to the asker. */
  #offers = new Map<string, string>();
  private answerOf(id: string, r: PortAnswer): AnswerBody { return r.ok ? { id, ok: true } : no(id, r.reason, r.detail); }
  private async take(id: string, chat: string, wish: MoveWish): Promise<AnswerBody> {
    const why = await this.#o.port.ready(chat, null, wish);
    return why ? this.refusal(id, chat, why) : this.answerOf(id, await this.#o.port.take(chat, wish));
  }
  private async doAsk(from: string, a: AskBody): Promise<AnswerBody> {
    const p = this.#o.port;
    if (a.press) this.#presses.of(a.chat, a.press);
    const wish: MoveWish = { model: a.mdl === NONE ? null : a.mdl, prov: a.prov === NONE ? null : a.prov, talk: a.talk, start: a.start, ...(a.size ? { size: sizeParse(a.size) } : {}), ...(a.press ? { press: a.press } : {}), ...(a.fresh ? { fresh: parseFresh(a.fresh) } : {}), ...(a.act ? { act: a.act } : {}), ...(a.copy ? { copy: a.copy as CopyStep } : {}), ...(a.side ? { side: a.side } : {}), };
    if (a.role === 'give') {
      if (a.to === NONE) return no(a.id, 'error');
      if (!a.check) {
        const n = this.#numbers.get(a.num);
        if (!n || n.chat !== a.chat || this.now() - n.at > NUMBER_MS) return no(a.id, 'stale');
        this.#numbers.delete(a.num);
      }
      return this.give(a.id, a.chat, a.to, a.check, wish, from);
    }
    if (a.role === 'ready') {
      const why = await p.ready(a.chat, finParse(a.fin) ?? null, wish);
      return why ? this.refusal(a.id, a.chat, why) : { id: a.id, ok: true };
    }
    if (a.role === 'prepare') { const why = (await p.prepare?.(a.chat, wish)) ?? null; return why ? no(a.id, why) : { id: a.id, ok: true }; }
    // WHY here too: from another device the first ask is only a check, and a running reply answers it, so the real ask never comes until the reply ends
    if (a.role === 'press') { if (!this.#presses.refusal(a.press)) await this.pauseFor(a.chat); return { id: a.id, ok: true }; }
    if (a.role === 'release') { await this.letGo(a.chat); return { id: a.id, ok: true }; }
    if (a.role === 'cancel') { this.cancelHere(a.chat, wish.press); return { id: a.id, ok: true }; }
    if (a.role === 'yours') return a.entry ? this.answerOf(a.id, await p.yours(a.chat, a.entry, from, wish)) : no(a.id, 'error');
    // take: only a chat no device runs
    const cur = await p.hostNow(a.chat);
    if (cur === this.#o.self) return { id: a.id, ok: true };
    if (cur !== null) return no(a.id, 'stale');
    return this.take(a.id, a.chat, wish);
  }

  // ---------------------------------------------------------------- frames in
  async onFrame(f: LinkFrame): Promise<void> {
    const from = f.header.from.toString('hex');
    if (!this.#o.isMember(from)) { this.#o.log?.('move-refused-non-member'); return; }
    if (f.header.kind === KIND_MOVE_ANSWER) { const a = parseAnswer(f.body); this.#waiting.get(a.id)?.(a); return; }
    if (f.header.kind !== KIND_MOVE_ASK) return;
    const ask = parseAsk(f.body);
    if (!ROLES.includes(ask.role) || (ask.copy !== undefined && !COPY_STEPS.includes(ask.copy))) { this.reply(from, no(ask.id, 'update-needed')); return; }
    if (this.#o.needsUpdate?.(ask.chat)) { this.reply(from, no(ask.id, 'update-needed')); return; }
    await this.serve(from, ask);
  }
  private reply(to: string, a: AnswerBody): void {
    const sent = this.#o.link.sendLive({ group: GROUP_MOVE, kind: KIND_MOVE_ANSWER, body: { id: a.id, ok: a.ok, ...(a.reason ? { reason: a.reason } : {}), ...(a.num ? { num: a.num } : {}), ...(a.detail ? { detail: a.detail } : {}) }, to: Buffer.from(to, 'hex') });
    if (!sent) this.#o.log?.('move-answer-not-sent');
  }
  /** Public so a test drives it without frames. */
  async serve(from: string, a: AskBody): Promise<void> {
    const key = `${from}:${a.id}`;
    const said = this.#done.get(key);
    const seen = (state: 'new' | 'working' | 'answered'): void => { this.#o.log?.('move-ask-heard', { chat: a.chat.slice(-8), role: a.role, state }); };
    if (said) { seen('answered'); this.reply(from, said); return; }
    // WHY a chat with another request under way also answers "working" (and it is not remembered): two presses at once then end with one winner, and the other is told where it went
    if (this.#working.has(key) || (a.role === 'give' && !a.check && (this.#giving.get(a.chat)?.to ?? a.to) !== a.to)) { seen('working'); this.reply(from, { id: a.id, ok: false, reason: WORKING }); return; }
    this.#working.add(key);
    seen('new'); const heard = this.now();
    let answer: AnswerBody;
    try { answer = await this.doAsk(from, a); }
    catch (e) { this.#o.log?.('move-failed', { reason: e instanceof Error ? e.message.slice(0, 40) : 'error' }); answer = no(a.id, 'error'); }
    finally { this.#working.delete(key); }
    // WHY every answer is remembered: one that lands between two asks is lost, and working it out again would do the thing twice
    bounded(this.#done, key, answer);
    this.#o.log?.('move-ask-answer', { chat: a.chat.slice(-8), role: a.role, ms: this.now() - heard });
    this.reply(from, answer);
  }
}
