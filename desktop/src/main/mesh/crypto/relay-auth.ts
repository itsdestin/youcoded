// Relay challenge-response (T5 C9; design 5.6 item 1, threat model Y-3).
//
// Lets a device prove it belongs to a room's roster WITHOUT revealing any key: it only signs.
//   relay -> device : { aud: relay host, nonce: 32 random bytes }   (single use, valid 30 s)
//   device checks   : aud equals the host it actually DIALLED (else a malicious relay could
//                     forward another relay's challenge to harvest a signature), then signs
//   LABEL+"relay-auth\0" || canonical{ aud, room, nonce, dev }
//   relay checks    : nonce is its own, unused, fresh; `dev` is on `room`'s roster; signature valid.
// The room is named INSIDE the signed message and verified against that room's roster, never
// trusted (gap G16: a device can be in two sets during a join).
import { LABEL, concat, sha256, utf8, requireLen, type Bytes } from './bytes';
import { encode } from './cbor';
import { MeshCryptoError } from './errors';
import { signWith, type DeviceIdentity } from './identity';

export interface RelayChallenge {
  aud: string;
  nonce: Buffer;
}
export interface RelayAuthResponse {
  room: Buffer;
  nonce: Buffer;
  dev: Buffer;
  sig: Buffer;
}

export const relayAuthMessage = (aud: string, room: Bytes, nonce: Bytes, dev: Bytes): Buffer =>
  concat(utf8(LABEL + 'relay-auth\0'), encode({ aud, room, nonce, dev }));

/** Device side. Throws 'relay-mismatch' if the relay names a host other than the one dialled. */
export function answerRelayChallenge(id: DeviceIdentity, dialledHost: string, room: Bytes, ch: RelayChallenge): RelayAuthResponse {
  if (ch.aud !== dialledHost) throw new MeshCryptoError('relay-mismatch');
  requireLen(room, 32, 'room');
  requireLen(ch.nonce, 32, 'nonce');
  return { room: Buffer.from(room), nonce: Buffer.from(ch.nonce), dev: id.deviceId, sig: signWith(id, relayAuthMessage(ch.aud, room, ch.nonce, id.deviceId)) };
}

// ---- Signed roster statement for the relay (review finding 8). The Worker (wecoded-marketplace/worker/src/mesh/auth.ts rosterStatementMessage) builds the
// same bytes with its own tiny encoder; tests/mesh/mesh-roster-vectors.json (byte-identical to the Worker's copy, pinned by a
// drift test) holds known answers both sides must reproduce.
// WHY a statement and not the roster entry: an `add` entry carries the new device's NAME, which the relay must never see;
// the statement names the entry by its id and carries only public ids and keys.
export interface RosterStatement {
  // WHY 'rename' (review finding 1): the relay must be able to follow EVERY entry kind the app writes, or a device that has ever
  // renamed itself could not be vouched for. A rename statement names the signer as its own target and carries no name.
  kind: 'add' | 'remove' | 'rename';
  room: Bytes;
  signer: Bytes;
  target: Bytes;
  /** The added device's public signing key; null for a removal. */
  targetKey: Bytes | null;
  /** Id of the roster entry this statement is about. */
  entry: Bytes;
  /** The entry's own `seen` ids (its stated ancestry). */
  seen: Bytes[];
  at: number;
}
export const rosterStatementMessage = (s: RosterStatement): Buffer =>
  concat(utf8(LABEL + 'relay-roster\0'), encode({ kind: s.kind, room: s.room, signer: s.signer, target: s.target, targetKey: s.targetKey, entry: s.entry, seen: s.seen, at: s.at }));
export const signRosterStatement = (id: DeviceIdentity, s: Omit<RosterStatement, 'signer'>): { sig: Buffer; message: Buffer } => {
  const message = rosterStatementMessage({ ...s, signer: id.deviceId });
  return { sig: signWith(id, message), message };
};

/** The header of a set's FIRST device's connection: it is how the public relay lists a new set (Worker: src/mesh/create.ts). */
export const relayCreateHeader = (id: DeviceIdentity, dialledHost: string, room: string): string =>
  `${id.signKey.toString('hex')}.${signWith(id, utf8(`${LABEL}relay-create\0${dialledHost}\0${room}`)).toString('hex')}`;

/** Sent with every later connect request, before the challenge: it earns this device its own waiting place at the relay, nothing more. */
export const relayMemberHeader = (id: DeviceIdentity, dialledHost: string, room: string, at: number): string => {
  const dev = id.deviceId.toString('hex');
  return `${dev}.${at}.${signWith(id, utf8(`${LABEL}relay-member\0${dialledHost}\0${room}\0${dev}\0${at}`)).toString('hex')}`;
};

/** The relay's name for a pairing meeting point: SHA-256 of the typed code's random MEETING part ONLY (never the secret part). */
export const meetingIdFor = (meetingPart: Bytes): Buffer => sha256(utf8(LABEL + 'meet\0'), meetingPart);
