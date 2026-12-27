// Mesh relay wire protocol: message shapes, limits and close codes.
//
// WHY THIS LIVES HERE AND NOT IN A SHARED FILE: the app shares protocol types with the
// Worker by hand-copying (see desktop/src/shared/fill-protocol.ts, which sits in the APP
// repo). The app repo was off limits for this piece of work, so the relay's wire types are
// defined here; when the app side of the Mesh is built, copy this file's `Mesh*` types and
// constants into the app's shared folder (and keep the two in step, as fill-protocol does).
//
// The relay never reads message content: every `payload` below is an opaque, already
// encrypted and signed frame. Only the small JSON header is the relay's business.

/** Highest and lowest protocol version this relay speaks. A client outside the range is refused
 *  with CLOSE_VERSION_REFUSED (no negotiation, no downgrade; design 5.11, threat model L-8). */
export const MESH_PROTOCOL_VERSION = 1;
export const MESH_MIN_PROTOCOL_VERSION = 1;

// ---- Sizes (T7 investigation, section 3.5 and 4) ----
/** Largest sealed frame the relay will hold or pass (1 MiB). WHY: the platform allows 32 MiB per
 *  message but the object has 128 MB of memory and every copy of a payload is another allocation. */
export const MAX_FRAME_BYTES = 1 << 20;
/** Largest JSON header. Headers are tiny; a big one is an attack, not a message. */
export const MAX_HEADER_BYTES = 8 * 1024;
/** Anything bigger than this is refused before it is parsed (4 length bytes + header + frame). */
export const MAX_MESSAGE_BYTES = 4 + MAX_HEADER_BYTES + MAX_FRAME_BYTES;
/** Per-set storage ceiling: 1 GB per paired set (owner's decision). Needs the paid plan's per-object storage. */
export const SET_CAP_BYTES = 1024 * 1024 * 1024;
/** What one stored message is charged on top of its bytes, against the set's ceiling and the relay-wide budget: its row and two index entries.
 *  Measured: about 350 bytes for small messages; messages of 1.5 to 3 KiB can take up to 1.7 times their charge (page packing). */
export const FRAME_OVERHEAD_BYTES = 512;
/** Allowance until a second device has joined the set (T7 abuse protection 1). WHY: a stranger
 *  with no account can create a set; until a second device pairs, nobody but the creator can
 *  benefit from stored data, so the smaller allowance costs real users nothing. */
export const PRE_PAIR_CAP_BYTES = 100 * 1024 * 1024;
/** "Nearly full" is announced from this fraction of the ceiling. */
export const NEARLY_FULL_FRACTION = 0.9;
/** A reply to fetch-after carries at most this many frame bytes (less when the request's `max` asks for less; the first frame always goes) before it says `more`. */
export const FETCH_PAGE_BYTES = 4 * 1024 * 1024;
export const MAX_GROUPS = 5000;
/** All project-file groups of one set together (class "files": released first when chats need room, never releasing a chat for itself). */
export const FILES_CAP_BYTES = 256 * 1024 * 1024;
export const MAX_DEVICES = 16; // THE set-size number (the app's roster calls it MAX_SET_DEVICES in crypto/limits.ts; a drift test holds them equal): change it here only

// ---- Retention classes and per-writer quotas (review 2, N5/N6) ----
/** Group names whose retention class the relay knows by name: always CONTROL (never released under pressure, never expired by the 30-day line rule,
 *  `line:true` refused). Every other name is classed by its first hold, permanently. Add future fixed control names here. */
export const CONTROL_GROUPS: readonly string[] = ["roster"];
export function isControlGroup(g: string): boolean { return CONTROL_GROUPS.includes(g); }
/** Non-line, non-control groups ("other control"): a member's junk. Numbers (why): 32 MiB per group is far above any honest control frame (a removal
 *  bundle is about 100 bytes per device); 64 MiB and 4096 frames per writer keep one device from owning more than 1/16 of the 1 GiB ceiling, and 16
 *  devices at that quota (1 GiB) cannot take the whole cap because of the shared reserve. */
export const OTHER_GROUP_MAX_BYTES = 32 * 1024 * 1024;
export const OTHER_WRITER_MAX_BYTES = 64 * 1024 * 1024;
export const OTHER_WRITER_MAX_FRAMES = 4096;
/** The roster group, per writer: 4 MiB x 16 devices = 64 MiB, which fits inside the reserve below at every ceiling this relay uses (a set of one in public mode holds 1 MiB in all). */
export const ROSTER_WRITER_MAX_BYTES = 4 * 1024 * 1024;
export const ROSTER_WRITER_MAX_FRAMES = 2048;
/** Share of the set ceiling that "other control" junk may never occupy, so a removal bundle can always be stored. Chat lines are exempt: they are
 *  released to make room (a roster hold releases them). */
