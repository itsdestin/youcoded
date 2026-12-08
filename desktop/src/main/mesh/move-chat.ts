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
import { asMap, asText, onlyKeys, type CborValue } from './crypto/cbor';
import { MeshCryptoError, guard } from './crypto/errors';
import type { LinkFrame } from './link';
import { randomBytes } from 'node:crypto';

export const GROUP_MOVE = 'mesh.move';
const KIND_MOVE_ASK = 'move.ask';
const KIND_MOVE_ANSWER = 'move.answer';
export const isMoveKind = (kind: string): boolean => kind === KIND_MOVE_ASK || kind === KIND_MOVE_ANSWER;

/** The named reasons a target gives. Letters and dashes only: they travel as words and become `MeshFailure` reasons at the asker. */
export type MoveRefusal = 'busy' | 'project-missing' | 'chat-not-found' | 'chat-checking' | 'chat-unreachable' | 'chat-too-big' | 'reply-running' | 'model-missing' | 'signed-out' | 'cannot-start' | 'error';
const REFUSALS: readonly string[] = ['busy', 'project-missing', 'chat-not-found', 'chat-checking', 'chat-unreachable', 'chat-too-big', 'reply-running', 'model-missing', 'signed-out', 'cannot-start', 'error'];
/** Things a device can PROVE about itself that the person should hear before moving (the popup lists them). */
type MoveNote = 'always-allow';
const NOTES: readonly string[] = ['always-allow'];
/** Who the request is for: `take` = the device the chat goes to; `hold` = the device the chat runs on now ("is a reply running? then stop taking new messages for the chat"); `release` = the move was given up, take messages again. */
type MoveRole = 'take' | 'hold' | 'release';
const ROLES: readonly string[] = ['take', 'hold', 'release'];
/** A hold on new messages never lasts longer than this: a move that never finishes must not leave a chat that cannot be typed into. */
const HOLD_MS = 20_000;

interface AskBody { id: string; chat: string; check: boolean; role: MoveRole }
interface AnswerBody { id: string; ok: boolean; reason?: string; notes?: string }
const ID = /^[A-Za-z0-9]{8,64}$/;
const CHAT = /^[A-Za-z0-9._:-]{1,200}$/;
const id = (v: unknown, what: string): string => { const s = asText(v, what, 64); if (!ID.test(s)) throw new MeshCryptoError('malformed', what); return s; };

function parseAsk(body: unknown): AskBody {
  return guard(() => {
    const m = asMap(body, 'move.ask'); onlyKeys(m, ['id', 'chat', 'check', 'role'], 'move.ask');
    const chat = asText(m.chat, 'chat', 200); if (!CHAT.test(chat)) throw new MeshCryptoError('malformed', 'chat');
    if (typeof m.check !== 'boolean') throw new MeshCryptoError('malformed', 'check');
    const role = asText(m.role, 'role', 16); if (!ROLES.includes(role)) throw new MeshCryptoError('malformed', 'role');
    return { id: id(m.id, 'id'), chat, check: m.check, role: role as MoveRole };
  }) as AskBody;
}
function parseAnswer(body: unknown): AnswerBody {
  return guard(() => {
    const m = asMap(body, 'move.answer'); onlyKeys(m, ['id', 'ok', 'reason', 'notes'], 'move.answer');
    if (typeof m.ok !== 'boolean') throw new MeshCryptoError('malformed', 'ok');
    const reason = m.reason === undefined ? undefined : asText(m.reason, 'reason', 40);
    if (reason !== undefined && !REFUSALS.includes(reason)) throw new MeshCryptoError('malformed', 'reason');
    const notes = m.notes === undefined ? undefined : asText(m.notes, 'notes', 80);
    if (notes !== undefined && notes.split(',').some((n) => !NOTES.includes(n))) throw new MeshCryptoError('malformed', 'notes');
    return { id: id(m.id, 'id'), ok: m.ok, ...(reason === undefined ? {} : { reason }), ...(notes === undefined ? {} : { notes }) };
  }) as AnswerBody;
}

/** What the asker is told. `no-answer`: nothing came back in time (the target may or may not have acted: the asker checks the control log before saying so). `offline`: the frame could not even be sent. */
export type MoveOutcome =
  | { ok: true; notes: MoveNote[] }
  | { ok: false; reason: MoveRefusal | 'offline' | 'no-answer'; notes: MoveNote[] };

