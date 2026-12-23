// "Run it there" (watching deck 2, T-3..T-5, Destin 2026-12-07): move a chat to ANOTHER of the person's devices that is on.
//
// THE DESIGN IN ONE PARAGRAPH. The engine can only ever bring a chat to the device that runs the code (become-host.ts). So the device the person is holding
// (the ASKER) sends a tiny closed request to the device the chat should go to (the TARGET): "please take over chat X". The TARGET then runs its OWN existing take-over
// (the same function "Continue here" runs: it fetches missing lines first, writes the takeover entry, places the transcript beside a differing file, never replaces a
// differing file) and answers "ok" or a NAMED refusal. Nothing new decides who hosts a chat: the control log's takeover entry written by the target is still the one
// and only commit point, so a chat is on exactly one device before it and exactly one after it.
//
// WHY NOT a watch-call (watch/policy.ts PEER_CHANNELS): those calls are answered by the device that RUNS the watched chat, and only for a device watching it. Here the
// answerer is a device that does not run the chat yet, and a chat that runs on the asker itself is not watched by anyone. So this is its own pair of live frames in its
// own group; nothing in watch/** is touched (the other builder works there).
//
// SAFETY RULES (each has a test in tests/mesh/move-chat.test.ts):
//   * only a CURRENT member of the set is served (the link already checked the signature; `isMember` checks the roster);
//   * a repeated request id does nothing twice: the target answers from what it remembers, and a target that RESTARTED in between finds "already the host" and says ok;
//   * the target takes ONE chat over at a time ("busy" otherwise); it refuses by name when the chat's project is not on it;
//   * a failure before the takeover entry is written leaves the chat exactly where it was (nothing was written); the entry is the commit point;
//   * the asker never gives up its own copy of the chat on a guess: it asks again with the SAME id when no answer comes, and only then reports "no answer".
//   * `check: true` runs every refusal check and then STOPS: it is the popup's question "could you take it?" and changes nothing.
// WHAT THE TARGET DOES NOT DO: it does not open a window or start the assistant. It becomes the device the chat belongs to; the chat starts running there when someone
// opens it there. (A device that watches a chat sees "not running" until then. See the report.)
import { asMap, asText, asUint, onlyKeys, type CborValue } from './crypto/cbor';
import { MeshCryptoError, guard } from './crypto/errors';
import type { LinkFrame } from './link';
import type { FinalCopy } from './host-change';
import { randomBytes } from 'node:crypto';

export const GROUP_MOVE = 'mesh.move';
const KIND_MOVE_ASK = 'move.ask';
const KIND_MOVE_ANSWER = 'move.answer';
export const isMoveKind = (kind: string): boolean => kind === KIND_MOVE_ASK || kind === KIND_MOVE_ANSWER;

/** The named reasons a target gives. Letters and dashes only: they travel as words and become `MeshFailure` reasons at the asker. */
export type MoveRefusal = 'busy' | 'project-missing' | 'chat-not-found' | 'chat-checking' | 'chat-unreachable' | 'chat-too-big' | 'reply-running' | 'message-waiting' | 'model-missing' | 'signed-out' | 'claude-missing' | 'cannot-start' | 'stale' | 'error';
const REFUSALS: readonly string[] = ['busy', 'project-missing', 'chat-not-found', 'chat-checking', 'chat-unreachable', 'chat-too-big', 'reply-running', 'message-waiting', 'model-missing', 'signed-out', 'claude-missing', 'cannot-start', 'stale', 'error'];
/** Things a device can PROVE about itself that the person should hear before moving. WHY empty: the only one there was ("always allow rules do not travel") was dropped on the owner's word ("wasted text. literally nobody cares"),
 *  so nothing is read from the project's settings file any more; the answer's `notes` field stays (older frames carry it) but no note is defined. */
type MoveNote = never;
const NOTES: readonly string[] = [];
/** Who the request is for: `take` = the device the chat goes to; `hold` = the device the chat runs on now ("is a reply running? then stop taking new messages for the chat"); `release` = the hold of request `ref` is no longer needed;
 *  `cancel` = "do not commit request `ref`" (answered ok = it never will; refused `busy` = it is past the point of no return). */
type MoveRole = 'take' | 'hold' | 'release' | 'cancel';
const ROLES: readonly string[] = ['take', 'hold', 'release', 'cancel'];
/** A hold on new messages never lasts longer than this on its own: a move that never finishes must not leave a chat that cannot be typed into. A move that is still waiting renews it. */
const HOLD_MS = 20_000;
/** ...and a move that is still going renews its hold this often. */
const HOLD_RENEW_MS = 5_000;
/** A move request older than this (by the asker's clock, either way) is refused: a replayed or very late frame must never take a chat back. */
const STALE_MS = 120_000;
/** How long an asker keeps a hold and keeps listening after "no answer" when the target would not say it will not commit. */
const LIMBO_MS = 60_000;
/** ...and when the target is silent altogether (off, or gone): only a short while, then "no answer". The hand-over in move-follow.ts ends this device's session whenever the log later names the target, so a late commit is still safe. */
const LIMBO_SILENT_MS = 12_000;
const LIMBO_STEP_MS = 3_000;
/** Longer than the longest a start on the target may take (move-follow.ts START_LIMIT_MS, 60 s). */
const START_ANSWER_MS = 75_000;
/** How long a device waits for the news that the chat left it (see `heard`). Shorter than an asker's three tries, so the answer still finds it listening. */
const NEWS_WAIT_MS = 10_000;
const NEWS_STEP_MS = 250;
const NONE = '-';