export const CONTROL_RESERVE_FRACTION = 0.1;
/** Signed-in connections per device; a newer one closes its oldest (an app holds one, plus whatever has not yet noticed it is dead). */
export const MAX_SOCKETS_PER_DEVICE = 4;
/** WHY small caps (review finding 5): sockets that have not proved who they are are the only thing a stranger who merely knows a room id can
 *  hold. Each address (IPv6: each /64) gets a couple and all together a few dozen; at either limit the oldest of those (past the minimum age)
 *  is dropped for a newcomer. */
export const MAX_UNAUTH_PER_ADDRESS = 2;
export const MAX_UNAUTH_SOCKETS = 32;
/** An unauthenticated socket is closed this long after it connects (by an alarm, not only by the next connect). */
export const UNAUTH_DEADLINE_MS = 10_000;
/** A newcomer may evict the oldest unauthenticated socket only if it has had this long to answer (so a flood of
 *  new connections cannot knock out a member who is mid-handshake). */
export const UNAUTH_MIN_AGE_MS = 2_000;
/** Before authentication the only valid message is a small auth answer; anything bigger is closed at once (finding 12). */
export const UNAUTH_MAX_MESSAGE_BYTES = 16 * 1024;
/** A room object that nobody has registered a device in erases itself this long after it was first touched (finding 4). */
export const ABANDON_MS = 10 * 60_000;
/** Bytes one connection may be sent in reply to fetch/list requests per RATE_WINDOW_MS (finding 9). */
export const OUT_WINDOW_BYTES = 64 * 1024 * 1024;
/** Per sender (device), how many distinct run sessions the relay remembers for duplicate checks. */
export const MAX_SESSIONS_PER_DEVICE = 16;

// ---- Time ----
export const CHALLENGE_TTL_MS = 30_000;
export const DAY_MS = 86_400_000;
/** A chat's group is dropped this long after its last line (design 5.6). */
export const GROUP_TTL_MS = 30 * DAY_MS;
/** WHY (review 2, dead member): a control group's frame (the roster group) is dropped only when EVERY roster device has acknowledged it, so a device that
 *  is on the roster but dead would pin those frames forever. They are therefore also released this long after they were written. SAFE BEHAVIOUR for a
 *  device that comes back later: its fetch starts below the group's released_through mark, so it is answered with `gap`; the app treats a gap in the
 *  roster group as "ask for everything again" and heals from its other devices.
 *  90 days, not the chat lines' 30: these are what a device needs to find its way back, and it is asked to pair again only after 90 days away. */
export const CONTROL_FRAME_TTL_MS = 90 * DAY_MS;
/** A set nobody has connected to for this long is erased entirely (design 5.6). */
export const SET_IDLE_ERASE_MS = 90 * DAY_MS;

// ---- Flood limits (per connection; in-memory on purpose, see wecoded-marketplace/worker/src/mesh/relay-room.ts) ----
export const RATE_WINDOW_MS = 10_000;
/** Beats (one per 10 s), live words (4 a second) and fetch bursts all fit far below this. */
export const RATE_MAX_MESSAGES = 300;

// ---- What one set may cost: stored messages and holding-switch changes (one unit each) and rows read, all its connections together. Over it, holds and fetches
// are answered over-limit "rate"; acknowledgements are still taken.
/** Amount: this many may be spent at once (a first copy of thousands of chats is tens of thousands), and it refills at SET_HOLDS_PER_DAY. */
export const SET_HOLD_BURST = 200_000;
export const SET_HOLDS_PER_DAY = 100_000;
/** Rows the database may read for one set before they cost one unit. */
export const SET_ROWS_READ_PER_UNIT = 10_000;

// ---- Close codes. 4005 follows shared/fill-protocol.ts (old app refused, "update your app"). ----
/** A signed-in socket with no ping and no message for this long is not "on". The app pings every 20 s, so this is three missed pings and slack.
 *  WHY not shorter: a 1 MiB message holds its own pings back while it uploads; the app itself gives up after 60 s of hearing nothing. */
