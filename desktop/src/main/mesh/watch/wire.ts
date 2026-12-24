// Watching, wire shapes (design 5.5 / 6.3): what goes INSIDE a sealed live-lane frame when a device watches or types into a chat
// another device hosts. Pure: parsers return plain values or throw MeshCryptoError('malformed'), so hostile input never escapes as a raw error.
//
// WHY one group and plain JSON text for payloads: the link already seals, authenticates and signs every frame (header and body) with the
// sender's device key, so a call here is "signed" without any extra signature code. Chat pushes and channel payloads already are JSON in the
// app (session-open.ts `Push`), and CBOR cannot carry floats or undefined, so the payload travels as one bounded JSON string.
import { asMap, asText, asUint, onlyKeys, type CborValue } from '../crypto/cbor';
import { MeshCryptoError, guard } from '../crypto/errors';

/** All watching frames ride the live lane in this group (design 6.3: group "live"). Never stored by the relay. */
export const GROUP_WATCH = 'live';

/** The version of the watching protocol this build speaks. Bumped when a change would make an older watcher draw or send wrongly. */
export const WATCH_PROTO = 2;
/** The first version whose host sends the look-only terminal. */
export const TERM_PROTO = 2;
/** The oldest watcher this build's host will serve live. An older one is told so and shows the durable copy only (design 5.5 "Version mismatch"). */
export const MIN_WATCHER_PROTO = 1;

export const K = {
  ask: 'watch-ask',       // watcher -> host: "let me watch this chat"
  stop: 'watch-stop',     // watcher -> host: "I closed it"
  ok: 'watch-ok',         // host -> watcher: you are in; a snapshot of `chunks` pieces follows
  no: 'watch-no',         // host -> watcher: you are not (reason)
  snap: 'watch-snap',     // host -> watcher: one piece of the snapshot
  live: 'watch-live',     // host -> watcher: one numbered live event
  beat: 'watch-beat',     // host -> watcher: the host is alive (numbered)
  call: 'watch-call',     // watcher -> host: a typed message / permission answer
  result: 'watch-result', // host -> watcher: what the host did with the call
  status: 'watch-status', // host -> watcher: the watched chat's own numbers (context %, usage windows, git branch, session stats), latest-wins, never numbered (Destin, watching deck W-13: full parity)
  term: 'watch-term',     // watcher -> host: the terminal view is open (and the last screen it has) or closed
  screen: 'watch-screen', // host -> watcher: what changed on the terminal screen
  put: 'watch-put',       // watcher -> host: one piece of an attachment being uploaded (Destin, watching deck W-13, 2026-12-07: full parity); each is answered with a watch-result
} as const;
// WHY plain names for the switch below: tests/channel-table-complete.test.ts reads every `case K.x:` as a possible phone channel; these are mesh frame kinds, not channels.
const { ask: K_ask, stop: K_stop, ok: K_ok, no: K_no, snap: K_snap, live: K_live, beat: K_beat, call: K_call, result: K_result, put: K_put, status: K_status, term: K_term, screen: K_screen } = K;
const WATCH_KINDS: ReadonlySet<string> = new Set(Object.values(K));
export const isWatchKind = (kind: string): boolean => WATCH_KINDS.has(kind);

/** Bounds (a frame on the live lane is at most 1 MiB, design S3). */
export const MAX_EVENT_JSON = 900_000;
export const MAX_STATUS_JSON = 20_000;
export const SNAP_CHUNK_CHARS = 256_000;
export const MAX_SNAP_CHUNKS = 32;
const ID = /^[A-Za-z0-9._:-]{1,128}$/;
const idText = (v: unknown, what: string): string => {
  const s = asText(v, what, 128);
  if (!ID.test(s)) throw new MeshCryptoError('malformed', what);
  return s;
};
const jsonText = (v: unknown, what: string, max = MAX_EVENT_JSON): string => asText(v, what, max);

