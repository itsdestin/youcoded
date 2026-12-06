// mesh-devices-types.ts — what the Devices screens ask of the Mesh engine and what they get back (the `mesh:*` channels,
// main/ipc/mesh.ts, window.claude.mesh).
//
// WHY a file of its own: backend-contract.ts is at its line budget; like office-channel-types.ts, ChannelTypes extends
// MeshChannelTypes so a row is still found by name through ChannelTypes.
// WHY plain data and no wording: the screens own every word (they decide what "closed" is called to a person); this file only
// carries facts and named reasons. A failure is always a NAMED reason (MeshFailure), never a made-up sentence, so a screen can say
// exactly what is known and nothing more (docs/error-message-standards.md: never invent an error cause).
//
// WHY one `mesh:state` that every screen polls and a handful of verbs: the engine's pairing is a conversation between two
// devices that moves on its own (a number appears, a question arrives); polling one snapshot keeps every screen honest about
// what the engine says NOW, with no second copy of the pairing stages in the screens.

/** One device of this person's set, as a row shows it. */
export interface MeshDeviceRow {
  /** The device id (hex), what the verbs below take. */
  id: string;
  name: string;
  /** The roster's platform word ('win32', 'darwin', 'linux', 'android', ...); the screen turns it into "Windows computer". */
  platform: string;
  /** This device. */
  isThis: boolean;
  /** Connected right now (relay or same wifi). Always false for this device (it is not "online" to itself). */
  online: boolean;
  /** When this device last heard it (ms since 1970), or null when it never has. */
  lastSeenMs: number | null;
  /** Name of the device that added it, or null for the first device of a set. */
  addedBy: string | null;
  /** Added by this person but not finished joining (never signed anything yet). */
  pending: boolean;
  /** A super-host: a device left on at home that holds everything. */
  alwaysOn: boolean;
}

/** A reason something did not work. `reason` is a fixed word from the engine or the screen's own check; `detail` is a number or a device name when one belongs to it. */
export interface MeshFailure {
  reason:
    | 'off'               // the Mesh switch is off (nothing ran)
    | 'not-in-set'        // this device is not in a set yet
    | 'relay-not-ready'   // the relay is not connected right now
    | 'joining-another'   // this device is joining another set and cannot also take a join in
    | 'hosting-invite'    // this device has an open invitation and cannot also join
    | 'removed-device'    // this device was removed from its own set
    | 'bad-code'          // the typed code is not 19 letters and digits
    | 'wrong-code'        // the other device did not accept the code ('rejected')
    | 'code-closed'       // the other device closed it ('closed': used up, timed out or too many wrong tries)
    | 'busy'              // the other device is busy with other pairings
    | 'declined'          // the other device's person said no
    | 'declined-here'     // this device's person said no
    | 'meeting-ended'     // the other device ended the pairing before it finished
    | 'cannot-reach'      // the relay could not be reached to start
    | 'too-many-devices'  // the sets together would exceed the most one set can hold
    | 'device-known' | 'same-set' | 'set-receiving' | 'set-leaving' | 'refused-other'
    | 'needs-unlock'      // adding, removing or combining needs this device's unlock first
    | 'unlock-refused'    // the system's own prompt was cancelled or failed: nothing happened
    | 'unlock-unavailable' // this device may have a lock but the app could not ask it: nothing happened
    | 'unlock-busy'       // a system prompt is already open
    | 'question-changed' // the question on the screen is no longer the engine's current one
    | 'confirm-in-app'    // not an error: the system says this device has no lock, so the app's own "Confirm it is you" screen comes next
    | 'not-an-active-device'
    | 'not-in-preview'    // the devices to remove are not the ones the preview listed for that device
    | 'device-is-on'      // the 30-day offer's device is connected now, so nothing was removed
    | 'not-stale-now'     // the 30-day offer no longer holds when checked again
    | 'removal-pending'   // the removal is recorded here but the relay has not confirmed it yet
    | 'error';            // anything else: the engine reported it (never a guessed cause)
  detail?: string | number;
}

export interface MeshHoldings { chats: number; projects: number | null }

/** The device already in the set, while a new device is being added (this device shows the code). */
export interface MeshHosting {
  /** `waiting` = the code is showing; `asking` = a device typed it and its number is up (Add this device?); `waiting-agree` = two sets joining, the other person has the choice now; `added` / `declined` = over; `closed` = the code ran out. */
  stage: 'waiting' | 'asking' | 'waiting-agree' | 'added' | 'declined' | 'closed';
  /** The code to show, 19 letters and digits in groups of four. */
  code: string;
  /** When the code stops working (ms since 1970). */
  expiresAtMs: number;
  /** Present while `asking` and after. */
  who?: { name: string; platform: string };
  /** The matching number both screens show. */
  number?: string;
  /** Two sets joining: the joining device's own set and what each side holds. Absent for a plain add. */
  combine?: { together: Array<{ name: string }>; theirs: MeshHoldings | null; mine: MeshHoldings | null };
}