export const SILENT_SOCKET_MS = 70_000;
export const CLOSE_NOT_AUTHED = 4001;       // sent something before proving who it is
export const CLOSE_AUTH_FAILED = 4002;      // bad signature, not on the roster, stale challenge
export const CLOSE_DEVICE_REMOVED = 4003;   // this device was removed from the set
export const CLOSE_SET_ERASED = 4004;       // the set was erased (90 idle days or empty roster)
export const CLOSE_VERSION_REFUSED = 4005;  // protocol version outside [MIN, current]
export const CLOSE_BAD_MESSAGE = 4006;      // malformed (not binary, bad header, bad length)
export const CLOSE_TOO_LARGE = 4007;
export const CLOSE_TOO_FAST = 4008;
export const CLOSE_RELAY_BUSY = 4009;
export const CLOSE_MEET_ENDED = 4010;       // pairing meeting point closed, expired or used up (never a member's room)
export const CLOSE_MEET_REFUSED = 4011;     // a meeting-point socket the meeting will not take (busy, wrong ticket, full)

// ---- Pairing meeting point (T5 C10, threat model P-3 / P-9, design 5.1) ----
/** A meeting point lives at most as long as the invite does (pairing.ts INVITE_LIFETIME_MS). */
export const MEET_LIFETIME_MS = 5 * 60_000;
/** One relayed pairing message FROM THE GUEST. WHY 16 KiB: a CPace message is ~100 bytes; far above that is an abuse of a pipe
 *  that exists only to introduce two devices. The guest is unauthenticated until the exchange completes, so this stays small. */
export const MEET_MAX_MESSAGE_BYTES = 16 * 1024;
/** One relayed pairing message FROM THE HOST (review finding 11). WHY 1 MiB: the welcome carries the signed roster log, which is
 *  about 230-450 bytes per entry; 16 KiB broke pairing at about 70 entries (measured). A log is capped at 16384 entries and a
 *  device may sign at most 512, so 1 MiB covers every log the app will build while staying far below the room frame limit. Only
 *  the host direction is widened: the host is an authenticated member holding the single-use ticket, a guest is a stranger. */
export const MEET_MAX_HOST_MESSAGE_BYTES = 1 << 20;
/** Whole meeting, both directions, host bytes included (threat model P-9 was 64 KiB, which a long welcome cannot fit). */
export const MEET_MAX_TOTAL_BYTES = 4 * 1024 * 1024;
export const MEET_MAX_MESSAGES = 64;
/** Open sockets per meeting (host + guest + one newcomer being refused). */
export const MEET_MAX_SOCKETS = 4;
/** Guest connections ever made to one meeting: a stranger who knows the id can burn at most this many, then the meeting ends. */
export const MEET_MAX_GUEST_CONNECTS = 8;
/** A socket must say who it is (meet-join) within this long, and a guest must send its first message within it. */
export const MEET_JOIN_DEADLINE_MS = 10_000;
/** Meeting limits are PER OPENING DEVICE with a reserved share (review finding 12, M4): one member could otherwise open the room's
 *  whole allowance and lock the owner out of pairing. Each device gets its own two-at-once and six-an-hour; the room totals are
 *  sized so every one of the 16 devices can always use at least its own share's first meeting. */
export const MEET_MAX_OPEN_PER_DEVICE = 2;
export const MEET_OPENS_PER_DEVICE_HOUR = 6;
export const MEET_MAX_OPEN_PER_ROOM = 16;
export const MEET_OPENS_PER_ROOM_HOUR = 48;

// ---- Roster statement flood limits (review finding 4). Per signing device, enforced by the relay; the app enforces its own. ----
/** Statements a device may ever have recorded (add, remove and rename together).
 *  WHY 256 (third review, finding 6): with at most MAX_KNOWN_KEYS signing keys the whole log can never exceed 60 x 256 = 15,360 entries, below
 *  the 16,320 line where adds and renames stop, so no set of hostile signers can fill the log. */
export const ROSTER_MAX_PER_SIGNER = 256;
// The set-size limit is MAX_DEVICES above (one exported name; a second alias here failed the duplicate-export check). The app voids an `add`
// beyond it and the relay refuses it ("too-many-devices"). It must stay well under the 64-device cap of a generation statement.
/** Distinct device keys a set may ever name (members, removed devices and ghosts together). Caps how many signers can exist at all. */
export const MAX_KNOWN_KEYS = 60;
/** Roster entries one device may sign within any rolling hour, by the relay's clock. */
export const ROSTER_MAX_PER_SIGNER_HOUR = 30;
/** Largest `seen` list in a statement (the app's MAX_SEEN). */
export const ROSTER_MAX_SEEN = 64;
/** The room's first statement must be dated within this of the relay's clock (replay of an old captured statement after an idle erase). */
export const FIRST_STATEMENT_SKEW_MS = 24 * 60 * 60_000; // one day (written out, not an alias of DAY_MS: knip counts an alias as a duplicate export)
/** Per-socket flood ceiling on a meeting point (far below RATE_MAX_MESSAGES: the exchange is a handful of messages). */
export const MEET_RATE_MAX_MESSAGES = 40;