interface AskBody { /** take requests: the running device's final transcript (wire form, see FinalCopy) */ fin?: string; id: string; chat: string; check: boolean; role: MoveRole; /** the device the asker saw running the chat ('-' = none) */ from: string; /** when the asker made the request (ms) */ at: number; /** the provider id the chat was running on ('-' = unknown) */ prov: string; /** for release / cancel: the request it is about ('-' = none) */ ref: string; /** a Claude Code model alias the person picked because this target lacked the chat's own ('-' or absent = none, the chat's own model) */ mdl?: string; /** take requests: the host entry under which the chat runs on `from`, as the device that runs it (else the asker) sees it */ lease?: string }
interface AnswerBody { id: string; ok: boolean; reason?: string; notes?: string; /** hold answers: the provider the chat is running on */ prov?: string; /** hold answers: the running device's final transcript of the chat (see FinalCopy) */ fin?: string; /** hold answers: the host entry under which the chat runs there */ lease?: string }
const FIN = /^[0-9a-f]{2,128}\.[0-9]{1,10}\.[0-9a-f]{64}$/;
const finText = (f: FinalCopy): string => `${f.v}.${f.lines}.${f.hash}`;
const finParse = (s: string | undefined): FinalCopy | undefined => { if (!s || !FIN.test(s)) return undefined; const [v, l, h] = s.split('.'); return { v, lines: Number(l), hash: h }; };
const LEASE = /^[0-9a-f]{16,64}$/;
const ID = /^[A-Za-z0-9]{8,64}$/;
const CHAT = /^[A-Za-z0-9._:-]{1,200}$/;
const DEV = /^([0-9a-f]{32}|-)$/;
const PROV = /^([A-Za-z0-9._:/-]{1,80}|-)$/;
const MODEL = /^([A-Za-z0-9._:[\]-]{1,80}|-)$/;
const id = (v: unknown, what: string): string => { const s = asText(v, what, 64); if (!ID.test(s)) throw new MeshCryptoError('malformed', what); return s; };
const text = (v: unknown, what: string, re: RegExp, max: number): string => { const s = asText(v, what, max); if (!re.test(s)) throw new MeshCryptoError('malformed', what); return s; };

function parseAsk(body: unknown): AskBody {
  return guard(() => {
    const m = asMap(body, 'move.ask'); onlyKeys(m, ['id', 'chat', 'check', 'role', 'from', 'at', 'prov', 'ref', 'mdl', 'fin', 'lease'], 'move.ask');
    const chat = asText(m.chat, 'chat', 200); if (!CHAT.test(chat)) throw new MeshCryptoError('malformed', 'chat');
    if (typeof m.check !== 'boolean') throw new MeshCryptoError('malformed', 'check');
    const role = asText(m.role, 'role', 16); if (!ROLES.includes(role)) throw new MeshCryptoError('malformed', 'role');
    const ref = text(m.ref, 'ref', /^([A-Za-z0-9]{8,64}|-)$/, 64);
    return { id: id(m.id, 'id'), chat, check: m.check, role: role as MoveRole, from: text(m.from, 'from', DEV, 32), at: asUint(m.at, 'at'), prov: text(m.prov, 'prov', PROV, 80), ref, mdl: m.mdl === undefined ? NONE : text(m.mdl, 'mdl', MODEL, 80), ...(m.fin === undefined ? {} : { fin: text(m.fin, 'fin', FIN, 300) }), ...(m.lease === undefined ? {} : { lease: text(m.lease, 'lease', LEASE, 64) }) };   // WHY absent is allowed: a frame from before the picker existed names no model
  }) as AskBody;
}
function parseAnswer(body: unknown): AnswerBody {
  return guard(() => {
    const m = asMap(body, 'move.answer'); onlyKeys(m, ['id', 'ok', 'reason', 'notes', 'prov', 'fin', 'lease'], 'move.answer');
    if (typeof m.ok !== 'boolean') throw new MeshCryptoError('malformed', 'ok');
    const reason = m.reason === undefined ? undefined : asText(m.reason, 'reason', 40);
    if (reason !== undefined && !REFUSALS.includes(reason)) throw new MeshCryptoError('malformed', 'reason');
    const notes = m.notes === undefined ? undefined : asText(m.notes, 'notes', 80);
    if (notes !== undefined && notes.split(',').some((n) => !NOTES.includes(n))) throw new MeshCryptoError('malformed', 'notes');
    const prov = m.prov === undefined ? undefined : text(m.prov, 'prov', PROV, 80);
    const fin = m.fin === undefined ? undefined : text(m.fin, 'fin', FIN, 300);
    const lease = m.lease === undefined ? undefined : text(m.lease, 'lease', LEASE, 64);
    return { id: id(m.id, 'id'), ok: m.ok, ...(lease === undefined ? {} : { lease }), ...(reason === undefined ? {} : { reason }), ...(notes === undefined ? {} : { notes }), ...(prov === undefined ? {} : { prov }), ...(fin === undefined ? {} : { fin }) };
  }) as AnswerBody;
}

/** What the asker is told. `no-answer`: nothing came back in time (the target may or may not have acted: the asker checks the control log before saying so). `offline`: the frame could not even be sent. */
export type MoveOutcome =
  | { ok: true; notes: MoveNote[]; /** the provider a hold answer named */ prov?: string; /** the running device's final transcript a hold answer named */ fin?: FinalCopy; /** the host entry a hold answer named */ lease?: string }
  | { ok: false; reason: MoveRefusal | 'offline' | 'no-answer'; notes: MoveNote[]; /** `cannot-start`: the entry the other device wrote */ lease?: string };