/** What the target's own device is asked to do. Both throw nothing: they answer by name. */
export interface MoveTargetPort {
  /** Run this device's own take-over of the chat. `ok` also when the chat is ALREADY this device's (a repeat after a restart). Answers a named refusal otherwise. Nothing is left half done when it refuses. */
  takeOver(chat: string): Promise<{ ok: true } | { ok: false; reason: MoveRefusal }>;
  /** Could this device take the chat over now? Reads only. null = nothing in the way. */
  precheck(chat: string): Promise<MoveRefusal | null>;
  /** Facts this device can PROVE about itself for the chat that the person should hear. Reads only. */
  notes(chat: string): Promise<MoveNote[]>;
  /** After the take-over is committed and the transcript is in place: start the chat running here, in the background. Best effort: a failure is logged, the chat stays this device's (the control log says so). */
  startHere?(chat: string): Promise<void>;
  // ---- the device the chat runs on NOW (the `hold` role, and the asker itself when the chat runs on it)
  /** Does a live session of this chat run on this device? */
  runsHere(chat: string): boolean;
  /** Is a reply being written for the chat on this device right now? */
  replyRunning(chat: string): boolean;
  /** Does the chat's project have "always allow" rules on this device (which do not travel)? */
  alwaysAllow(chat: string): Promise<boolean>;
}
export interface MoverOptions {
  self: string;
  link: { sendLive(a: { group: string; kind: string; body: CborValue; to?: Buffer }): boolean };
  isMember(deviceHex: string): boolean;
  port: MoveTargetPort;
  setTimeout(fn: () => void, ms: number): { cancel(): void };
  /** The control log's answer to "which device hosts this chat now" (hex), read fresh: the asker's tie-break when no answer came. */
  hostOf?(chat: string): Promise<string | null>;
  /** A device's name for the "moving to <name>" answer a refused message gets. */
  nameOf?(deviceHex: string): string | null;
  /** Test seam: how long the asker waits for one answer, and how many times it asks (with the SAME request id). */
  waitMs?: number;
  tries?: number;
  newId?: () => string;
  log?: (event: string, fields?: Record<string, string | number>) => void;
}