type NoReason = 'too-old' | 'not-hosted' | 'not-allowed' | 'gone' | 'too-big';
const NO_REASONS: readonly NoReason[] = ['too-old', 'not-hosted', 'not-allowed', 'gone', 'too-big'];

export interface AskBody { version: string; proto: number; appVersion: string }
export interface StopBody { version: string }
export interface OkBody { version: string; hostEntry: string; proto: number; bootId: string; beat: number; beatMs: number; snapId: string; chunks: number }
export interface NoBody { version: string; reason: NoReason; hostProto?: number; minProto?: number }
export interface SnapBody { version: string; snapId: string; index: number; of: number; json: string }
export interface LiveBody { version: string; hostEntry: string; n: number; type: string; json: string }
interface BeatBody { n: number; bootId: string }
export interface CallBody { callId: string; version: string; hostEntry: string; bootId: string; afterBeat: number; channel: string; json: string }
/** The chat's own numbers as the RUNNING device reads them: one bounded JSON text (what the status bar draws). `hostEntry` says whose they are, so a superseded host's numbers are ignored. */
export interface StatusBody { version: string; hostEntry: string; json: string }
export interface ResultBody { callId: string; ok: boolean; refusal?: string; json?: string }

/** One piece of an upload. `callId` of its answer is `<uploadId>:<index>`. `sha256` and `total` (bytes) describe the WHOLE file and must be the same in every piece. `data` is base64. */
export interface PutBody { uploadId: string; version: string; hostEntry: string; bootId: string; afterBeat: number; name: string; index: number; of: number; total: number; sha256: string; data: string }

export interface TermBody { version: string; on: boolean; ack: number; full: boolean }
export interface ScreenBody { version: string; hostEntry: string; seq: number; json: string }
export type Body = TermBody | ScreenBody | StatusBody | AskBody | StopBody | OkBody | NoBody | SnapBody | LiveBody | BeatBody | CallBody | ResultBody | PutBody;
/** Encoders return CborValue (no undefined keys are written: the canonical encoder skips them, but we omit them anyway). */
export const enc = (b: Body): CborValue => {
  const o: Record<string, CborValue> = {};
  for (const [k, v] of Object.entries(b)) if (v !== undefined) o[k] = v as CborValue;
  return o;
};