/** What the target's own device is asked to do. Both throw nothing: they answer by name. */
export interface MoveTargetPort {
  /** Run this device's own take-over of the chat. `ok` also when the chat is ALREADY this device's (a repeat after a restart). Answers a named refusal otherwise. Nothing is left half done when it refuses. */
  takeOver(chat: string, final?: FinalCopy, neverStarted?: boolean): Promise<{ ok: true } | { ok: false; reason: MoveRefusal }>;
  /** Is that device connected right now? */
  online?(deviceHex: string): Promise<boolean>;
  /** This device's own final transcript of a chat it runs (its newest version, the lines it holds and the chain value at that count), after anything written to the chat's file was copied into the store. Null: none to name. */
  finalOf?(chat: string): Promise<FinalCopy | null>;
  /** One writer per chat: make the head `finalOf` named durable (a signed seal in the control log) BEFORE it is answered. Throws when it cannot be written; the move is then refused as still checking. */
  sealHead?(chat: string, fin: FinalCopy): Promise<void>;
  /** Could this device take the chat over now? Reads only. null = nothing in the way. `provider` = the provider the chat ran on (null: not known). */
  precheck(chat: string, provider: string | null, model: string | null): Promise<MoveRefusal | null>;
  /** Facts this device can PROVE about itself for the chat that the person should hear. Reads only. */
  notes(chat: string): Promise<MoveNote[]>;
  /** After the take-over is committed and the transcript is in place: start the chat running here, in the background. `provider` as for `precheck`. Best effort: a failure is logged, the chat stays this device's (the control log says so). */
  startHere?(chat: string, provider: string | null, model: string | null): Promise<boolean | void>;
  /** The host entry the chat runs under now, as this device's log says (null: none). */
  leaseOf?(chat: string): Promise<string | null>;
  /** Has this device's log taken in that host entry, with everything it was built on? */
  hasEntry?(chat: string, entry: string): Promise<boolean>;
  /** Was host entry `entry` written after `than`? */
  builtAfter?(chat: string, entry: string, than: string): Promise<boolean>;
  /** Has this device handed the chat to another one without its own log having heard yet? It then cannot say under which entry the chat runs. */
  handedAway?(chat: string): Promise<boolean>;
  /** Which device the control log names as running the chat NOW, read fresh. Throws when it cannot be read (that is a refusal, never a guess). */
  hostNow(chat: string): Promise<string | null>;
  // ---- the device the chat runs on NOW (the `hold` role, and the asker itself when the chat runs on it)
  /** Does a live session of this chat run on this device? */
  runsHere(chat: string): boolean;
  /** Is a reply being written for the chat on this device right now? */
  replyRunning(chat: string): boolean;
  /** Is a message waiting to be sent in the chat (queued behind a card or a pop-up)? */
  messageWaiting(chat: string): boolean;
  /** The provider the chat's live session runs on (null: not known / not an assistant chat). */
  providerOf(chat: string): string | null;
}
export interface MoverOptions {
  self: string;
  link: { sendLive(a: { group: string; kind: string; body: CborValue; to?: Buffer }): boolean };
  isMember(deviceHex: string): boolean;
  port: MoveTargetPort;
  setTimeout(fn: () => void, ms: number): { cancel(): void };
  /** The control log's answer to "which device hosts this chat now" (hex), read fresh. */
  hostOf?(chat: string): Promise<string | null>;
  /** The chat was moved (the target said ok, or the log names it): end this device's own session NOW (move-follow.ts), before the move's hold is let go. */
  onMoved?(chat: string, target: string): Promise<void>;
  /** A device's name for the "moving to <name>" answer a refused message gets. */
  nameOf?(deviceHex: string): string | null;
  now?(): number;
  /** Test seam: how long the asker waits for one answer, and how many times it asks (with the SAME request id). */
  waitMs?: number;
  tries?: number;
  newId?: () => string;
  log?: (event: string, fields?: Record<string, string | number>) => void;
}
/** One hold: who asked for it (a request id, or 'handover'), and whom the refusal names. */
export interface MoveHold { device: string; owner: string; /** the name a refused message says */ to?: string }
interface Held { cancel(): void; to: string }
interface AskOpts { lease?: string; /** take requests: the running device's final transcript, named so the target resumes exactly that */ fin?: FinalCopy; /** the model alias the person picked for the target (take requests only) */ model?: string; tries?: number; waitMs?: number; id?: string; from?: string; prov?: string; ref?: string; /** set by the asker when the move must stop: the next try gives this refusal */ abort?: { reason?: MoveRefusal } }

