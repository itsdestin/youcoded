// Watching, the rules in ONE place (design 2.1 limits, 5.5 peer door, threat model S-1/S-3/S-5/S-11).
// Three things live here and nowhere else, so a reader (or a test) finds each list once:
//   1. PEER_CHANNELS  - the allow-list of what a paired device may ask a host to do. Anything not listed is refused (fails closed).
//   2. WATCHER_LIMITS - what a device that is only watching cannot do (the phone's limits, on a computer too).
//   3. peer context   - who a peer is when the host serves its call.
import type { Capabilities } from '../../../shared/capabilities';
import { capabilitiesForChat, type ChatCapabilities } from '../../../shared/watch-limits';
import { isClaudeControlRequest } from '../../../shared/claude-control-types';

// ---------------------------------------------------------------- 1. what a peer may call
export type PeerVerdict = { ok: true; payload: unknown } | { ok: false; refusal: string };

/** Peer text may hold newline and tab and nothing else that is a control character. WHY (S-1): raw control bytes
 *  (Escape, Shift+Tab sequences, Ctrl-C) are how terminal input changes permission mode or runs things; typed text never needs them. */
// eslint-disable-next-line no-control-regex
const BAD_CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/;

/** The app's permission answer: `{ decision: { behavior: 'allow' | 'deny' }, ...optional extras }` (ToolCard.tsx). A closed list: unknown keys or wrong types make it NOT an app answer. Rebuilt, so nothing extra rides along. */
const ANSWER_FLAGS = ['allowOutsideCommentsForSession', 'allowEditsForChat'] as const;
export function permissionAnswer(v: unknown): Record<string, unknown> | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  const allowed = ['decision', 'updatedPermissions', 'adminApprovalScope', 'grantScope', ...ANSWER_FLAGS];
  if (Object.keys(o).some((k) => !allowed.includes(k))) return null;
  const d = o.decision as Record<string, unknown> | null;
  if (!d || typeof d !== 'object' || Array.isArray(d) || Object.keys(d).length !== 1 || (d.behavior !== 'allow' && d.behavior !== 'deny')) return null;
  const out: Record<string, unknown> = { decision: { behavior: d.behavior } };
  if (o.updatedPermissions !== undefined) {
    // a suggestion list (CC) or the native selector marker: plain JSON, small
    if (!Array.isArray(o.updatedPermissions) || o.updatedPermissions.length > 8 || JSON.stringify(o.updatedPermissions).length > 8192) return null;
    out.updatedPermissions = o.updatedPermissions;
  }
  for (const k of ['adminApprovalScope', 'grantScope'] as const) {
    if (o[k] === undefined) continue;
    if (typeof o[k] !== 'string' || (o[k] as string).length > 32) return null;
    out[k] = o[k];
  }
  for (const k of ANSWER_FLAGS) {
    if (o[k] === undefined) continue;
    if (o[k] !== true) return null;
    out[k] = true;
  }
  return out;
}

/** One entry per channel a peer may call. The check REBUILDS the payload from a closed schema, so an extra field a modified watcher adds never
 *  reaches the host's own handler (S-3 spirit). Adding a channel to the app's table never makes it peer-callable; only a line here does. */
const PEER_CHANNELS: Readonly<Record<string, (payload: unknown) => PeerVerdict>> = {
  'session:claude-control': (p) => {
    // typing and stopping (any member that is watching may, no switch); `command` (model, clear, compact) changes host state and is refused for peers
    if (!isClaudeControlRequest(p)) return { ok: false, refusal: 'bad-request' };
    if (p.kind === 'stop') return { ok: true, payload: { kind: 'stop' } };
    if (p.kind === 'send-text') {
      if (BAD_CONTROL.test(p.text)) return { ok: false, refusal: 'control-characters' };
      return { ok: true, payload: { kind: 'send-text', text: p.text, sendId: p.sendId } };
    }
    return { ok: false, refusal: 'not-for-peers' };
  },
  'permission:respond': (p) => {
    // the app's OWN permission answer shapes only (what ToolCard sends), including "Always allow" (owner decision, design 2.1: permission requests can be approved from any device, no extra tap).
    // Anything that is not one of those shapes is refused; the host's own handler still re-derives any rule from the selector, never from text a peer wrote.
    if (!p || typeof p !== 'object' || Array.isArray(p)) return { ok: false, refusal: 'bad-request' };
    const { requestId, decision, ...rest } = p as Record<string, unknown>;
    if (Object.keys(rest).length) return { ok: false, refusal: 'bad-request' };
    // 128 random bits = 32 hex characters at least; native asks are 'native-' prefixed, so allow that prefix (S-9)
    if (typeof requestId !== 'string' || !/^(native-)?[A-Za-z0-9_-]{22,128}$/.test(requestId)) return { ok: false, refusal: 'bad-request' };
    const answer = permissionAnswer(decision);
    return answer ? { ok: true, payload: { requestId, decision: answer } } : { ok: false, refusal: 'bad-request' };
  },
};