export function parseBody(kind: string, body: unknown): Body {
  return guard(() => {
    const m = asMap(body, kind);
    switch (kind) {
      case K_ask: onlyKeys(m, ['version', 'proto', 'appVersion'], kind); return { version: idText(m.version, 'version'), proto: asUint(m.proto, 'proto', 1000), appVersion: asText(m.appVersion, 'appVersion', 64) };
      case K_stop: onlyKeys(m, ['version'], kind); return { version: idText(m.version, 'version') };
      case K_ok: onlyKeys(m, ['version', 'hostEntry', 'proto', 'bootId', 'beat', 'beatMs', 'snapId', 'chunks'], kind);
        return { version: idText(m.version, 'version'), hostEntry: idText(m.hostEntry, 'hostEntry'), proto: asUint(m.proto, 'proto', 1000), bootId: idText(m.bootId, 'bootId'), beat: asUint(m.beat, 'beat'), beatMs: asUint(m.beatMs, 'beatMs', 3_600_000), snapId: idText(m.snapId, 'snapId'), chunks: asUint(m.chunks, 'chunks', MAX_SNAP_CHUNKS) };
      case K_no: {
        onlyKeys(m, ['version', 'reason', 'hostProto', 'minProto'], kind);
        const reason = asText(m.reason, 'reason', 32) as NoReason;
        if (!NO_REASONS.includes(reason)) throw new MeshCryptoError('malformed', 'reason');
        return { version: idText(m.version, 'version'), reason, ...(m.hostProto === undefined ? {} : { hostProto: asUint(m.hostProto, 'hostProto', 1000) }), ...(m.minProto === undefined ? {} : { minProto: asUint(m.minProto, 'minProto', 1000) }) };
      }
      case K_snap: onlyKeys(m, ['version', 'snapId', 'index', 'of', 'json'], kind);
        return { version: idText(m.version, 'version'), snapId: idText(m.snapId, 'snapId'), index: asUint(m.index, 'index', MAX_SNAP_CHUNKS), of: asUint(m.of, 'of', MAX_SNAP_CHUNKS), json: jsonText(m.json, 'json', SNAP_CHUNK_CHARS) };
      case K_live: onlyKeys(m, ['version', 'hostEntry', 'n', 'type', 'json'], kind);
        return { version: idText(m.version, 'version'), hostEntry: idText(m.hostEntry, 'hostEntry'), n: asUint(m.n, 'n'), type: asText(m.type, 'type', 128), json: jsonText(m.json, 'json') };
      case K_beat: onlyKeys(m, ['n', 'bootId'], kind); return { n: asUint(m.n, 'n'), bootId: idText(m.bootId, 'bootId') };
      case K_call: onlyKeys(m, ['callId', 'version', 'hostEntry', 'bootId', 'afterBeat', 'channel', 'json'], kind);
        return { callId: idText(m.callId, 'callId'), version: idText(m.version, 'version'), hostEntry: idText(m.hostEntry, 'hostEntry'), bootId: idText(m.bootId, 'bootId'), afterBeat: asUint(m.afterBeat, 'afterBeat'), channel: asText(m.channel, 'channel', 128), json: jsonText(m.json, 'json', 300_000) };
      case K_result: onlyKeys(m, ['callId', 'ok', 'refusal', 'json'], kind);
        if (typeof m.ok !== 'boolean') throw new MeshCryptoError('malformed', 'ok');
        return { callId: idText(m.callId, 'callId'), ok: m.ok, ...(m.refusal === undefined ? {} : { refusal: asText(m.refusal, 'refusal', 128) }), ...(m.json === undefined ? {} : { json: jsonText(m.json, 'json', 300_000) }) };
      case K_status: onlyKeys(m, ['version', 'hostEntry', 'json'], kind);
        return { version: idText(m.version, 'version'), hostEntry: idText(m.hostEntry, 'hostEntry'), json: jsonText(m.json, 'json', MAX_STATUS_JSON) };
      case K_term: onlyKeys(m, ['version', 'on', 'ack', 'full'], kind);
        if (typeof m.on !== 'boolean' || typeof m.full !== 'boolean') throw new MeshCryptoError('malformed', kind);
        return { version: idText(m.version, 'version'), on: m.on, ack: asUint(m.ack, 'ack'), full: m.full };
      case K_screen: onlyKeys(m, ['version', 'hostEntry', 'seq', 'json'], kind);
        return { version: idText(m.version, 'version'), hostEntry: idText(m.hostEntry, 'hostEntry'), seq: asUint(m.seq, 'seq'), json: jsonText(m.json, 'json') };
      case K_put: onlyKeys(m, ['uploadId', 'version', 'hostEntry', 'bootId', 'afterBeat', 'name', 'index', 'of', 'total', 'sha256', 'data'], kind);
        {
          const sha256 = asText(m.sha256, 'sha256', 64);
          if (!/^[0-9a-f]{64}$/.test(sha256)) throw new MeshCryptoError('malformed', 'sha256');
          // WHY 262144: one piece is at most 192 KiB of file, which is exactly 262144 base64 characters, well inside a live frame (1 MiB)
          return { uploadId: idText(m.uploadId, 'uploadId'), version: idText(m.version, 'version'), hostEntry: idText(m.hostEntry, 'hostEntry'), bootId: idText(m.bootId, 'bootId'), afterBeat: asUint(m.afterBeat, 'afterBeat'), name: asText(m.name, 'name', 200), index: asUint(m.index, 'index', 1000), of: asUint(m.of, 'of', 1000), total: asUint(m.total, 'total', 100_000_000), sha256, data: asText(m.data, 'data', 262_144) };
        }
      default: throw new MeshCryptoError('malformed', 'unknown watch kind');
    }
  }) as Body;
}