const REMEMBER = 200;
export class ChatMover {
  readonly #o: MoverOptions;
  /** Target side: request id -> the answer already given (so a repeat is answered, never done twice). Memory only: a restart is covered by "already the host" and the stale check. */
  readonly #done = new Map<string, AnswerBody>();
  /** Target side: the one take-over in progress (its request id and chat). */
  #busy: { id: string; chat: string } | null = null;
  /** Target side: take requests that were cancelled before commit, and the one that is past the point of no return. */
  readonly #cancelled = new Set<string>();
  #committing: string | null = null;
  /** When each chat's "the switch waits" was last written to the log (clock ms). */
  readonly #waitLogged = new Map<string, number>();
  /** WHY a quiet line (live run 13): a switch that waits for a running reply wrote nothing anywhere, so a reply that never ends looked like a hang with no trace. One line a minute per chat; never chat text. */
  private noteWaiting(chat: string, reason: string, where: 'here' | 'asked'): void {
    const now = Date.now(); const last = this.#waitLogged.get(chat);
    if (last !== undefined && now - last < 60_000) return;
    // WHY pruned here: one entry per chat that ever waited would otherwise stay for the life of the app
    for (const [k, t] of this.#waitLogged) if (now - t >= 60_000) this.#waitLogged.delete(k);
    this.#waitLogged.set(chat, now);
    this.#o.log?.('move-waits-for-reply', { reason, where, chat: chat.slice(-8) });
  }
  /** Asker side: request id -> who waits for its answer. */
  readonly #waiting = new Map<string, (a: AnswerBody) => void>();
  constructor(o: MoverOptions) { this.#o = o; }
  private now(): number { return (this.#o.now ?? Date.now)(); }
  private newId(): string { return (this.#o.newId ?? (() => randomBytes(12).toString('hex')))(); }

  // ---------------------------------------------------------------- the asker
  /** Ask `target` (hex) to take `chat` over. `check: true` only asks whether it could. Safe to call again: each call is a fresh request, but one call's own retries share one id. */
  async ask(target: string, chat: string, check = false, o: { tries?: number; waitMs?: number; model?: string } = {}): Promise<MoveOutcome> {
    // WHY the device this one sees running the chat rides along: a request that names none is refused by the target once the chat is anyone else's (a replay cannot take a chat back)
    let from = NONE;
    try { from = (await this.#o.hostOf?.(chat)) ?? NONE; } catch { this.#o.log?.('move-host-read-failed'); /* benign: named as "none seen"; the target then only takes a chat that nobody runs */ }
    return this.askRole(target, chat, 'take', check, { ...o, from, lease: await this.leaseOf(chat) });
  }
  private async leaseOf(chat: string): Promise<string> {
    try { return (await this.#o.port.leaseOf?.(chat)) ?? NONE; } catch { this.#o.log?.('move-host-read-failed'); return NONE; /* benign: none named; the target then judges by the host alone */ }
  }
  /** Waits until this device's log has `lease` (the entry that gave the chat to whoever runs it now). False: it did not arrive in time, or `stop` said to give up.
   *  WHY (moving straight back): until then this log can still name THIS device, and it answered "already mine", started nothing, and the running device ended its session: success reported, the chat running nowhere. */
  private async heard(chat: string, lease: string | undefined, stop: () => boolean = () => false): Promise<boolean> {
    if (!lease || lease === NONE || !this.#o.port.hasEntry) return true;
    for (let waited = 0; ; waited += NEWS_STEP_MS) {
      if (await this.#o.port.hasEntry(chat, lease)) return true;
      if (waited >= NEWS_WAIT_MS || stop()) { this.#o.log?.('move-news-missing'); return false; }
      await new Promise<void>((r) => { this.#o.setTimeout(r, NEWS_STEP_MS); });
    }
  }

  /** The whole move, as the person's device runs it: first the device the chat runs on is asked "is a reply running?" (and stops taking new messages for the chat), then the target takes the chat over, then this device's own session ends (if it ran
   *  the chat), and only then is the hold let go. WHY the running device is the authority: a reply being written must never be cut by a move; the popup of a device that last looked a minute ago cannot bypass it. */
  async move(target: string, chat: string, check = false, o: { tries?: number; waitMs?: number; model?: string } = {}): Promise<MoveOutcome> {
    const owner = this.newId();
    const p = await this.prepare(chat, target, check, owner);
    if (p.refused) return p.refused;
    // WHY the hold is renewed on a timer for the whole of the ask (and not only inside the waiting loop of a silent target): a hold lasts 20 s on its own, and the asking, the cancel and the late wait can together take longer, leaving a gap in which a message could still reach the old session while a slow target commits.
    // WHY the take request's id is made here: a renewal that finds a reply running must be able to cancel exactly this request
    const takeId = this.newId(); const abort: { reason?: MoveRefusal } = {};
    const stopKeeping = this.keepAlive(chat, p.held, (reason) => {
      // WHY the move stops (and never goes on without the hold): the running device dropped the hold because a reply began; the target is told not to commit, and only an acknowledged cancel turns the answer into a refusal
      void this.askRole(target, chat, 'cancel', false, { tries: 2, waitMs: 3000, ref: takeId }).then((c) => { if (c.ok) { abort.reason = reason; this.#waiting.get(takeId)?.({ id: takeId, ok: false, reason }); } });
    });
    let taken: MoveOutcome;
    // WHY marked while asking: this device's log hears of the other's take-over before the answer; the hand-over would end the session of a chat that then fails to start over there
    const ran = !check && p.held?.device === 'here' && this.#o.port.runsHere(chat);
    if (ran) this.#asking.add(chat);
    try {
      taken = await this.askRole(target, chat, 'take', check, { ...o, id: takeId, abort, from: p.from ?? NONE, lease: p.lease ?? NONE, prov: p.prov ?? NONE, ...(p.fin ? { fin: p.fin } : {}) });
      // WHY taken back, under the hold this device still has: its session is intact and it holds every line; the other device runs nothing
      if (ran && !taken.ok && taken.reason === 'cannot-start') await this.takeBack(chat, taken.lease);
      // WHY the same from a third device: the device that had the chat is asked to take it back, naming the entry the other one wrote; otherwise the chat ends up on a device that cannot run it. `ref` names the hold, so that device
      // knows whether the chat was open there (and so whether to open it again).
      else if (!check && !taken.ok && taken.reason === 'cannot-start' && p.held && p.held.device !== 'here') {
        // WHY the ordinary number of tries: the device may first wait up to NEWS_WAIT_MS to hear of the other's entry, and one short try gave up before that and then told it not to commit
        const back = await this.askRole(p.held.device, chat, 'take', false, { from: target, lease: taken.lease ?? NONE, prov: p.prov ?? NONE, ref: p.held.owner });
        if (!back.ok) this.#o.log?.('move-take-back-failed', { reason: back.reason });
      }
    } finally { stopKeeping(); this.#asking.delete(chat); }
    // WHY the session ends BEFORE the hold is let go, and not only when the control log arrives: the old session must be gone the moment the target says yes, whatever the window does next (a closed popup, a failed open).
    if (taken.ok && !check) { try { await this.#o.onMoved?.(chat, target); } catch { this.#o.log?.('move-end-failed'); /* benign: the control-log path ends the session too, and its note survives a kill */ } }
    this.letGo(chat, p.held);
    const all = [...new Set([...p.notes, ...taken.notes])];
    return taken.ok ? { ok: true, notes: all } : { ok: false, reason: taken.reason, notes: all };
  }

  readonly #asking = new Set<string>();
  /** Holds granted here for a chat that was not open here: taking it back must not open it. */
  readonly #heldClosed = new Set<string>();
  /** Is this device in the middle of moving a chat it runs to another one? The hand-over then waits to hear how it ended. */
  moving(chat: string): boolean { return this.#asking.has(chat); }
  private async takeBack(chat: string, lease: string | undefined): Promise<void> {
    // without that entry here a take-back would read "already mine" and write nothing; the log then decides, and the chat opens on the device it names
    if (!(await this.heard(chat, lease))) return;
    try { const r = await this.#o.port.takeOver(chat, undefined, true); if (!r.ok) this.#o.log?.('move-take-back-failed', { reason: r.reason }); } catch { this.#o.log?.('move-take-back-failed'); /* benign: the chat stays the other device's by the log and opens there */ }
  }

  /** The first half of any hand-over of a chat TO `taker` (hex; this device for "Continue here"): the device the chat runs on now stops taking new messages FIRST, and only then is it asked whether a reply is running (so a reply cannot
   *  start in between). `held` says where the hold is, to be let go with `letGo`. Not used when the chat already runs on `taker`. An unreadable control log is a refusal, never a silent skip. */
  async prepare(chat: string, taker: string, check: boolean, owner = this.newId()): Promise<{ refused: MoveOutcome | null; notes: MoveNote[]; held: MoveHold | null; from: string | null; prov: string | null; fin?: FinalCopy; lease?: string }> {
    const notes: MoveNote[] = [];
    let host: string | null = null;
    try { host = (await this.#o.hostOf?.(chat)) ?? null; } catch { this.#o.log?.('move-host-read-failed'); return { refused: { ok: false, reason: 'error', notes }, notes, held: null, from: null, prov: null }; }
    let held: MoveHold | null = null; let prov: string | null = null; let fin: FinalCopy | null = null;
    let lease = await this.leaseOf(chat);
    if (host === this.#o.self && taker !== this.#o.self) {
      // WHY one move at a time: another move's hold on this chat means it is mid-move; a second would be told "moved" too while only one can win
      if (this.otherHolds(chat, owner)) return { refused: { ok: false, reason: 'busy', notes }, notes, held: null, from: host, prov: null };
      // hold first, then look: a reply that starts after the look would otherwise be cut by the move
      this.holdSends(chat, HOLD_MS, this.#o.nameOf?.(taker) ?? undefined, owner);
      if (this.#o.port.replyRunning(chat)) { this.noteWaiting(chat, 'reply-running', 'here'); this.releaseHold(chat, owner); return { refused: { ok: false, reason: 'reply-running', notes }, notes, held: null, from: host, prov: null }; }
      if (this.#o.port.messageWaiting(chat)) { this.noteWaiting(chat, 'message-waiting', 'here'); this.releaseHold(chat, owner); return { refused: { ok: false, reason: 'message-waiting', notes }, notes, held: null, from: host, prov: null }; }
      prov = this.#o.port.providerOf(chat);
      let behind = false;
      fin = (await this.#o.port.finalOf?.(chat).catch((e: unknown) => { behind = e instanceof Error && e.message === 'behind'; return null; /* benign: nothing is named; the taker then uses its older rule (or, when the store is behind the file, the move is refused just below) */ })) ?? null;   // WHY after the hold (see serve)
      // WHY refused when the store holds fewer lines than the chat's own file (run 13): a copy named from a stale head would send the next device off an older lineage and lose every turn since. Nothing is moved, nothing is lost; the person asks again in a moment.
      if (behind) { this.releaseHold(chat, owner); return { refused: { ok: false, reason: 'chat-checking', notes }, notes, held: null, from: host, prov: null }; }
      // WHY the head is made durable BEFORE it is answered (one writer per chat): the taker waits for the sealed head, and the seal is what survives a lost answer, a restart or a second taker. A check writes nothing: it moves nothing. A seal that cannot be written refuses the move as still checking, with nothing changed.
      if (fin && !check) { try { await this.#o.port.sealHead?.(chat, fin); } catch { this.#o.log?.('move-seal-failed'); this.releaseHold(chat, owner); return { refused: { ok: false, reason: 'chat-checking', notes }, notes, held: null, from: host, prov: null }; /* benign: nothing is moved; the person asks again */ } }
      if (check) this.releaseHold(chat, owner); else held = { device: 'here', owner, to: this.#o.nameOf?.(taker) ?? undefined };
    } else if (host && host !== 'pending' && host !== taker && host !== this.#o.self) {   // 'pending': unsettled, there is no one device to ask
      // WHY asked twice when it is connected (rebuild step 3): online but silent is not off. Its chat is not taken on the strength of a slow answer; "That device did not answer" and the person tries again.
      const on = (await this.#o.port.online?.(host)) ?? false;
      const r = await this.askRole(host, chat, 'hold', check, { tries: on ? 2 : 1, waitMs: 4000, id: owner, from: host });
      if (!r.ok && on && r.reason === 'no-answer') return { refused: { ok: false, reason: 'no-answer', notes }, notes, held: null, from: host, prov: null };
      if (!r.ok && (r.reason === 'reply-running' || r.reason === 'message-waiting')) { this.noteWaiting(chat, r.reason, 'asked'); return { refused: r, notes, held: null, from: host, prov: null }; }
      if (!r.ok && (r.reason === 'busy' || r.reason === 'chat-checking')) return { refused: r, notes, held: null, from: host, prov: null };
      // a running device that is off is not running the chat for anyone: nothing to hold, and the target's own checks decide
      if (r.ok) { notes.push(...r.notes); prov = r.prov ?? null; fin = r.fin ?? null; lease = r.lease ?? lease; if (!check) held = { device: host, owner }; }
      // WHY (a device whose news is behind): what the asked device named must be in this log, and must still leave the chat where it was thought to be. If it moved on, the device asked to stop taking messages is the wrong one: refused, and the next try asks the right one.
      if (r.ok && !check && !(await this.stillAt(chat, r.lease, [host, taker]))) { this.letGo(chat, held); return { refused: { ok: false, reason: 'chat-checking', notes }, notes, held: null, from: host, prov: null }; }
    }
    return { refused: null, notes, held, from: host, prov, ...(fin ? { fin } : {}), ...(lease !== NONE ? { lease } : {}) };
  }
  private async stillAt(chat: string, lease: string | undefined, where: string[]): Promise<boolean> {
    if (!(await this.heard(chat, lease))) return false;
    try { const now = (await this.#o.hostOf?.(chat)) ?? null; return !now || now === this.#o.self || where.includes(now); } catch { this.#o.log?.('move-host-read-failed'); return false; /* benign: not knowing is not "still there" */ }
  }
  /** Let a hold taken by `prepare` go (the move finished or was given up). Only THIS asker's hold: another move's hold on the same chat stays. */
  letGo(chat: string, held: MoveHold | null): void {
    if (!held) return;
    if (held.device === 'here') this.releaseHold(chat, held.owner);
    else void this.askRole(held.device, chat, 'release', false, { tries: 1, waitMs: 2000, ref: held.owner });
  }
  /** Renew `held` every few seconds until the returned function is called. */
  private keepAlive(chat: string, held: MoveHold | null, onRefused: (reason: MoveRefusal) => void): () => void {
    if (!held) return () => undefined;
    let t: { cancel(): void } | null = null; let stopped = false;
    const tick = (): void => { if (stopped) return; void this.renew(chat, held).then((r) => { if (r && !r.ok && (r.reason === 'reply-running' || r.reason === 'message-waiting')) { stopped = true; t?.cancel(); onRefused(r.reason); } }); t = this.#o.setTimeout(tick, HOLD_RENEW_MS); };
    t = this.#o.setTimeout(tick, HOLD_RENEW_MS);
    return () => { stopped = true; t?.cancel(); };
  }
  private async renew(chat: string, held: MoveHold | null): Promise<MoveOutcome | null> {
    if (!held) return null;
    if (held.device === 'here') { this.holdSends(chat, HOLD_MS, held.to, held.owner); return null; }
    return this.askRole(held.device, chat, 'hold', false, { tries: 1, waitMs: 2000, id: held.owner });
  }

  // ---- new messages for a chat that is being moved are refused for a short time (a loud "moving" answer, the text stays in the box)
  readonly #holds = new Map<string, Map<string, Held>>();
  /** Stop taking new messages for `chat` (until released by the same `owner`, or the bound runs out). `to` = the device's name when known. */
  holdSends(chat: string, ms = HOLD_MS, to = 'another device', owner = 'default'): void {
    let by = this.#holds.get(chat); if (!by) this.#holds.set(chat, (by = new Map()));
    by.get(owner)?.cancel();
    const t = this.#o.setTimeout(() => { const m = this.#holds.get(chat); m?.delete(owner); if (m && m.size === 0) this.#holds.delete(chat); }, ms);
    by.set(owner, { cancel: () => t.cancel(), to });
  }
  /** Does some OTHER owner hold sends for `chat` (another move, or the hand-over)? */
  private otherHolds(chat: string, owner: string): boolean { const by = this.#holds.get(chat); return !!by && [...by.keys()].some((k) => k !== owner); }
  /** Let one owner's hold go. WHY per owner: two moves of one chat, or a move and a hand-over, must not drop each other's hold. */
  releaseHold(chat: string, owner = 'default'): void {
    const by = this.#holds.get(chat); if (!by) return;
    by.get(owner)?.cancel(); by.delete(owner); if (by.size === 0) this.#holds.delete(chat);
  }
  /** Is `chat` being moved away from here right now? The send paths of the app ask this: null = no, otherwise the name to say ("Moving this chat to Desktop"). */
  sendHeld(chat: string): string | null { const by = this.#holds.get(chat); return by && by.size ? ([...by.values()][0].to) : null; }

  private async askRole(target: string, chat: string, role: MoveRole, check: boolean, o: AskOpts = {}): Promise<MoveOutcome> {
    const reqId = o.id ?? this.newId();
    const tries = o.tries ?? this.#o.tries ?? 3; const waitMs = o.waitMs ?? this.#o.waitMs ?? 6000;
    const at = this.now();
    let sentOnce = false;
    const body = { id: reqId, chat, check, role, from: o.from ?? NONE, at, prov: o.prov ?? NONE, ref: o.ref ?? NONE, mdl: o.model ?? NONE, ...(o.fin ? { fin: finText(o.fin) } : {}), ...(o.lease && o.lease !== NONE ? { lease: o.lease } : {}) };
    const send = (): boolean => this.#o.link.sendLive({ group: GROUP_MOVE, kind: KIND_MOVE_ASK, body, to: Buffer.from(target, 'hex') });
    for (let i = 0; i < tries; i++) {
      if (o.abort?.reason) return { ok: false, reason: o.abort.reason, notes: [] };
      const answer = this.listen(reqId, waitMs);
      const sent = send();
      if (!sent) { this.#waiting.delete(reqId); if (!sentOnce) return { ok: false, reason: 'offline', notes: [] }; continue; }
      sentOnce = true;
      const a = await answer;
      if (a) return this.outcome(a);
    }
    if (check || role !== 'take') return { ok: false, reason: 'no-answer', notes: [] };
    // WHY the control log is read before saying "no answer": the target may have finished the take-over and been killed (or lost its answer) before telling us. When the log says it hosts the chat, the move DID happen.
    if (await this.logNames(chat, target, o.lease)) return this.startWord(reqId, send);
    // WHY the target is told to NOT commit before the asker gives up (and holds on until it says so): a slow target may still commit a minute later, and the person would then have a chat that moved after "it did not".
    const c = await this.askRole(target, chat, 'cancel', false, { tries: 2, waitMs: 3000, ref: reqId });
    if (c.ok) return { ok: false, reason: 'no-answer', notes: [] };   // acknowledged: it will never commit this request
    // Not acknowledged (past the point of no return, or silent): keep listening for its answer and watching the log, keeping the hold alive, for a bounded while.
    const until = this.now() + (!c.ok && c.reason === 'busy' ? LIMBO_MS : LIMBO_SILENT_MS);
    while (this.now() < until) {
      const late = await this.listen(reqId, LIMBO_STEP_MS);
      if (late) return this.outcome(late);
      if (await this.logNames(chat, target, o.lease)) return this.startWord(reqId, send);
    }
    return { ok: false, reason: 'no-answer', notes: [] };
  }
  /** The log names the target, so it took the chat over; whether it could START it is only in its answer. WHY waited for (review): a slow take-over plus the wait for the program to come up outlasts the tries above, and "moved"
   *  said here ends this device's session before "cannot start" arrives. A good move is not slowed: the answer ends the wait. The same request is asked again each step (ignored while it works, answered from memory
   *  after). Silence past the longest a start may take means the target died after committing: the log is then the truth. */
  private async startWord(reqId: string, send: () => boolean): Promise<MoveOutcome> {
    const until = this.now() + START_ANSWER_MS;
    while (this.now() < until) {
      const answer = this.listen(reqId, LIMBO_STEP_MS);
      send();
      const a = await answer;
      if (a) return this.outcome(a);
    }
    return { ok: true, notes: [] };
  }
  private listen(reqId: string, ms: number): Promise<AnswerBody | null> {
    return new Promise<AnswerBody | null>((resolve) => {
      const t = this.#o.setTimeout(() => { this.#waiting.delete(reqId); resolve(null); }, ms);
      this.#waiting.set(reqId, (a) => { t.cancel(); this.#waiting.delete(reqId); resolve(a); });
    });
  }
  private outcome(a: AnswerBody): MoveOutcome {
    return a.ok ? Object.assign({ ok: true as const, notes: notesOf(a.notes) }, a.prov ? { prov: a.prov } : {}, finParse(a.fin) ? { fin: finParse(a.fin) } : {}, a.lease ? { lease: a.lease } : {}) : { ok: false, reason: a.reason as MoveRefusal, notes: notesOf(a.notes), ...(a.lease ? { lease: a.lease } : {}) };
  }
  private async logNames(chat: string, target: string, asked?: string): Promise<boolean> {
    // WHY an entry built AFTER the one asked about: a log that names the target from before the request (an old view), or under an entry written without knowing of it, proves nothing about this move
    try {
      if (((await this.#o.hostOf?.(chat)) ?? null) !== target) return false;
      if (!asked || asked === NONE) return true;
      const now = await this.leaseOf(chat);
      return now !== asked && (this.#o.port.builtAfter ? await this.#o.port.builtAfter(chat, now, asked) : true);
    } catch { this.#o.log?.('move-host-read-failed'); return false; /* benign: the log could not be read, so "moved" is not claimed */ }
  }

  // ---------------------------------------------------------------- frames in
  async onFrame(f: LinkFrame): Promise<void> {
    const from = f.header.from.toString('hex');
    if (!this.#o.isMember(from)) { this.#o.log?.('move-refused-non-member'); return; }
    if (f.header.kind === KIND_MOVE_ANSWER) { const a = parseAnswer(f.body); this.#waiting.get(a.id)?.(a); return; }
    if (f.header.kind !== KIND_MOVE_ASK) return;
    await this.serve(from, parseAsk(f.body));
  }

  private reply(to: string, a: AnswerBody): void {
    this.#o.link.sendLive({ group: GROUP_MOVE, kind: KIND_MOVE_ANSWER, body: { id: a.id, ok: a.ok, ...(a.reason ? { reason: a.reason } : {}), ...(a.notes ? { notes: a.notes } : {}), ...(a.prov ? { prov: a.prov } : {}), ...(a.fin ? { fin: a.fin } : {}), ...(a.lease ? { lease: a.lease } : {}) }, to: Buffer.from(to, 'hex') });
  }
  private remember(a: AnswerBody): void { this.#done.set(a.id, a); if (this.#done.size > REMEMBER) this.#done.delete(this.#done.keys().next().value as string); }

  /** The `hold` role: the device the chat runs on stops taking new messages for it and says what it holds. */
  private async serveHold(ask: AskBody, finish: (a: AnswerBody, keep?: boolean) => void): Promise<void> {
    const port = this.#o.port;
      try {
        // WHY a chat that is closed here but still this device's goes on below like an open one: it names (and seals) its own newest head, so the taker waits for every line and never goes by an older seal
        const away = !port.runsHere(ask.chat) && !!(await port.handedAway?.(ask.chat));
        if (!port.runsHere(ask.chat) && (away || (await port.hostNow(ask.chat)) !== this.#o.self)) {
          // WHY the entry is named here too: without it the asker goes by its own, older one, and takes a chat this device already passed on to a third: two devices on one chat
          if (away) { finish({ id: ask.id, ok: false, reason: 'chat-checking' }, false); return; }
          const passed = await this.leaseOf(ask.chat);
          finish({ id: ask.id, ok: true, ...(passed !== NONE ? { lease: passed } : {}) }, false); return;
        }
        // WHY busy: the running device grants ONE move hold at a time (a renewal by the same asker has the same id and is let through)
        if (!port.runsHere(ask.chat)) { this.#heldClosed.add(ask.id); if (this.#heldClosed.size > REMEMBER) this.#heldClosed.delete(this.#heldClosed.values().next().value as string); }
        if (this.otherHolds(ask.chat, ask.id)) { finish({ id: ask.id, ok: false, reason: 'busy' }, false); return; }
        // hold FIRST, then look (a reply that starts after the look must find the hold already there)
        this.holdSends(ask.chat, HOLD_MS, undefined, ask.id);
        if (port.replyRunning(ask.chat)) { this.releaseHold(ask.chat, ask.id); finish({ id: ask.id, ok: false, reason: 'reply-running' }, false); return; }
        if (port.messageWaiting(ask.chat)) { this.releaseHold(ask.chat, ask.id); finish({ id: ask.id, ok: false, reason: 'message-waiting' }, false); return; }
        const prov = port.providerOf(ask.chat);
        let behind = false;
        const fin = await port.finalOf?.(ask.chat).catch((e: unknown) => { behind = e instanceof Error && e.message === 'behind'; return null; /* benign: nothing is named; the taker then uses its older rule (or, when the store is behind the file, it is refused just below) */ }) ?? null;   // WHY here, after the hold: nothing new can be written to the chat once its sends are held
        // WHY (run 13): the same refusal as in prepare, for a move another device asked for
        if (behind) { this.releaseHold(ask.chat, ask.id); finish({ id: ask.id, ok: false, reason: 'chat-checking' }, false); return; }
        // WHY (see prepare): sealed before answered, never for a check
        if (fin && !ask.check) { try { await port.sealHead?.(ask.chat, fin); } catch { this.#o.log?.('move-seal-failed'); this.releaseHold(ask.chat, ask.id); finish({ id: ask.id, ok: false, reason: 'chat-checking' }, false); return; /* benign: nothing is moved; the asker is told it is still checking */ } }
        if (ask.check) this.releaseHold(ask.chat, ask.id);
        const lease = await this.leaseOf(ask.chat);
        finish({ id: ask.id, ok: true, ...(prov ? { prov } : {}), ...(fin ? { fin: finText(fin) } : {}), ...(lease !== NONE ? { lease } : {}) }, false);
      } catch (e) { this.releaseHold(ask.chat, ask.id); this.#o.log?.('move-failed', { reason: e instanceof Error ? e.message.slice(0, 40) : 'error' }); finish({ id: ask.id, ok: false, reason: 'error' }, false); }
  }

  private async started(chat: string, prov: string | null, model: string | null): Promise<boolean> {
    try { return (await this.#o.port.startHere?.(chat, prov, model)) !== false; } catch { this.#o.log?.('move-start-failed'); return false; /* benign: answered as cannot-start */ }
  }

  /** Target side. Public so a test drives it without frames. */
  async serve(from: string, ask: AskBody): Promise<void> {
    const said = this.#done.get(ask.id);
    if (said && ask.role === 'take') { this.reply(from, said); return; }                  // a repeat: the same answer, nothing done twice
    // The same request still being worked on: its answer will go out when it finishes; a second copy of the work is never started.
    if (this.#busy?.id === ask.id && ask.role === 'take') return;
    const finish = (a: AnswerBody, keep = true): void => { if (keep) this.remember(a); this.reply(from, a); };
    const port = this.#o.port;
    if (ask.role === 'release') { this.releaseHold(ask.chat, ask.ref); finish({ id: ask.id, ok: true }, false); return; }
    if (ask.role === 'cancel') {
      const was = this.#done.get(ask.ref);
      // past the point of no return, or already committed: it WILL (or did) happen; otherwise it never will
      if (this.#committing === ask.ref || (was && was.ok)) { finish({ id: ask.id, ok: false, reason: 'busy' }, false); return; }
      this.#cancelled.add(ask.ref); if (this.#cancelled.size > REMEMBER) this.#cancelled.delete(this.#cancelled.values().next().value as string);
      finish({ id: ask.id, ok: true }, false); return;
    }
    if (ask.role === 'hold') { await this.serveHold(ask, finish); return; }
    // WHY busy covers a CHECK too: a check is read only, but answering it while a take-over is half written would describe a chat in motion.
    if (this.#busy) { finish({ id: ask.id, ok: false, reason: 'busy' }, false); return; }
    this.#busy = { id: ask.id, chat: ask.chat };
    try {
      const picked = ask.mdl === undefined || ask.mdl === NONE ? null : ask.mdl;
      const prov = ask.prov === NONE ? null : ask.prov;
      if (!ask.check) {
        // WHY before the log is trusted for anything (see `heard`): the news that the chat left this device may still be on its way
        if (!(await this.heard(ask.chat, ask.lease, () => this.#cancelled.has(ask.id)))) { finish({ id: ask.id, ok: false, reason: 'chat-checking' }, false); return; }
        // WHY the log and the clock are looked at before anything: a frame that is old, or that was aimed at a chat that has since moved on, must never take it back (a replay after this device restarted finds an empty memory).
        const cur = await port.hostNow(ask.chat);
        if (cur === this.#o.self) {
          // already this device's: nothing to take. WHY it is still started and the answer depends on it: the asker ends its own session on "yes", so "yes" must mean the chat runs here
          if (!port.runsHere(ask.chat)) {
            const nope = await port.precheck(ask.chat, prov, picked);
            if (nope) { finish({ id: ask.id, ok: false, reason: nope }, false); return; }
            this.#committing = ask.id;   // WHY before the start: from here on the chat does come up, so a cancel must be told it is too late
            if (!(await this.started(ask.chat, prov, picked))) { finish({ id: ask.id, ok: false, reason: 'cannot-start' }, false); return; }
          }
          finish({ id: ask.id, ok: true }, false); return;
        }
        if (Math.abs(this.now() - ask.at) > STALE_MS || (ask.from === NONE ? cur !== null : cur !== ask.from)) { finish({ id: ask.id, ok: false, reason: 'stale' }, false); return; }
      }
      const notes = (await port.notes(ask.chat)).join(',');
      // WHY the picked model is checked by the TARGET against its own list like any chat model: a pick the target cannot run is refused `model-missing` again, before anything is written
      const nope = await port.precheck(ask.chat, prov, picked);
      if (nope) { finish({ id: ask.id, ok: false, reason: nope, ...(notes ? { notes } : {}) }, !ask.check); return; }
      if (ask.check) { finish({ id: ask.id, ok: true, ...(notes ? { notes } : {}) }, false); return; }
      // the last moment a cancel can still stop it; from the next line on the request is committing
      if (this.#cancelled.has(ask.id)) { finish({ id: ask.id, ok: false, reason: 'stale' }, false); return; }
      this.#committing = ask.id;
      let r = await port.takeOver(ask.chat, finParse(ask.fin));
      // WHY the log is read again before "ok": two moves of one chat can both write a take-over entry, and the log alone picks the winner. A device whose entry lost must not tell its asker "moved".
      // WHY waited out: 'pending' is not yet decided, not lost. Answering "not moved" then was false once it settled here.
      let at = r.ok ? await port.hostNow(ask.chat) : null;
      for (let waited = 0; at === 'pending' && waited < NEWS_WAIT_MS; waited += NEWS_STEP_MS) { await new Promise<void>((done) => { this.#o.setTimeout(done, NEWS_STEP_MS); }); at = await port.hostNow(ask.chat); }
      if (r.ok && at !== this.#o.self && at !== 'pending') r = { ok: false, reason: 'stale' };
      // WHY the chat is started AFTER the answer is decided but before it is sent: the person's next message from the asking device must find a chat that runs.
      // WHY a failed start is not "yes" (and is not remembered, so asking again tries again): the chat is this device's by the control log but runs nowhere. The entry is named so the asker can take it back.
      if (r.ok && !this.#heldClosed.has(ask.ref) && !(await this.started(ask.chat, prov, picked))) {
        const lease = await this.leaseOf(ask.chat);
        finish({ id: ask.id, ok: false, reason: 'cannot-start', ...(lease !== NONE ? { lease } : {}) }, false); return;
      }
      finish(r.ok ? { id: ask.id, ok: true, ...(notes ? { notes } : {}) } : { id: ask.id, ok: false, reason: r.reason }, r.ok);
    } catch (e) {
      // a port that threw instead of answering: said as the general word; nothing was committed that the port did not report (the takeover entry is the only commit)
      this.#o.log?.('move-failed', { reason: e instanceof Error ? e.message.slice(0, 40) : 'error' });
      finish({ id: ask.id, ok: false, reason: 'error' }, false);
    } finally { this.#busy = null; this.#committing = null; }
  }
}
const notesOf = (s: string | undefined): MoveNote[] => (s ? (s.split(',').filter((n) => NOTES.includes(n)) as MoveNote[]) : []);