// ---- Identifier shapes: lowercase hex, fixed length ----
export const ROOM_HEX = 64;      // SHA-256 (T5 C2)
export const DEVICE_HEX = 32;    // first 16 bytes of SHA-256
export const KEY_HEX = 64;       // Ed25519 public key
export const SIG_HEX = 128;      // Ed25519 signature
export const NONCE_HEX = 64;
export const SESSION_HEX = 32;
export const MEET_HEX = 64;      // meeting id: SHA-256 of the typed code's random meeting part (never of the secret part)

export function isHex(v: unknown, len: number): v is string {
  return typeof v === "string" && v.length === len && /^[0-9a-f]+$/.test(v);
}
/** Group names are opaque (HMAC-truncated by the app, threat model L-5); the relay only bounds them. */
export function isGroupName(v: unknown): v is string {
  return typeof v === "string" && /^[A-Za-z0-9:_.-]{1,100}$/.test(v);
}
export function isCount(v: unknown, max = Number.MAX_SAFE_INTEGER): v is number {
  return typeof v === "number" && Number.isSafeInteger(v) && v >= 0 && v <= max;
}

// ---- Fill state (T7: "Relay full" wording is the app's; the relay only reports the state) ----
export type MeshFill = "ok" | "nearly-full" | "full";
// `holding` is the per-set relay on/off switch: false means the relay refuses NEW holds for this set (see wecoded-marketplace/worker/src/mesh/relay-room.ts `holding`).
/** One signed roster statement (kind "add" or "remove" of wecoded-marketplace/worker/src/mesh/auth.ts rosterStatementMessage), as its signer put it. Hex strings; `targetKey` only on an add. */
export interface MeshRosterStatement { kind: "add" | "remove"; signer: string; target: string; targetKey?: string; entry: string; seen: string[]; at: number; sig: string }
/** What a removed device is told: the add and remove statements the relay accepted up to and including the device's own removal (the last one), in the order accepted. */
export interface MeshRemovalChain { chain: MeshRosterStatement[] }
export interface MeshUsage { bytes: number; cap: number; fill: MeshFill; paired: boolean; holding: boolean }

// ---- Messages. Client to relay (every one is a binary message: header JSON + optional payload). ----
// `id` is an optional caller-chosen correlation string (max 64 chars) echoed in the reply.
export type MeshClientMessage =
  | { op: "auth"; v: number; dev: string; sig: string; signKey?: string; id?: string }
  | { op: "hold"; g: string; from: string; session: string; n: number; line?: boolean; files?: boolean; id?: string }       // + payload = sealed frame
  // The sender takes back its OWN frames of a files group below `before` (a newer change has replaced them).
  | { op: "drop"; g: string; before: number; id?: string }
  | { op: "fetch-after"; g: string; seq: number; max?: number; id?: string }
  | { op: "received"; g: string; through: number; id?: string }
  | { op: "presence"; id?: string }
  | { op: "pass"; g: string; to: string; id?: string }                                                     // + payload
  // A roster change signed by a current member (review finding 8). A `rename` names the signer as its own target and carries no name or key. `entry` is the id of the app's roster entry this
  // statement is about; the statement itself names only public ids and keys, never a device name.
  | { op: "roster-put"; kind: "add" | "remove" | "rename"; signer: string; target: string; targetKey?: string; entry: string; seen: string[]; at: number; sig: string; id?: string }
  // Pairing meeting point. meet-open is sent on an authenticated ROOM socket; the rest on a /mesh/meet/<id> socket.
  | { op: "meet-open"; m: string; id?: string }
  | { op: "meet-join"; role: "host" | "guest"; ticket?: string; id?: string }
  | { op: "meet-relay"; n: number; id?: string }                                                           // + payload
  | { op: "meet-close"; id?: string }
  // The per-set relay on/off switch (design 2.5, 5.6). `on:false` stops the relay from HOLDING new frames for this set; live pass-through,
  // presence and delivery of what is already held carry on. Any current member may flip it; every connected device is told.
  | { op: "holding"; on: boolean; id?: string };

