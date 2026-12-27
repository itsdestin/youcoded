// The roster's size limits, in ONE place inside crypto/ (this folder is compiled on its own, so it cannot import ../../../shared).
// MUST equal the same-named constants in src/shared/mesh-protocol.ts (the relay's copy lives in the Worker); tests/mesh/protocol-drift.test.ts
// fails if they ever differ. Change them there and here together: the owner may change MAX_SET_DEVICES (product decision, third review).
export const MAX_SET_DEVICES = 16;
// WHY 60: a removed or replaced device keeps its place for good, so this must be far past what a person reaches (it was 24). It stays under the 64 ids a
// generation statement can list, and 60 x 256 stays under the log's own line (roster.ts MAX_ROSTER_ENTRIES; tests/mesh/protocol-drift.test.ts).
export const MAX_KNOWN_KEYS = 60;
export const ROSTER_MAX_PER_SIGNER = 256;