const REMEMBER = 200;
export class ChatMover {
  readonly #o: MoverOptions;
  /** Target side: request id -> the answer already given (so a repeat is answered, never done twice). Memory only: a restart is covered by "already the host" in the port. */
  readonly #done = new Map<string, AnswerBody>();
  /** Target side: the one take-over in progress (its request id and chat). */
  #busy: { id: string; chat: string } | null = null;
  /** Asker side: request id -> who waits for its answer. */
  readonly #waiting = new Map<string, (a: AnswerBody) => void>();
  constructor(o: MoverOptions) { this.#o = o; }

  // ---------------------------------------------------------------- the asker
  /** Ask `target` (hex) to take `chat` over. `check: true` only asks whether it could. Safe to call again: each call is a fresh request, but one call's own retries share one id. */
  ask(target: string, chat: string, check = false, o: { tries?: number; waitMs?: number } = {}): Promise<MoveOutcome> { return this.askRole(target, chat, 'take', check, o); }

  /** The whole move, as the person's device runs it: first the device the chat runs on is asked "is a reply running?" (and stops taking new messages for the chat), then the target takes the chat over, then the hold is let go.
   *  WHY the running device is the authority (Destin's decision for the three gaps): a reply being written must never be cut by a move; the popup of a device that last looked a minute ago cannot bypass it. */
  async move(target: string, chat: string, check = false, o: { tries?: number; waitMs?: number } = {}): Promise<MoveOutcome> {
    const p = await this.prepare(chat, target, check);
    if (p.refused) return p.refused;
    const taken = await this.askRole(target, chat, 'take', check, o);
    this.letGo(chat, p.held);
    const all = [...new Set([...p.notes, ...taken.notes])];
    return taken.ok ? { ok: true, notes: all } : { ok: false, reason: taken.reason, notes: all };
  }

  /** The first half of any hand-over of a chat TO `taker` (hex; this device for "Continue here"): ask the device the chat runs on now whether a reply is running, and have it stop taking new messages for the chat.
   *  `held` says where the hold is, to be let go with `letGo`. Not used when the chat already runs on `taker`. */
  async prepare(chat: string, taker: string, check: boolean): Promise<{ refused: MoveOutcome | null; notes: MoveNote[]; held: 'here' | string | null }> {
    let host: string | null = null;
    try { host = (await this.#o.hostOf?.(chat)) ?? null; } catch { this.#o.log?.('move-host-read-failed'); /* benign: unknown host = no hold is taken; the target's own checks still run */ }
    const notes: MoveNote[] = [];
    let held: 'here' | string | null = null;
    if (host === this.#o.self && taker !== this.#o.self) {
      if (this.#o.port.replyRunning(chat)) return { refused: { ok: false, reason: 'reply-running', notes }, notes, held };
      if (await this.#o.port.alwaysAllow(chat)) notes.push('always-allow');
      if (!check) { this.holdSends(chat, HOLD_MS, this.#o.nameOf?.(taker) ?? undefined); held = 'here'; }
    } else if (host && host !== taker && host !== this.#o.self) {
      const r = await this.askRole(host, chat, 'hold', check, { tries: 1, waitMs: 4000 });
      if (!r.ok && r.reason === 'reply-running') return { refused: r, notes, held };
      // a running device that is off or silent is not running the chat for anyone: nothing to hold, and the target's own checks decide
      if (r.ok) { notes.push(...r.notes); if (!check) held = host; }
    }
    return { refused: null, notes, held };
  }
  /** Let a hold taken by `prepare` go (the move finished or was given up). */
  letGo(chat: string, held: 'here' | string | null): void {
    if (held === 'here') this.releaseHold(chat);
    else if (held) void this.askRole(held, chat, 'release', false, { tries: 1, waitMs: 2000 });
  }

  // ---- new messages for a chat that is being moved are refused for a short time (a loud "moving" answer, the text stays in the box)
  readonly #holds = new Map<string, { cancel(): void; to: string }>();
  /** Stop taking new messages for `chat` (until released, or the bound runs out). `to` = the device's name when known. */
  holdSends(chat: string, ms = HOLD_MS, to = 'another device'): void {
    this.#holds.get(chat)?.cancel();
    this.#holds.set(chat, { ...this.#o.setTimeout(() => { this.#holds.delete(chat); }, ms), to });
  }
  releaseHold(chat: string): void { this.#holds.get(chat)?.cancel(); this.#holds.delete(chat); }
  /** Is `chat` being moved away from here right now? The send paths of the app ask this: null = no, otherwise the name to say ("Moving this chat to Desktop"). */
  sendHeld(chat: string): string | null { return this.#holds.get(chat)?.to ?? null; }

  private async askRole(target: string, chat: string, role: MoveRole, check: boolean, o: { tries?: number; waitMs?: number } = {}): Promise<MoveOutcome> {
    const reqId = (this.#o.newId ?? (() => randomBytes(12).toString('hex')))();
    const tries = o.tries ?? this.#o.tries ?? 3; const waitMs = o.waitMs ?? this.#o.waitMs ?? 6000;
    let sentOnce = false;
    for (let i = 0; i < tries; i++) {
      const answer = new Promise<AnswerBody | null>((resolve) => {
        const t = this.#o.setTimeout(() => { this.#waiting.delete(reqId); resolve(null); }, waitMs);
        this.#waiting.set(reqId, (a) => { t.cancel(); this.#waiting.delete(reqId); resolve(a); });
      });
      const sent = this.#o.link.sendLive({ group: GROUP_MOVE, kind: KIND_MOVE_ASK, body: { id: reqId, chat, check, role }, to: Buffer.from(target, 'hex') });
      if (!sent) { this.#waiting.delete(reqId); if (!sentOnce) return { ok: false, reason: 'offline', notes: [] }; continue; }
      sentOnce = true;
      const a = await answer;
      if (a) return a.ok ? { ok: true, notes: notesOf(a.notes) } : { ok: false, reason: a.reason as MoveRefusal, notes: notesOf(a.notes) };
    }
    // WHY the control log is read before saying "no answer": the target may have finished the take-over and been killed (or lost its answer) before telling us. When the log says it hosts the chat, the move DID happen, and
    // saying "failed" would leave the person with a chat on two devices.
    if (!check && role === 'take') {
      let host: string | null = null;
      try { host = (await this.#o.hostOf?.(chat)) ?? null; } catch { this.#o.log?.('move-host-read-failed'); /* benign: the log could not be read, so "moved" is not claimed and the person is told "no answer" */ }
      if (host === target) return { ok: true, notes: [] };
    }
    return { ok: false, reason: 'no-answer', notes: [] };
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
    this.#o.link.sendLive({ group: GROUP_MOVE, kind: KIND_MOVE_ANSWER, body: { id: a.id, ok: a.ok, ...(a.reason ? { reason: a.reason } : {}), ...(a.notes ? { notes: a.notes } : {}) }, to: Buffer.from(to, 'hex') });
  }
  private remember(a: AnswerBody): void { this.#done.set(a.id, a); if (this.#done.size > REMEMBER) this.#done.delete(this.#done.keys().next().value as string); }

  /** Target side. Public so a test drives it without frames. */
  async serve(from: string, ask: AskBody): Promise<void> {
    const said = this.#done.get(ask.id);
    if (said) { this.reply(from, said); return; }                                           // a repeat: the same answer, nothing done twice
    // The same request still being worked on: its answer will go out when it finishes; a second copy of the work is never started.
    if (this.#busy?.id === ask.id) return;
    const finish = (a: AnswerBody, keep = true): void => { if (keep) this.remember(a); this.reply(from, a); };
    const port = this.#o.port;
    if (ask.role === 'release') { this.releaseHold(ask.chat); finish({ id: ask.id, ok: true }, false); return; }
    if (ask.role === 'hold') {
      try {
        if (!port.runsHere(ask.chat)) { finish({ id: ask.id, ok: true }, false); return; }
        if (port.replyRunning(ask.chat)) { finish({ id: ask.id, ok: false, reason: 'reply-running' }, false); return; }
        const n = (await port.alwaysAllow(ask.chat)) ? 'always-allow' : '';
        if (!ask.check) this.holdSends(ask.chat);
        finish({ id: ask.id, ok: true, ...(n ? { notes: n } : {}) }, false);
      } catch (e) { this.#o.log?.('move-failed', { reason: e instanceof Error ? e.message.slice(0, 40) : 'error' }); finish({ id: ask.id, ok: false, reason: 'error' }, false); }
      return;
    }
    // WHY busy covers a CHECK too: a check is read only, but answering it while a take-over is half written would describe a chat in motion.
    if (this.#busy) { finish({ id: ask.id, ok: false, reason: 'busy' }, false); return; }
    this.#busy = { id: ask.id, chat: ask.chat };
    try {
      const notes = (await this.#o.port.notes(ask.chat)).join(',');
      const nope = await this.#o.port.precheck(ask.chat);
      if (nope) { finish({ id: ask.id, ok: false, reason: nope, ...(notes ? { notes } : {}) }, !ask.check); return; }
      if (ask.check) { finish({ id: ask.id, ok: true, ...(notes ? { notes } : {}) }, false); return; }
      const r = await this.#o.port.takeOver(ask.chat);
      // WHY the chat is started AFTER the answer is decided but before it is sent: the person's next message from the asking device must find a chat that runs. A failure to start is logged and leaves the chat this device's (the log already says so).
      if (r.ok) { try { await port.startHere?.(ask.chat); } catch { this.#o.log?.('move-start-failed'); /* benign: the chat belongs here by the control log; it starts when someone opens it */ } }
      finish(r.ok ? { id: ask.id, ok: true, ...(notes ? { notes } : {}) } : { id: ask.id, ok: false, reason: r.reason }, r.ok);
    } catch (e) {
      // a port that threw instead of answering: said as the general word; nothing was committed that the port did not report (the takeover entry is the only commit)
      this.#o.log?.('move-failed', { reason: e instanceof Error ? e.message.slice(0, 40) : 'error' });
      finish({ id: ask.id, ok: false, reason: 'error' }, false);
    } finally { this.#busy = null; }
  }
}
const notesOf = (s: string | undefined): MoveNote[] => (s ? (s.split(',').filter((n) => NOTES.includes(n)) as MoveNote[]) : []);