// Relay to client.
export type MeshServerMessage =
  | { op: "challenge"; aud: string; nonce: string; v: number; min: number }
  | { op: "auth-result"; r: "ok" | "not-on-roster" | "bad-signature" | "stale-challenge" | "bad-request" | "removed" | "rate-limited"; created?: boolean; usage?: MeshUsage; devices?: string[]; id?: string; /** Only with r "removed", only to the removed device: true when the message's PAYLOAD is a JSON MeshRemovalChain, the signed add and remove statements up to and including the one that removed it (signatures checkable with keys the device already holds). In the payload because a header is capped at 8 KiB. */ removal?: true }
  | { op: "version-refused"; min: number; max: number }
  | { op: "stored"; id?: string; g: string; seq: number; fill: MeshFill }
  | { op: "duplicate"; id?: string; g: string; n: number }
  | { op: "over-limit"; id?: string; why: "frame" | "group" | "set" | "groups" | "rate" | "writer" | "files"; fill?: MeshFill }
  | { op: "refused"; id?: string; reason: string }
  | { op: "frame"; id?: string; g: string; seq: number; w?: string | null }                               // + payload; w = the writer, stamped by the relay from its authenticated connection
  | { op: "frames-end"; id?: string; g: string; more: boolean; last?: number; empty?: boolean; had?: number }   // had: how far the relay has heard this device received
  | { op: "gap"; id?: string; g: string; through: number }
  | { op: "released"; g: string; throughSeq: number }
  | { op: "presence-result"; id?: string; devices: string[] }
  | { op: "presence-change"; device: string; state: "on" | "off" }
  | { op: "pass"; from: string; g: string }                                                                // + payload
  | { op: "roster-changed"; change: "added" | "removed"; dev: string }
  // Doorbell: a frame was stored for this set. Numbered (the stored seq) so a device can tell a stale bell from a new one; no body, no size.
  | { op: "doorbell"; g: string; seq: number }
  | { op: "meet-opened"; id?: string; m: string; ticket: string; ttlMs: number }
  | { op: "meet-joined"; id?: string; role: "host" | "guest"; gen: number; peer: boolean }
  | { op: "meet-peer"; state: "on" | "off"; gen: number }
  | { op: "meet-relay"; from: "host" | "guest"; gen: number; n: number }                                   // + payload
  | { op: "meet-ended"; why: string }
  | { op: "ok"; id?: string }
  | { op: "holding-changed"; on: boolean; by: string }
  | { op: "error"; id?: string; reason: string };

// ---- Framing: [u32 big-endian header length][header JSON][payload bytes] ----
const enc = new TextEncoder();
const dec = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });

export function packMessage(header: object, payload?: ArrayBuffer | Uint8Array | null): ArrayBuffer {
  const hb = enc.encode(JSON.stringify(header));
  const pl = payload ? (payload instanceof Uint8Array ? payload : new Uint8Array(payload)) : null;
  const out = new Uint8Array(4 + hb.length + (pl ? pl.length : 0));
  new DataView(out.buffer).setUint32(0, hb.length);
  out.set(hb, 4);
  if (pl) out.set(pl, 4 + hb.length);
  return out.buffer;
}

export type Unpacked =
  | { ok: true; header: Record<string, unknown>; op: string; payload: Uint8Array }
  | { ok: false; reason: string };

/** Never throws: hostile input must come back as `ok:false`, not as an exception. */
export function unpackMessage(buf: ArrayBuffer): Unpacked {
  if (buf.byteLength < 5) return { ok: false, reason: "short" };
  const n = new DataView(buf).getUint32(0);
  if (n === 0 || n > MAX_HEADER_BYTES || 4 + n > buf.byteLength) return { ok: false, reason: "bad-header-length" };
  let header: unknown;
  try { header = JSON.parse(dec.decode(new Uint8Array(buf, 4, n))); } catch { return { ok: false, reason: "bad-json" }; }
  if (!header || typeof header !== "object" || Array.isArray(header)) return { ok: false, reason: "header-not-object" };
  const h = header as Record<string, unknown>;
  if (typeof h.op !== "string" || h.op.length === 0 || h.op.length > 32) return { ok: false, reason: "bad-op" };
  return { ok: true, header: h, op: h.op, payload: new Uint8Array(buf, 4 + n) };
}