/** This device while it joins another set (it typed or scanned a code). */
export interface MeshJoining {
  /** `connecting` = reaching the other device; `number` = the matching number is up, waiting for the other device's person; `combine` = both sides hold chats and this person is asked; `adding` = finishing; `done`; `failed`. */
  stage: 'connecting' | 'number' | 'combine' | 'adding' | 'done' | 'failed';
  number?: string;
  combine?: { together: Array<{ name: string }>; theirs: MeshHoldings | null; mine: MeshHoldings | null };
  failure?: MeshFailure;
}

/** The one-time offer to remove a device that has not been on for 30 days. */
export interface MeshStaleOffer { id: string; name: string; platform: string; days: number }

export interface MeshState {
  /** False when the Mesh switch is off: nothing else is filled in and nothing was done to answer. */
  on: boolean;
  /** This device is in a set (a set of one counts once the Mesh has made it). */
  inSet?: boolean;
  /** 'ready' when the relay is connected; anything else is the engine's own word ('none', 'connecting', ...). */
  relay?: string;
  devices?: MeshDeviceRow[];
  hosting?: MeshHosting | null;
  joining?: MeshJoining | null;
  /** How adding and removing are unlocked on this device. 'in-app' = YouCoded asks itself (no system lock is wired yet). `fresh` = confirmed in the last minute. */
  unlock?: { method: 'in-app'; fresh: boolean };
  stale?: MeshStaleOffer | null;
}

/** What an unlock is being asked for. The screen names what it was shown (the number, the devices, the code); the app checks it against the engine's own current question. */
export type MeshUnlockIntent =
  | { kind: 'add'; number: string }      // the matching number the person SAW; refused if the engine's question has since changed
  | { kind: 'remove'; devices: string[] }
  | { kind: 'combine'; number: string }  // as above, on the joining device
  | { kind: 'join'; code: string };      // joining another set with this code

export type MeshAck = { ok: true } | { ok: false; failure: MeshFailure };

export interface MeshRemovePreview {
  device: MeshDeviceRow;
  /** Active devices this one added (the "devices it added" list), oldest first. */
  added: MeshDeviceRow[];
}

/** `removed` = gone and confirmed here; `pending` = recorded here, not yet confirmed to the others; `notRemoved` = asked for and NOT removed (on a failure). */
export type MeshRemoveResult = { ok: true; removed: string[]; pending: string[] } | { ok: false; failure: MeshFailure; removed: string[]; pending: string[]; notRemoved: string[] };

export interface MeshChannelTypes {
  'mesh:state': { request: void; response: MeshState };
  'mesh:add-open': { request: void; response: MeshAck };
  'mesh:add-close': { request: void; response: MeshAck };
  'mesh:add-decide': { request: { approve: boolean }; response: MeshAck };
  'mesh:join': { request: { code: string }; response: MeshAck };
  'mesh:join-decide': { request: { approve: boolean }; response: MeshAck };
  'mesh:join-cancel': { request: void; response: MeshAck };
  'mesh:unlock': { request: { intent: MeshUnlockIntent; inApp?: boolean }; response: MeshAck };
  'mesh:remove-preview': { request: { device: string }; response: { ok: true; preview: MeshRemovePreview } | { ok: false; failure: MeshFailure } };
  'mesh:remove': { request: { devices: string[] }; response: MeshRemoveResult };
  'mesh:stale-answer': { request: { device: string; remove: boolean }; response: MeshAck | MeshRemoveResult };
}

/** window.claude.mesh. Optional on Window['claude']: a host with no Mesh channels (an old phone shim) simply has none and the Devices row never shows. */
export interface MeshBridge {
  state(): Promise<MeshState>;
  addOpen(): Promise<MeshAck>;
  addClose(): Promise<MeshAck>;
  addDecide(approve: boolean): Promise<MeshAck>;
  join(code: string): Promise<MeshAck>;
  joinDecide(approve: boolean): Promise<MeshAck>;
  joinCancel(): Promise<MeshAck>;
  /** Ask this device to prove the person is here (the system's own prompt, run by the app, not by the screen). `inApp` = the app's own Confirm was pressed; it only counts on a device with no lock. */
  unlock(intent: MeshUnlockIntent, inApp?: boolean): Promise<MeshAck>;
  removePreview(device: string): Promise<MeshChannelTypes['mesh:remove-preview']['response']>;
  remove(devices: string[]): Promise<MeshRemoveResult>;
  staleAnswer(device: string, remove: boolean): Promise<MeshAck | MeshRemoveResult>;
}
