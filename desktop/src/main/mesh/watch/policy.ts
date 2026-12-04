// Watching, the rules in ONE place (design 2.1 limits, 5.5 peer door, threat model S-1/S-3/S-5/S-11).
// Three things live here and nowhere else, so a reader (or a test) finds each list once:
//   1. PEER_CHANNELS  - the allow-list of what a paired device may ask a host to do. Anything not listed is refused (fails closed).
//   2. WATCHER_LIMITS - what a device that is only watching cannot do (the phone's limits, on a computer too).
//   3. peer context   - who a peer is when the host serves its call.
import type { Capabilities } from '../../../shared/capabilities';
import { isClaudeControlRequest } from '../../../shared/claude-control-types';

// ---------------------------------------------------------------- 1. what a peer may call
export type PeerVerdict = { ok: true; payload: unknown } | { ok: false; refusal: string };

/** Peer text may hold newline and tab and nothing else that is a control character. WHY (S-1): raw control bytes
 *  (Escape, Shift+Tab sequences, Ctrl-C) are how terminal input changes permission mode or runs things; typed text never needs them. */
// eslint-disable-next-line no-control-regex
const BAD_CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/;

/** One entry per channel a peer may call. The check REBUILDS the payload from a closed schema, so an extra field a modified watcher adds never
 *  reaches the host's own handler (S-3 spirit). Adding a channel to the app's table never makes it peer-callable; only a line here does. */
const PEER_CHANNELS: Readonly<Record<string, (payload: unknown) => PeerVerdict>> = {
  'session:claude-control': (p) => {
    // only typing and stopping; `command` (model, clear, compact) changes host state and is refused for peers
    if (!isClaudeControlRequest(p)) return { ok: false, refusal: 'bad-request' };
    if (p.kind === 'stop') return { ok: true, payload: { kind: 'stop' } };
    if (p.kind === 'send-text') {
      if (BAD_CONTROL.test(p.text)) return { ok: false, refusal: 'control-characters' };
      return { ok: true, payload: { kind: 'send-text', text: p.text, sendId: p.sendId } };
    }
    return { ok: false, refusal: 'not-for-peers' };
  },
  'permission:respond': (p) => {
    // only "allow once" and "deny"; "always allow" and project grants need the host's own window (S-4)
    if (!p || typeof p !== 'object' || Array.isArray(p)) return { ok: false, refusal: 'bad-request' };
    const { requestId, decision, ...rest } = p as Record<string, unknown>;
    if (Object.keys(rest).length) return { ok: false, refusal: 'bad-request' };
    // 128 random bits = 32 hex characters at least; native asks are 'native-' prefixed, so allow that prefix (S-9)
    if (typeof requestId !== 'string' || !/^(native-)?[A-Za-z0-9_-]{22,128}$/.test(requestId)) return { ok: false, refusal: 'bad-request' };
    if (decision !== 'allow-once' && decision !== 'deny') return { ok: false, refusal: 'not-for-peers' };
    return { ok: true, payload: { requestId, decision } };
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
/** THE list (design 2.1). Each key is a feature a chat's capabilities switch off while this device only watches. `label` fills the one sentence. */
export const WATCHER_LIMITS = [
  { key: 'assistantBrowser', label: 'The assistant browser' },
  { key: 'office', label: 'Office documents' },
  { key: 'imagePaste', label: 'Pasting images' },
  { key: 'fileDrop', label: 'Dragging files in' },
] as const;
export type LimitKey = (typeof WATCHER_LIMITS)[number]['key'];

/** The sentence the owner decided (2.1): "X is not currently supported from a remote client." */
export const limitSentence = (key: LimitKey): string => `${WATCHER_LIMITS.find((l) => l.key === key)?.label ?? key} is not currently supported from a remote client.`;

/** Per-chat capabilities: the window's own set, minus the limits when the chat is hosted elsewhere. `typeHere` is false when the host has not
 *  allowed other devices to type (S-6 / P-7) or the host is not reachable. */
export type ChatCapabilities = Capabilities & { office: boolean; imagePaste: boolean; fileDrop: boolean; typeHere: boolean };
export function capabilitiesForChat(windowCaps: Capabilities, own: { office: boolean; imagePaste: boolean; fileDrop: boolean }, state: { hostedHere: boolean; typeHere?: boolean }): ChatCapabilities {
  if (state.hostedHere) return { ...windowCaps, ...own, typeHere: true };
  return { ...windowCaps, assistantBrowser: false, office: false, imagePaste: false, fileDrop: false, typeHere: state.typeHere ?? true };
}

/** A tiny store so screens can follow a chat's capabilities (design 5.5 requirement 3: a subscription, shaped for useSyncExternalStore). */
export class ChatCapabilityStore {
  readonly #by = new Map<string, ChatCapabilities>();
  readonly #subs = new Set<() => void>();
  constructor(private readonly windowCaps: () => Capabilities, private readonly own: () => { office: boolean; imagePaste: boolean; fileDrop: boolean }) {}
  /** What this chat can do right now. A chat never told about is local. */
  get(sessionId: string): ChatCapabilities { return this.#by.get(sessionId) ?? capabilitiesForChat(this.windowCaps(), this.own(), { hostedHere: true }); }
  /** The chat's host changed (or its typing switch did). Subscribers are told only when something actually changed. */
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