/** The channels a peer may CALL (the keys of the list above), and the one a host answers when a watcher opens a chat. The channel table marks exactly these `peerAllowed` (tests/mesh/peer-channels-parity.test.ts). */
export const PEER_CALL_CHANNELS: readonly string[] = Object.keys(PEER_CHANNELS);
export const PEER_OPEN_CHANNEL = 'session:open';

/** Channels that are raw terminal input or reshape the host: named so a refusal says "never" and a test pins them. */
export const NEVER_FOR_PEERS = ['session:input', 'session:resize', 'terminal-ready', 'session:create', 'settings:set', 'native:submit-admin-password'] as const;

export function checkPeerCall(channel: string, payload: unknown): PeerVerdict {
  const rule = Object.prototype.hasOwnProperty.call(PEER_CHANNELS, channel) ? PEER_CHANNELS[channel] : undefined;
  return rule ? rule(payload) : { ok: false, refusal: 'not-for-peers' };
}

// ---------------------------------------------------------------- 2. what a watcher cannot do
// WHY these live in shared/watch-limits.ts now: the renderer asks the same question ("what can this chat do from here?") and must not import from main/. Re-exported so the
// mesh code and its tests keep one import path.
export { WATCHER_LIMITS, limitSentence, capabilitiesForChat, type LimitKey, type ChatCapabilities } from '../../../shared/watch-limits';

/** A tiny store so screens can follow a chat's capabilities (design 5.5 requirement 3: a subscription, shaped for useSyncExternalStore). */
export class ChatCapabilityStore {
  readonly #by = new Map<string, ChatCapabilities>();
  readonly #subs = new Set<() => void>();
  constructor(private readonly windowCaps: () => Capabilities, private readonly own: () => { office: boolean; imagePaste: boolean; fileDrop: boolean }) {}
  /** What this chat can do right now. A chat never told about is local. */
  get(sessionId: string): ChatCapabilities { return this.#by.get(sessionId) ?? capabilitiesForChat(this.windowCaps(), this.own(), { hostedHere: true }); }
  /** The chat's host changed (or the host's liveness did). Subscribers are told only when something actually changed. */
  set(sessionId: string, state: { hostedHere: boolean; typeHere?: boolean }): void {
    const next = capabilitiesForChat(this.windowCaps(), this.own(), state);
    if (JSON.stringify(this.#by.get(sessionId)) === JSON.stringify(next)) return;
    this.#by.set(sessionId, next);
    for (const cb of [...this.#subs]) cb();
  }
  subscribe(cb: () => void): () => void { this.#subs.add(cb); return () => { this.#subs.delete(cb); }; }
}

// ---------------------------------------------------------------- 3. who a peer is
/** Peers get audience ids in their own range, far below the phones' small negative numbers and the windows' positive ones (design 5.5). */
export const PEER_AUDIENCE_BASE = -1_000_000_000;
export interface PeerContext { door: 'remote'; peer: true; deviceId: string; name: string; audienceId: number }
export class PeerRegistry {
  readonly #ids = new Map<string, number>();
  constructor(private readonly nameOf: (deviceHex: string) => string) {}
  context(deviceHex: string): PeerContext {
    let id = this.#ids.get(deviceHex);
    if (id === undefined) { id = PEER_AUDIENCE_BASE - this.#ids.size; this.#ids.set(deviceHex, id); }
    return { door: 'remote', peer: true, deviceId: deviceHex, name: this.nameOf(deviceHex), audienceId: id };
  }
}
