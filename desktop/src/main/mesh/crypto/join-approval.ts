// The host's SIGNED approval of a join of two device sets (security review of joining two sets, finding 1 and 2).
// Signed by the host device when ITS person says yes; it names exactly what the two people are shown: the set that survives, the set that is left behind, the
// joining device, the companions that will come along (the roster snapshot the joining device declared in its hello) and the host set's own devices.
// WHY it exists: a companion that is later told "your set moved" must be able to check, by itself, that a real host device approved exactly this list with
// this companion on it. (A device that makes up its own set can sign its own approval, so this alone does not prove the host is someone the owner trusts:
// that is what the companion's person is asked, with every device they have never seen named. It does prove the move is not a half-made story.)
import { LABEL, concat, ctEqual, utf8 } from './bytes';
import { asArray, asBytes, asMap, asUint, decode, encode, onlyKeys, type CborValue } from './cbor';
import { MeshCryptoError } from './errors';
import { deviceIdFor, signWith, verifySig, type DeviceIdentity } from './identity';

export interface JoinApproval {
  /** The set that survives (the host's). */
  hostSet: Buffer;
  /** The set that is left behind (the joining device's). */
  joinerSet: Buffer;
  /** The joining device. */
  joiner: Buffer;
  /** The joining set's other active devices, as declared in the hello and approved (sorted, hex-ordered by id bytes). */
  companions: Buffer[];
  /** The host set's active devices when the host's person said yes (sorted). */
  hostDevices: Buffer[];
  /** The approving host device. */
  signer: Buffer;
  at: number;
}
const sortIds = (ids: readonly Buffer[]): Buffer[] => [...ids].sort((a, b) => Buffer.compare(a, b));
const body = (a: JoinApproval): CborValue => ({ hostSet: a.hostSet, joinerSet: a.joinerSet, joiner: a.joiner, companions: sortIds(a.companions), hostDevices: sortIds(a.hostDevices), signer: a.signer, at: a.at });
const message = (a: JoinApproval): Buffer => concat(utf8(LABEL + 'join-approval\0'), encode(body(a)));

export function signApproval(host: DeviceIdentity, a: Omit<JoinApproval, 'signer'>): Buffer {
  const full: JoinApproval = { ...a, signer: host.deviceId };
  return encode({ ...(body(full) as { [k: string]: CborValue }), sig: signWith(host, message(full)) });
}

/** Parse the bytes; the signature is NOT checked here (verifyApproval does). Throws MeshCryptoError for a malformed one. */
export function parseApproval(bytes: Uint8Array): { approval: JoinApproval; sig: Buffer } {
  const m = asMap(decode(bytes), 'approval');
  onlyKeys(m, ['hostSet', 'joinerSet', 'joiner', 'companions', 'hostDevices', 'signer', 'at', 'sig'], 'approval');
  const ids = (v: unknown, what: string): Buffer[] => asArray(v, what, 64).map((x) => asBytes(x, what, 16));
  return {
    approval: { hostSet: asBytes(m.hostSet, 'hostSet', 32), joinerSet: asBytes(m.joinerSet, 'joinerSet', 32), joiner: asBytes(m.joiner, 'joiner', 16), companions: sortIds(ids(m.companions, 'companions')), hostDevices: sortIds(ids(m.hostDevices, 'hostDevices')), signer: asBytes(m.signer, 'signer', 16), at: asUint(m.at, 'at') },
    sig: asBytes(m.sig, 'sig', 64),
  };
}

/** True only if `bytes` parses and is signed by the key `signKey`, which must belong to the device it names as signer. Never throws. */
export function verifyApproval(bytes: Uint8Array, signKey: Uint8Array): JoinApproval | null {
  try {
    const { approval, sig } = parseApproval(bytes);
    if (!ctEqual(deviceIdFor(signKey), approval.signer)) return null;
    return verifySig(signKey, message(approval), sig) ? approval : null;
  } catch (e) {
    if (e instanceof MeshCryptoError) return null;
    throw e;
  }
}
