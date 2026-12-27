// relay-url.ts — where the app's relay is. WHY its own file and not shared/mesh-protocol.ts: that file is a byte-for-byte copy of the relay's
// own message file (tests/mesh/protocol-drift.test.ts), and the relay has no use for its own address.

/** The production relay's address. WHY undefined for now: no production relay exists yet. With the Mesh switch on and no address, the engine is in a clean state: a set of one works offline, pairing answers its existing "cannot reach" state, nothing throws. Only a rig (test mode) can supply another address. */
export const MESH_RELAY_URL: string | undefined = undefined;
