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

import type { MeshChatKind } from './mesh-chat-kind';
import type { MeshUploadRequest, MeshUploadResult, MeshWatchCallResult } from './mesh-watch-types';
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
  /** A newer YouCoded added this device in a way this one cannot act on: listed, not hidden, until this device is updated. */
  updateNeeded?: true;
  /** A super-host: a device left on at home that holds everything. */
  alwaysOn: boolean;
  /** Super-host phase 1 (screens only; the engine fills these in phase 2, until then they are absent and the screens show nothing new).
   *  `superHost` = this device holds the role (the one device that keeps a full copy and stays on). */
  superHost?: boolean;
  /** How long (ms) a device has been unreachable, or null while it is reachable. Only read for the super-host: the warning box shows at one hour. */
  unreachableMs?: number | null;
  /** This device can hold the role (a computer: yes; a phone: no). Read on This device's row only. */
  canBeSuperHost?: boolean;
  /** How this device is reached right now: `direct` = a live same-wifi link, `relay` = connected through the relay, `offline` = neither. Absent for this device. No `keeper` value: whether a frame went through the always-on device is decided per frame, so there is no per-device state to show. */
  path?: 'direct' | 'relay' | 'offline';
}

/** A reason something did not work. `reason` is a fixed word from the engine or the screen's own check; `detail` is a number or a device name when one belongs to it. */
export interface MeshFailure {
  reason:
    | 'off'               // the Mesh switch is off (nothing ran)
    | 'not-in-set'        // this device is not in a set yet
    | 'relay-not-ready'   // the relay is not connected right now
    | 'joining-another'   // this device is joining another set and cannot also take a join in
    | 'hosting-invite'    // this device has an open invitation and cannot also join
    | 'removed-device'    // the other group removed this device's key earlier (a device that is turned away or knows it was removed simply joins as a new member)
    | 'bad-code'          // the typed code is not 19 letters and digits
    | 'wrong-code'        // the other device did not accept the code ('rejected')
    | 'cancelled'         // the person closed the question they were asked; nothing is said
    | 'code-closed'       // the other device closed it ('closed': used up, timed out or too many wrong tries)
    | 'busy'              // the other device is busy with other pairings
    | 'declined'          // the other device's person said no
    | 'server-full'       // the chat is only on a device that is off, and our server has no room to have held it
    | 'no-room'           // the computer the chat would run on lacks the disk space; `detail`: bytes free there
    | 'declined-here'     // this device's person said no
    | 'meeting-ended'     // the other device ended the pairing before it finished
    | 'cannot-reach'      // the relay could not be reached to start
    | 'too-many-devices'  // the sets together would exceed the most one set can hold
    | 'same-set' | 'refused-other'
    | 'question-changed'  // the yes was for a question that is no longer the current one (another device came, or the number differs)
    | 'not-an-active-device'
    | 'not-in-preview'    // the devices to remove are not the ones the preview listed for that device
    | 'device-is-on'      // the 30-day offer's device is connected now, so nothing was removed
    | 'not-stale-now'     // the 30-day offer no longer holds when checked again
    | 'removal-pending'   // the removal is recorded here but the relay has not confirmed it yet
    | 'chat-checking'     // the chat cannot settle yet (the devices are still comparing their copies)
    | 'chat-unreachable'  // the chat's contents are only on devices that are off right now
    | 'chat-too-big'      // the chat is too big to fetch back to this device
    | 'chat-not-found'    // no such chat in this device's list (it was deleted, or never arrived)
    | 'device-offline'    // the device the chat was to move to is not connected right now
    | 'no-answer'         // the device did not answer in time (it may or may not have acted; the screen says only that)
    | 'project-missing'   // the chat's project folder is not on the device it was to move to
    | 'chat-moved-first'  // another of the person's devices took this chat first; `detail` names the device it runs on now
    | 'target-busy'       // the device is already taking over another chat
    | 'reply-running'     // a reply is still being written in the chat, so it cannot move yet
    | 'message-waiting'   // a message is still waiting to be sent in the chat, so it cannot move yet
    | 'model-missing'     // the other device does not have the chat's model
    | 'signed-out'        // the other device is not signed in for this chat
    | 'claude-missing'    // Claude Code is not installed on the device that would run it
    | 'agy-missing' | 'agy-signed-out' | 'agy-notice' // Antigravity is not installed, not signed in, or its notice is not accepted on the device that would run it
    | 'cannot-start'      // the other device cannot start this kind of chat by itself
    | 'update-needed'     // the two devices run versions that cannot do this together
    | 'already-here'      // this device already runs the chat
    | 'chat-arriving'     // the chat's lines are still arriving on this device, so it cannot be taken over yet
    | 'phone'              // a phone cannot be the super-host
    | 'no-secret-store'   // this computer keeps no real secret store, so it will not hold everything for the set
    | 'no-chat-store'     // the chat store is not running here
    | 'not-holder'        // only the super-host itself can stop being the super-host
    | 'name-empty' | 'name-too-long' // a rename that is blank or over 120 characters
    | 'error';            // anything else: the engine reported it (never a guessed cause)
  detail?: string | number;
  /** With `too-many-devices`: the limit of devices a set can EVER know was hit, so removing devices frees nothing. */
  forGood?: boolean;
  /** THIS device could not start the chat (every "that device" sentence would be false). */
  here?: boolean;
  /** With `here`: the chat whose give-back worked, so it runs where it did before and the window opens it there. */
  back?: string;
  /** With `here`: the chat that stayed on this device with nothing running; the screen offers to try again. */
  stayed?: string;
  /** `no-room`: the computer that lacks it, when that is not this one. */
  on?: string;
}

export interface MeshHoldings { chats: number; projects: number | null }

/** The device already in the set, while a new device is being added (this device shows the code). */
export interface MeshHosting {
  /** `waiting` = the code is showing; `asking` = a device typed it and its number is up (Add this device?); `waiting-agree` = two sets joining, the other person has the choice now; `added` / `declined` = over; `closed` = the code ran out; `ended` = the other device went away before it finished. */
  stage: 'waiting' | 'asking' | 'waiting-agree' | 'added' | 'declined' | 'closed' | 'ended';
  /** The code to show, 19 letters and digits in groups of four. */
  code: string;
  /** When the code stops working (ms since 1970). */
  expiresAtMs: number;
  /** Present while `asking` and after. */
  who?: { name: string; platform: string };
  /** The matching number both screens show. */
  number?: string;
  /** The pairing this question belongs to (present while `asking`). The yes carries it back with the number so main can tell it answers THIS question. */
  id?: string;
  /** Two sets joining: the joining device's own set and what each side holds. Absent for a plain add. */
  combine?: { together: Array<{ name: string }>; theirs: MeshHoldings | null; mine: MeshHoldings | null };
  /** Devices of this group that the joining group has removed: saying yes removes them here too. */
  willRemove?: Array<{ name: string; platform: string }>;
  /** Every device that ends up paired together if this is accepted (names). */
  network?: string[];
}

/** A device named in a fact; `name` is null when this device no longer knows it. */
export interface MeshDeviceRef { id: string; name: string | null }

/** This device while it joins another set (it typed or scanned a code). */
export interface MeshJoining {
  /** `connecting` = reaching the other device; `number` = the matching number is up, waiting for the other device's person; `confirm` = this person compares the number and says it matches; `combine` = the same, with both device lists shown; `adding` = finishing; `done`; `failed`. */
  stage: 'connecting' | 'number' | 'confirm' | 'combine' | 'adding' | 'done' | 'failed';
  number?: string;
  combine?: { together: Array<{ name: string }>; theirs: MeshHoldings | null; mine: MeshHoldings | null };
  network?: string[];
  /** The device showing the code. NOT SENT YET (the pairing offer does not say which of the other set's devices that is): the screen keeps the unnamed words without it. */
  hostName?: string;
  failure?: MeshFailure;
}

/** The one-time offer to remove a device that has not been on for 30 days. */
export interface MeshStaleOffer { id: string; name: string; platform: string; days: number }

export interface MeshState {
  /** False when the Mesh switch is off: nothing else is filled in and nothing was done to answer. */
  on: boolean;
  /** The switch is on but the engine could not start (`on` is true, nothing else is filled in). */
  startFailed?: boolean;
  /** A plain machine name for why the engine refused to start, when it is known (`crypto-unavailable`). Not shown on any screen today. */
  startFailedReason?: string;
  /** The program's own words for a start that failed, shortened and scrubbed. Goes into a bug report only; never a sentence on a screen. */
  startFailedDetail?: string;
  /** The switch is on but the move from GitHub sync to the Mesh is not happening, by name (`phase-unreadable`: neither runs; `last-sync-failed`: the final GitHub sync did not finish, so it stays on GitHub sync). A code for the screens, not a sentence. */
  switchBlocked?: 'phase-unreadable' | 'last-sync-failed';
  /** The one-way GitHub backup after the switch (absent while the device has no GitHub backup running). `lastOkMs` = the last upload that reached GitHub (null = none yet); `failures` = spaces whose last upload failed, each by a code (`github-auth`, `repository-public`, `backup-push-rejected`, `error`), never a sentence. A code for the screens. */
  backup?: { lastOkMs: number | null; failures: Array<{ spaceId: string; code: string }> };
  /** This phone lost its Mesh key (Android removed it) and must be paired again. Chats and projects on the phone are untouched. Clears when a pairing succeeds. */
  needsRepair?: boolean;
  /** Why this device, still listed, must be paired again: 'away' = this device itself was disconnected for longer than the relay keeps things (90 days) and has heard nobody since. */
  pairAgain?: 'away';
  /** A device-list change could not be applied and was set aside, or a received message keeps failing to save: the screen shows the general error. */
  listBroken?: true;
  /** "Enable cloud caching?": one value for all the person's devices. */
  cloudCaching?: boolean;
  /** "Keep specialists’ work from old chats": this computer's own choice. Absent on a phone. */
  keepOldChats?: boolean;
  /** Stored here for chats that only that switch keeps. Absent: nothing stored, or not measured yet. */
  keepOldChatsBytes?: number;
  /** This device is in a set (a set of one counts once the Mesh has made it). */
  inSet?: boolean;
  /** 'ready' when the relay is connected; anything else is the engine's own word ('none', 'connecting', ...). */
  relay?: string;
  /** Absent: known. Otherwise no screen may call another device off ('starting': the first moments, say nothing yet). */
  whoIsOn?: 'starting' | 'unknown';
  devices?: MeshDeviceRow[];
  hosting?: MeshHosting | null;
  joining?: MeshJoining | null;
  stale?: MeshStaleOffer | null;
  // Facts about joined groups and super-hosts, for screens not drawn yet (data only, no wording).
  /** Which device brought this one into the group it is in now. */
  joinedBy?: MeshDeviceRef;
  /** Pair this device again: its group joined another one and this device was not included. The device named moved the group. */
  leftInOldSet?: MeshDeviceRef;
  /** Pair this device again: nothing has been heard from the other devices since this time, longer than the relay keeps messages. */
  othersSilentSince?: number;
  /** A device was removed after it had brought others into the group: the removed device, and the devices it listed that are still in. */
  removedInviters?: Array<{ by: MeshDeviceRef; listed: MeshDeviceRef[] }>;
  /** The super-host is still fetching chats or projects. Only meaningful while its row is online. */
  superHostCatchingUp?: true;
  /** The super-host will not come back after a restart (it says so to the whole set). */
  superHostRestartRefused?: true;
  /** Projects the super-host could not copy: why, and the device that has each. Read-only on other devices. */
  superHostWaiting?: Array<{ name: string; reason: MeshFetchFailure['reason']; from: string }>;
  /** This computer was the super-host and stopped because the device named is. */
  superHostStoodDown?: MeshDeviceRef;
  /** Set while a paired device's same-wifi connection is being refused only because its clock and this one differ by more than 2 minutes. `peer` = its device id, `peerName` its name when known, `seconds` = its clock minus this one's (negative: it is behind). Cleared when a connection to it works, or after 10 minutes without another refusal. Absent otherwise. A clock more than about 15 minutes off cannot be told from a stranger, so it is not reported. */
  clockSkew?: { peer: string; peerName: string | null; seconds: number; own?: boolean };
  /** The same-wifi setting, so a screen needs no second call. */
  direct?: MeshDirectSetting;
}

/** "Restore deleted files": files removed by another device, held on this one, grouped by project. `id` is opaque (give it to restore). `removedMs` is the day it was removed (start of the day, UTC). */
export type MeshTrashListResult = { ok: true; projects: Array<{ project: string; name: string; files: Array<{ id: string; path: string; removedMs: number; size: number }> }> } | { ok: false; failure: MeshFailure };
/** `restored[].keptAs` equals `path` unless a file was already there, in which case the restored one has a "(from <device>, <date>)" name. `failed` ids stay held. */
export type MeshTrashRestoreResult = { ok: true; restored: Array<{ id: string; path: string; keptAs: string }>; failed: string[] } | { ok: false; failure: MeshFailure };

/** The same-wifi setting. `enabled` = the person's choice (on unless turned off); `available` = this build can run the same-wifi path at all (false while it is behind the test-mode fence: the choice is then only saved). Both false when the Mesh is off. */
export interface MeshDirectSetting { enabled: boolean; available: boolean; /** Windows and macOS only: true until the person has answered the network-access window once; the setting reads as on but nothing listens yet. Absent otherwise (always absent on Linux and Android). */ needsAsk?: true }

/** Something that happened to the person's devices that this device did not do (`removed-here` = THIS device was removed, by `by`): "{names} was added/removed by {by}". Devices that came in together from one device (joining two sets) are ONE notice. `keys` is what acknowledging names once it has been shown. */
export interface MeshNotice { keys: string[]; kind: 'added' | 'removed' | 'removed-here' | 'followed'; names: string[]; by: string }

export type MeshAck = { ok: true } | { ok: false; failure: MeshFailure };

/** Another copy of a chat that was continued differently. `version` is the stored copy's id (hex), as the reader's `copy` takes it. */
export interface MeshSecondVersion { version: string; deviceName?: string; updatedMs?: number }

/**
 * One chat as the Resume list needs it (owner decks chats / chats-2 / chats-3): which device runs it, whether that device is on, and whether the chat's
 * contents are readable on THIS device. Plain facts; the list owns every word.
 * `contents`: `here` = readable on this device; `arriving` = still being copied here from a device that is on; `away` = not here and no device that has it is on.
 * `bytesTotal` is null when it cannot be told yet; otherwise it is the held bytes scaled by the lines the other device says it has (the other device
 * reports lines, never bytes, so this one number is an estimate: the bar itself is exact by lines).
 */
/** A message typed on this device for a chat that left it before the message went. */
export interface MeshUnsentRow { id: string; /** what the row shows */ content: string; /** what would be sent */ text: string; attachments: string[]; timestamp: number; uncertain?: true }
interface MeshResumeVersionRequest { chatId: string; version: string }
/** `model` / `binding`: picked because this device lacks the chat's own. */
interface MeshResumePickRequest extends MeshResumeVersionRequest { model?: string; binding?: { providerId: string; modelId: string } }
export interface MeshUnsentRequest { version: string; /** forget this one */ drop?: string }

/** Why a chat takes no message here (MeshService.sendHeld). `closed` = not on its way anywhere. WHY a type: every switch over `why` must name each one. */
export type SendHold = { why: 'moving'; to: string } | { why: 'closed' } | { why: 'update' };
export interface MeshChatFact {
  /** This chat's newest lines, written on this computer, have not left it yet. */
  notSentYet?: true;
  /** Lines of this chat that this device knows about and does not have. Absent: none known. */
  behindBy?: number;
  /** The device that runs the chat has stopped bringing this device's copy up to date (its file was rewritten too many times). No screen shows it yet: the words are not decided. */
  syncStopped?: true;
  /** The chat holds something a newer YouCoded wrote; this device shows it but does not act on it until updated. Absent otherwise. */
  updateNeeded?: true;
  /** The chat also has a second, outdated copy (continued differently on another device). `version` says which copy to read. NOT SENT by the engine yet. */
  secondVersions?: MeshSecondVersion[];
  /** This device was to run the chat and its program did not start. `version` names the copy a watch tab of it shows; `from` can take it back. */
  startFailed?: { version: string; detail: string; signedOut?: true; missing?: MissingToStart; from?: { id: string; name: string } };
  /** `claude-code:<id>`, `native:<id>` or `antigravity:<id>`. */
  chatId: string;
  /** The id the app lists the chat under (the part after the colon). */
  sessionId: string;
  title: string | null;
  /** True when the title is a person's rename: it then replaces a name saved on this device (the newest human rename wins everywhere). */
  titleIsRename?: boolean;
  /** A reply or notice nobody has read on any device. */
  unread?: { kind: 'reply' | 'note' | 'failure'; label?: string; at: number };
  /** The device running the chat is showing red. */
  waits?: 'needs-you' | 'error';
  cwd: string | null;
  /** The person's note on the chat. Absent: none. */
  note?: string;
  lastUsedMs: number | null;
  /** When the newest message was written (its own recorded time), not when it reached this device. Absent until a copy of the chat has one. */
  lastMessageMs?: number | null;
  model: string | null;
  runtime: MeshChatKind;
  /** The device the chat runs on (hex id) and its name. */
  device: string;
  deviceName: string;
  isThisDevice: boolean;
  deviceOnline: boolean;
  /** No device may simply resume the chat, only "Continue here": the device it ran on was removed, or two devices' presses are not yet settled. Absent otherwise. */
  needsContinue?: 'removed' | 'unsettled';
  contents: 'here' | 'arriving' | 'away';
  bytesHere: number;
  bytesTotal: number | null;
  /** `away` only: the name of a device that has the chat (it is off). */
  heldOn: string | null;
  /** The id of THIS device's own file for the chat when that differs from `sessionId` (the chat was taken over onto this device and its transcript placed beside an older file under a fresh name). The Resume list shows ONE row for the chat, on that file. */
  placedAs?: string;
  /** The ids of OLDER files this device placed for the chat (each move places a fresh file; the chat lives on `placedAs` now). The Resume list hides them while the chat has a row, so a moved chat is one row. */
  leftovers?: string[];
  /** Conversation ids of older files of this chat that are on this device and cannot be read: they keep their own row. No screen says so yet: the words are not decided. */
  unreadable?: string[];
  /** This device runs the chat and has NO transcript file for it (checked by the service, never by reading folders on the list's path). Absent otherwise. */
  noFileHere?: true;
  /** Pin and complete as the chat's own record says (it may run on another device, whose list is the one that holds them). Absent = never set. */
  flags?: { priority?: boolean; complete?: boolean; [tag: `tag:${string}`]: boolean };
  /** True while the chat's running version is talk-only (its project is on another device; the control log says so). Absent otherwise. No screen reads it yet. */
  talkOnly?: true;
  /** Set by the Resume list's merge: false when this device has no transcript file for the chat, so there is nothing to read in the list's preview. Absent in the raw facts. */
  transcriptHere?: boolean;
  /** Nothing said in it yet (a chat just started from another device). Listed only while its device is on and it has not ended (`over`). */
  empty?: true;
  over?: true;
}

/** Opening a chat that runs on another device that is on: the chat is shown in this window (the app then selects it). */
export type MeshOpenChatResult = { ok: true; sessionId: string } | { ok: false; reason: string };
/**
 * "Continue here": make this device run a chat another device runs. ONE request for both callers: the Resume list names the chat (`chatId`), the chat view's strip
 * names the version it is watching (`version`, hex). `sessionId` on success is the id to resume the chat under on this device (a fresh one when its file was
 * placed beside an older one). A failure is always a NAMED reason (MeshFailure).
 */
export type MeshContinueRequest = { chatId?: string; version?: string; /** as MeshMoveRequest.press */ press?: string;
  /** "Talk here; files stay there": the chat may continue on this device although its project folder is not here (no files, no commands; the assistant is told). Without it, a missing project is refused as `project-missing`. */
  talkOnly?: boolean;
  /** with `talkOnly`: start the chat WITHOUT its project files even though the project is here (puts a chat back as it was after the person said no to Claude's folder question, or the project could not be opened). */
  restricted?: boolean;
  /** Asked AFTER the window resumed the chat, with the session id the answer named: did it come up? If it exited at once the chat is given back and the answer is `cannot-start`. Nothing else happens. */
  startedSession?: string;
  /** A built-in chat whose own model this device lacks: the one the person picked here. */
  binding?: { providerId: string; modelId: string };
  /** The same for a Claude Code chat: the picked model's short name. */
  model?: string };
/** Where and how the app resumes a chat that is this device's now: the same four things the Resume list's own rows carry. Absent when the chat names no project folder. */
export interface MeshResumeTarget { projectSlug: string; projectPath: string; provider: 'claude' | 'native' | 'antigravity'; model: string | null; /** Built-in chats: the chat's own model on this device. Absent = this device lacks it, the window asks. */ binding?: { providerId: string; modelId: string } }
export type MeshContinueResult = { ok: true; sessionId: string; resume?: MeshResumeTarget; /** The engine already started the chat here (talk-only): the window must NOT resume it again. */ started?: true } | { ok: false; failure: MeshFailure };

/**
 * A new chat that runs on another device that is on. That device decides and checks everything itself; the asking device only picks from what it was told.
 */
interface MeshNewChatKind {
  kind: 'claude-code' | 'native' | 'antigravity';
  /** Why that device cannot start this kind (signed out, not installed, notice not accepted), or null when it can. */
  refusal: 'signed-out' | 'claude-missing' | 'agy-missing' | 'agy-signed-out' | 'agy-notice' | null;
}
/** What the other device can start a chat with, right now. */
export interface MeshNewChatOffer {
  /** Its own saved project folders that exist. "No folder" is always possible besides these (`project: null`). */
  projects: Array<{ path: string; name: string }>;
  kinds: MeshNewChatKind[];
  /** Its own Skip permissions switch: the form offers the switch only when true. */
  skipAllowed?: boolean;
  /** Claude Code model aliases. */
  claudeModels: string[];
  /** The built-in assistant's models, from that device's own providers. */
  nativeModels: MeshModelOffer;
  /** Antigravity's model families there (`id` is what `model` takes). */
  agyModels: Array<{ id: string; label: string }>;
  /** That device's last effort level and Fast mode: what a Claude Code chat started there gets when neither is named. */
  defaults: { effort: string; fast: boolean };
}
type MeshNewChatMode = 'normal' | 'auto-accept' | 'plan' | 'auto' | 'bypass' | 'ask' | 'auto-edit' | 'full-auto';
export interface MeshNewChatWish {
  kind: 'claude-code' | 'native' | 'antigravity';
  /** A `projects[].path` of the offer, or null for "No folder". */
  project: string | null;
  /** Claude Code: a model alias (null: its default). Antigravity: an `agyModels` id (null: its default). Assistant: the model id, with `provider`. */
  model: string | null;
  provider: string | null;
  /** Assistant only. */
  preset: string | null;
  /** Claude Code only. Null: that device's last choice. */
  effort: 'low' | 'medium' | 'high' | 'max' | 'auto' | null;
  fast: boolean | null;
  /** Claude Code: normal | auto-accept | plan | auto | bypass (skip permissions). Assistant: ask | auto-edit | full-auto. Null: that device's own default. */
  mode: MeshNewChatMode | null;
}
/** `request`: made once per filled-in form and sent again by "Try again": the other device never starts two chats for one request. */
interface MeshNewChatStartRequest { device: string; request: string; wish: MeshNewChatWish }
export type MeshNewChatFailure =
  | 'off' | 'not-in-set' | 'device-offline' | 'no-answer' | 'busy' | 'bad-request' | 'project-missing' | 'model-missing' | 'signed-out' | 'claude-missing'
  | 'agy-missing' | 'agy-signed-out' | 'agy-notice' | 'cannot-start' | 'unknown-result' | 'not-available' | 'update-needed';
export type MeshNewChatOfferResult = { ok: true; offer: MeshNewChatOffer } | { ok: false; reason: MeshNewChatFailure };
/** `sessionId` absent: it started, and its tab appears in this window by itself in a moment. */
export type MeshNewChatStartResult = { ok: true; sessionId?: string; chatId: string } | { ok: false; reason: MeshNewChatFailure; detail?: string };

/**
 * "Run it there" (watching deck 2, T-3..T-5). `to` is the device id (hex) the chat should run on; the chat is named by `chatId` or by the `version` the window watches.
 * `moveFacts` asks what is TRUE about this move right now (only what the app can know); `moveChat` does it. The window ends its own copy of the chat and opens the other device's.
 */
/** Names the chat one of the three ways a move does. */
export type MeshCancelRequest = { chatId?: string; version?: string; sessionId?: string; /** the press being cancelled */ press?: string; /** cancel nothing, only say whether the hand-over is written */ look?: boolean };
export type MeshCancelResult = MeshAck & { handedOver?: boolean };
export type MeshMoveRequest = { /** One press of the button: its tries share it, and a Cancel names it. */ press?: string; /** Only for `moveChat`: the other device runs it without the project's files. */ talk?: boolean; chatId?: string; version?: string; /** The app's own id of a chat this window shows (local or watched), when it knows no chat id. */ sessionId?: string; to: string;
  /** Only for `moveChat`: a Claude Code model alias the person picked because the other device lacks the chat's own model; the other device starts the chat on it. */ model?: string;
  /** Only for `moveChat`: an assistant chat's model, picked from the other device's own list (`targetModels`). */ binding?: { providerId: string; modelId: string } };
/** What the other device offers for an assistant chat whose model it lacks: its own providers and models, in the model picker's shape. */
export interface MeshModelOffer { providers: Array<{ id: string; label: string; type: string; ready: true }>; catalog: Array<{ id: string; providerId: string; label: string }> }
export interface MeshMoveFacts {
  chatId: string;
  /** Name of the device the chat would move to. */
  targetName: string;
  /** True when the chat runs on this device now (the person is moving it away), false when it runs on another device. */
  chatIsHere: boolean;
  /** The chat has a project folder, and it is NOT shared with other devices (so files it changed stay where they are). false when shared or when the chat has no project. */
  projectNotShared: boolean;
  /** The other device said it cannot take the chat, by named reason; null = it could, or it did not answer (nothing is claimed then). */
  targetRefuses: MeshFailure['reason'] | null;
  /** Set with `model-missing` for an assistant chat moving away: the other device's models, to pick from before anything moves. */
  targetModels?: MeshModelOffer;
  /** A reply is being written for the chat on the device that runs it (that device said so: it is the authority). */
  replyRunning: boolean;
  /** Which kind of chat this is: 'native' (the assistant's own providers) or 'claude-code'. The model picker offered when the other device lacks the chat's model works for Claude Code chats only (see MoveChat.tsx). */
  runtime: MeshChatKind;
}
export type MeshMoveFactsResult = { ok: true; facts: MeshMoveFacts } | { ok: false; failure: MeshFailure };
export type MeshMoveResult = { ok: true; chatId: string } | { ok: false; failure: MeshFailure };

/**
 * "Copy this chat's project to this device" (engine only today; the screens come later). Window-only: a visiting browser or phone is refused, like the rest of the Mesh channels.
 * `fetchProjectFacts` is the confirmation's facts (what is missing, what stays behind and why, the room needed against the room free, where it would go); `fetchProject` turns on sync for the project
 * here and fetches it first, answering a job id at once; progress, done and failed arrive as `MeshFetchEvent`s. Every failure is a NAMED reason; the ones with numbers carry them.
 */
type MeshFetchReason =
  | 'off' | 'chat-not-found' | 'already-here' | 'no-folder' | 'holder-offline' | 'no-holder' | 'copies-differ' | 'destination-exists' | 'holder-cannot-share' | 'inside-another-project' | 'holder-no-space' | 'not-enough-space' | 'too-large' | 'cannot-write' | 'busy'
  | 'cut' | 'verify-failed' | 'refused-unsafe' | 'cancelled' | 'unsafe-files' | 'secret-in-history' | 'no-project' | 'not-shared' | 'git-missing' | 'error';
export interface MeshFetchFailure { reason: MeshFetchReason; /** the other device's name, when the reason is about it (added by the window-facing layer from the chat's own facts) */ holderName?: string | null; /** with `holder-cannot-share`: which kind of location the other device would not share (a closed list from the engine; logged, not yet worded per kind) */ why?: string; needBytes?: number; freeBytes?: number; bytes?: number; maxBytes?: number }
/**
 * "Sync problems" (owner deck project-copy-3 Q-1, "a quiet mark under the project, and a list"): what each synced project's engine says needs a person. `reason` is a code (never a sentence), `path` the file when there is one,
 * `at` when it was noted. Memory only on the engine side: a restart forgets it and the engine notes it again if it is still true.
 */
/** `device` (first 8 hex digits of another device's id) is set for entries about a device and is never a file name. */
interface MeshSyncAttention { reason: string; path?: string; device?: string; /** `windows-name`: the name suggested instead; `capitals-name`: the other spelling; `capitals-rename`: the new name */ to?: string; at: number }
/** `chatIds`: the chats that belong to this project (exact chat ids, as `MeshChatFact.chatId`), so a row from another device can be marked by id and never by name. */
export interface MeshSyncProblemProject { project: string; name: string; folder: string; items: MeshSyncAttention[]; chatIds: string[] }
/** `canResetup`: the engine can re-create sync for a project from its files as they are (the "Set up sync again" button shows only then). */
export type MeshSyncProblemsResult = { ok: true; projects: MeshSyncProblemProject[]; canResetup: boolean } | { ok: false; failure: { reason: string } };
/** `notOnDevice` = chats GitHub holds that this device did not have before; `keptAsVersion` = chats where a copy on GitHub differed and was kept beside the device's own. `complete` false = some chat could not be taken in yet (run again). */
type MeshRestoreFromGithubResult = { ok: true; notOnDevice: number; keptAsVersion: number; complete: boolean } | { ok: false; failure: { reason: 'off' | 'not-paired' | 'no-github' | 'not-available' | 'failed' } };
type MeshBackupNowResult = { ok: true } | { ok: false; failure: { reason: 'off' | 'sign-in' | 'private-check' | 'network' | 'failed' } };
export type MeshBackupProvider = 'github' | 'drive' | 'icloud';
export type MeshRestoreFromBackupResult = MeshRestoreFromGithubResult | { ok: false; failure: { reason: 'not-available' } };
export type MeshRenameNamesResult = { ok: true; renamed: number; left: string[] } | { ok: false; failure: { reason: 'off' | 'error' } };
/** "Locate folder" for a synced project whose folder is gone. `unrelated` = the folder is not known to be this project: ask before joining it. */
export type MeshLocateResult = { ok: true; folder: string } | { ok: false; reason: 'other-project' | 'unrelated' | 'empty' | 'failed' | 'off' };
export type MeshResetupResult = { ok: true } | { ok: false; failure: { reason: string } };
export interface MeshFetchFacts {
  /** a folder is already where the copy would go: ask "Is this the same project?" */ existing?: boolean;
  /** the chat these facts are about (the window may have named it only by a watched version) */
  chat: string;
  /** the device that has the project (hex id) and its name */
  holder: string; holderName: string | null;
  /** every device that is on and has the project */
  holderNames?: string[];
  /** the project's stable id, its name and where it would go on this device (the same place relative to the home folder as on the other device) */
  project: string; name: string; destination: string;
  files: number; bytes: number; historyBytes: number;
  /** what stays behind: never-sync = a secrets file, generated = a generated or huge folder, over-cap = a file over the size limit. `staysTotal` counts all; `staysCut` = the search ended early */
  stays: Array<{ path: string; why: 'never-sync' | 'generated' | 'over-cap' }>; staysTotal: number; staysCut: boolean;
  needBytes: number; freeBytes: number; enough: boolean;
  /** the sizes are an estimate (the project is not shared on the other device yet): too little room then only means "may not fit", and the copy is not refused on it */
  approx: boolean;
}
/** A project another device keeps in step that is not on this one. `chatId` goes to the chat-copy calls; `bytes` is null until a device has said. */
export interface MeshOtherProject { chatId: string; name: string; devices: Array<{ name: string; online: boolean }>; bytes: number | null; available: boolean; /** when a device that has it last used it (ms); null = not known */ usedAt?: number | null; /** the numbers on that device's own row; absent from an older app */ files?: number; more?: true; chats?: number; /** this device cannot hold project files (the iPhone): named only, nothing to turn on */ filesNotHere?: true; /** the folder on THIS device this project was synced at, now gone: the list shows one row for both */ here?: string }
export type MeshFetchFactsResult = { ok: true; facts: MeshFetchFacts } | { ok: false; failure: MeshFetchFailure };
export type MeshFetchStartResult = { ok: true; job: string; /** only for `status` */ event?: MeshFetchEvent } | { ok: false; failure: MeshFetchFailure };
/** WHY `chat` on every event and `waiting` with the other device's name (project-copy screens): a window that was closed and reopened, or an app that restarted and carried the copy on by itself, can only show the strip for the right chat if the event names it. */
export type MeshFetchEvent =
  | { type: 'progress'; job: string; chat: string | null; phase: 'preparing' | 'downloading' | 'checking' | 'placing' | 'waiting'; bytesDone: number; bytesTotal: number; holderName?: string | null; queued?: true }
  | { type: 'done'; job: string; chat: string | null; folder: string; syncing: boolean; held: string[] }
  | { type: 'failed'; job: string; chat: string | null; failure: MeshFetchFailure };

export interface MeshRemovePreview {
  device: MeshDeviceRow;
  /** Active devices this one added (the "devices it added" list), oldest first. */
  added: MeshDeviceRow[];
}

/** `removed` = gone and confirmed here; `pending` = recorded here, not yet confirmed to the others; `notRemoved` = asked for and NOT removed (on a failure). */
export type MeshRemoveResult = { ok: true; removed: string[]; pending: string[] } | { ok: false; failure: MeshFailure; removed: string[]; pending: string[]; notRemoved: string[] };

/** A large file that is not (wholly) on this device. `not-here` can be asked for; `downloading` (waiting its turn is the same, at the `done` it has); `cant-now` (no device that has it is on, or it stopped part-way: it continues by itself); `no-room` (`need` bytes more). With `hasOld` an older version is here and still opens. */
export interface MeshProjectFile {
  path: string; size: number; state: 'not-here' | 'downloading' | 'cant-now' | 'no-room'; done: number; hasOld: boolean; need?: number;
  /** With `cant-now`: the one other device, when it is off. Absent when the reason is not known to be that. */
  from?: string;
  /** With `no-room`: free space on this device. */
  free?: number;
}
/** `root` is the synced project holding the folder asked about (it may be the folder itself); rows are paths inside it. */
/** This device's synced copy of a watched chat's folder, and the asked paths that have a place in it. `ok:false`: the project is not synced here. */
export type MeshWatchedFilesResult = { ok: true; folder: string; files: Array<{ path: string; here: string; missing?: true }> } | { ok: false };
export type MeshProjectFilesResult = { ok: true; root: string; files: MeshProjectFile[] } | { ok: false; failure: { reason: 'off' | 'not-synced' | 'error' } };

export interface MeshChannelTypes {
  'mesh:state': { request: void; response: MeshState };
  'mesh:add-open': { request: void; response: MeshAck };
  'mesh:add-close': { request: void; response: MeshAck };
  'mesh:add-decide': { request: { approve: boolean; id?: string; number?: string }; response: MeshAck };
  'mesh:join': { request: { code: string }; response: MeshAck };
  'mesh:join-decide': { request: { approve: boolean; number?: string }; response: MeshAck };
  'mesh:join-cancel': { request: void; response: MeshAck };
  'mesh:remove-preview': { request: { device: string }; response: { ok: true; preview: MeshRemovePreview } | { ok: false; failure: MeshFailure } };
  'mesh:remove': { request: { devices: string[] }; response: MeshRemoveResult };
  'mesh:stale-answer': { request: { device: string; remove: boolean }; response: MeshAck | MeshRemoveResult };
  'mesh:notices': { request: void; response: MeshNotice[] };
  'mesh:notices-ack': { request: { keys: string[] }; response: MeshAck };
  'mesh:chats': { request: { chatId?: string } | void; response: MeshChatFact[] };
  'mesh:visit-record': { request: { chatId: string }; response: Pick<MeshChatFact, 'chatId' | 'startFailed'> | null };
  'mesh:visit-try-again': { request: { chatId: string }; response: MeshContinueResult };
  'mesh:visit-started': { request: { chatId: string }; response: MeshContinueResult };
  'mesh:visit-send-back': { request: { chatId: string }; response: MeshMoveResult };
  'mesh:open-chat': { request: { chatId: string; look?: boolean }; response: MeshOpenChatResult };
  'mesh:cancel-open-chat': { request: { chatId: string }; response: MeshOpenChatResult };
  'mesh:continue-here': { request: MeshContinueRequest; response: MeshContinueResult };
  'mesh:unsent': { request: MeshUnsentRequest; response: MeshUnsentRow[] };
  'mesh:resume-second-version': { request: MeshResumePickRequest; response: MeshContinueResult };
  'mesh:delete-second-version': { request: MeshResumeVersionRequest; response: MeshAck };
  'mesh:move-facts': { request: MeshMoveRequest; response: MeshMoveFactsResult };
  'mesh:move-chat': { request: MeshMoveRequest; response: MeshMoveResult };
  'mesh:cancel-move': { request: MeshCancelRequest; response: MeshCancelResult };
  'mesh:new-chat-offer': { request: { device: string }; response: MeshNewChatOfferResult };
  'mesh:new-chat-start': { request: MeshNewChatStartRequest; response: MeshNewChatStartResult };
  'mesh:upload-attachment': { request: MeshUploadRequest; response: MeshUploadResult };
  'mesh:watch-terminal': { request: { sessionId: string; on: boolean; since: number | null; cols?: number }; response: import('./mesh-watch-types').MeshWatchTerminalResult };
  'mesh:watch-call': { request: { sessionId: string; name: string; payload?: unknown }; response: MeshWatchCallResult };
  'mesh:fetch-project-facts': { request: { chatId?: string; version?: string; to?: string }; response: MeshFetchFactsResult };
  'mesh:other-projects': { request: Record<string, never>; response: MeshOtherProject[] };
  'mesh:fetch-project-active': { request: Record<string, never>; response: { jobs: MeshFetchEvent[] } };
  'mesh:fetch-project': { request: { chatId: string; existing?: 'combine' | 'apart'; to?: string; status?: boolean; stop?: boolean }; response: MeshFetchStartResult };
  'mesh:fetch-project-cancel': { request: { job: string }; response: { ok: boolean } };
  'mesh:note-switched': { request: Record<string, never>; response: { ok: boolean } };
  'mesh:sync-problems': { request: Record<string, never>; response: MeshSyncProblemsResult };
  'mesh:resetup-project': { request: { project: string }; response: MeshResetupResult };
  'mesh:rename-for-windows': { request: { project: string; changes: Array<{ path: string; to: string }> }; response: MeshRenameNamesResult };
  'mesh:locate-project': { request: { project: string; folder: string; confirmed?: boolean }; response: MeshLocateResult };
  'mesh:restore-from-github': { request: Record<string, never>; response: MeshRestoreFromGithubResult };
  'mesh:backup-now': { request: Record<string, never>; response: MeshBackupNowResult };
  'mesh:project-files': { request: { folder: string }; response: MeshProjectFilesResult };
  'mesh:watched-files': { request: { chatId: string; paths: string[] }; response: MeshWatchedFilesResult };
  'mesh:project-file-get': { request: { folder: string; path: string }; response: { ok: boolean } };
  'mesh:project-file-stop': { request: { folder: string; path: string }; response: { ok: boolean } };
  'mesh:trash-list': { request: Record<string, never>; response: MeshTrashListResult };
  'mesh:trash-restore': { request: { ids: string[] }; response: MeshTrashRestoreResult };
  'mesh:trash-restore-all': { request: Record<string, never>; response: MeshTrashRestoreResult };
  'mesh:battery-exemption-status': { request: Record<string, never>; response: { available: boolean; on: boolean } };
  'mesh:battery-exemption-request': { request: Record<string, never>; response: { ok: boolean } };
  'mesh:battery-ask-shown': { request: Record<string, never>; response: { shown: boolean } };
  'mesh:battery-ask-shown-set': { request: { shown: boolean }; response: { ok: boolean } };
  'mesh:direct-get': { request: Record<string, never>; response: MeshDirectSetting };
  'mesh:direct-ask-shown': { request: Record<string, never>; response: { shown: boolean } };
  'mesh:direct-ask-shown-set': { request: { shown: boolean }; response: { shown: boolean } };
  'mesh:direct-set': { request: { enabled: boolean }; response: MeshDirectSetting };
  'mesh:set-cloud-caching': { request: { on: boolean }; response: MeshAck };
  'mesh:set-keep-old-chats': { request: { on: boolean }; response: MeshAck };
  'mesh:rename-device': { request: { name: string }; response: MeshAck };
  'mesh:make-super-host': { request: void; response: MeshAck };
  'mesh:remove-super-host': { request: void; response: MeshAck };
  'mesh:restore-from-backup': { request: { provider: MeshBackupProvider }; response: MeshRestoreFromBackupResult };
}

/** window.claude.mesh. Optional on Window['claude']: a host with no Mesh channels (an old phone shim) simply has none and the Devices row never shows. */
export interface MeshBridge {
  state(): Promise<MeshState>;
  addOpen(): Promise<MeshAck>;
  addClose(): Promise<MeshAck>;
  /** A yes names the question the person saw (its pairing id and matching number); a No needs nothing. */
  addDecide(approve: boolean, question?: { id: string; number: string }): Promise<MeshAck>;
  join(code: string): Promise<MeshAck>;
  /** A yes names the matching number of the combine question the person saw. */
  joinDecide(approve: boolean, number?: string): Promise<MeshAck>;
  joinCancel(): Promise<MeshAck>;
  removePreview(device: string): Promise<MeshChannelTypes['mesh:remove-preview']['response']>;
  remove(devices: string[]): Promise<MeshRemoveResult>;
  staleAnswer(device: string, remove: boolean): Promise<MeshAck | MeshRemoveResult>;
  /** What happened to the devices that this device did not do itself, not yet shown. */
  notices(): Promise<MeshNotice[]>;
  /** These have been shown to the person (their `keys`): they are not listed again. */
  ackNotices(keys: string[]): Promise<MeshAck>;
  /** Where each chat runs and whether it is here (the Resume list). Empty while the Mesh is off or this device has no second device. */
  /** Every chat; with `chatId`, only that one (much cheaper). */
  chats(chatId?: string): Promise<MeshChatFact[]>;
  visitRecord?(chatId: string): Promise<Pick<MeshChatFact, 'chatId' | 'startFailed'> | null>;
  visitTryAgain?(chatId: string): Promise<MeshContinueResult>;
  visitStarted?(chatId: string): Promise<MeshContinueResult>;
  visitSendBack?(chatId: string): Promise<MeshMoveResult>;
  /** Show a chat that runs on another device that is on, in this window. */
  /** `look`: the window shows the chat by itself (after a move), so a chat closed meanwhile is not started again. */
  openChat(chatId: string, look?: boolean): Promise<MeshOpenChatResult>;
  /** The person closed what they opened it from: an answer that comes later shows no tab. */
  cancelOpenChat?(chatId: string): Promise<MeshOpenChatResult>;
  /** "Continue here": make this device the chat's device and say which id to resume it under. The caller names the chat by `chatId` (the Resume list) or by the `version` it is watching (the chat view's strip). */
  continueHere(req: MeshContinueRequest): Promise<MeshContinueResult>;
  unsent(req: MeshUnsentRequest): Promise<MeshUnsentRow[]>;
  /** What is true about moving a chat to another device that is on (the confirmation popup lists exactly these). */
  moveFacts(req: MeshMoveRequest): Promise<MeshMoveFactsResult>;
  /** Ask another device that is on to take the chat over. The caller then ends its own copy and opens the chat there. */
  moveChat(req: MeshMoveRequest): Promise<MeshMoveResult>;
  /** The person pressed Cancel while a move or a "continue here" was still on its way. */
  cancelMove(req: MeshCancelRequest): Promise<MeshCancelResult>;
  /** What another device that is on can start a new chat with. Optional like the upload. */
  newChatOffer?(device: string): Promise<MeshNewChatOfferResult>;
  /** Start a new chat on another device and show it here, watched. */
  startChatOn?(req: MeshNewChatStartRequest): Promise<MeshNewChatStartResult>;
  /** Put a file or picture into a chat another device runs; answers the path on that device (Destin, watching deck W-13, 2026-12-07: full parity). Optional: a host without the Mesh has none. */
  uploadAttachment?(request: MeshUploadRequest): Promise<MeshUploadResult>;
  /** Destin, watching deck W-13: full parity. Ask the device running a watched chat for something only it knows (its plan menu, the models it can use). Optional like the upload. */
  watchTerminal?(req: { sessionId: string; on: boolean; since: number | null; cols?: number }): Promise<import('./mesh-watch-types').MeshWatchTerminalResult>;
  watchCall?(sessionId: string, name: string, payload?: unknown): Promise<MeshWatchCallResult>;
  /** Copy this chat's project to this device (see MeshFetchReason). Optional like the upload: a host without the Mesh has none. */
  /** `to`: asked of THAT device (the one a chat is about to move to), about copying the project onto it. */
  fetchProjectFacts?(req: { chatId?: string; version?: string; to?: string }): Promise<MeshFetchFactsResult>;
  /** Projects on the person's other devices that are not on this one. */
  otherProjects?(): Promise<MeshOtherProject[]>;
  /** The copies that are running or waiting, each as its latest event (so a window opened later shows them). */
  fetchProjectActive?(): Promise<{ jobs: MeshFetchEvent[] }>;
  /** `to`: the copy runs on that device; `status` asks how far it has got, `stop` stops it. */
  fetchProject?(req: { chatId: string; existing?: 'combine' | 'apart'; to?: string; status?: boolean; stop?: boolean }): Promise<MeshFetchStartResult>;
  cancelFetchProject?(req: { job: string }): Promise<{ ok: boolean }>;
  /** Say in the app log that a chat switched to its project's files. Carries nothing. */
  noteSwitched?(): Promise<{ ok: boolean }>;
  /** Projects whose sync needs a person, read on demand; and the push that says "ask again" (no payload). Optional like the rest of the project calls. */
  syncProblems?(): Promise<MeshSyncProblemsResult>;
  resetupProject?(req: { project: string }): Promise<MeshResetupResult>;
  /** Give files Windows cannot save the names shown; `left` are the ones not renamed. */
  renameForWindows?(req: { project: string; changes: Array<{ path: string; to: string }> }): Promise<MeshRenameNamesResult>;
  /** `project` is the row's `project:<id>`. */
  locateProject?(req: { project: string; folder: string; confirmed?: boolean }): Promise<MeshLocateResult>;
  /** One-time restore of chats from GitHub (the old `main` plus every backup branch) into this device's Mesh. Add-only; safe to run again. */
  restoreFromGithub?(): Promise<MeshRestoreFromGithubResult>;
  /** One-time restore of chats from the chosen backup (GitHub, Google Drive or iCloud: equals, one feature) into this device's Mesh. `not-available` when that provider's restore does not exist (yet) or cannot work on this device. */
  /** Run the push-only GitHub backup now for every project (the same push as the scheduled one; joins a run in flight). */
  backupNow?(): Promise<MeshBackupNowResult>;
  /** Phone only: is the app exempt from Android's background limits? `available` is false on a computer. After `batteryExemptionRequest` the screen asks again when the person comes back (no push). */
  batteryExemptionStatus?(): Promise<{ available: boolean; on: boolean }>;
  /** Open Android's own "allow background" question. `ok:false` = it could not be opened (the app was not on screen). */
  batteryExemptionRequest?(): Promise<{ ok: boolean }>;
  /** The one-time "asks once after pairing" memory, kept on this device. */
  batteryAskShown?(): Promise<{ shown: boolean }>;
  /** "Restore deleted files" (removed files held on this device; see MeshTrashListResult). */
  /** Large files of the synced project at `folder` that are not on this device (yet). A screen asks again while something is `downloading`; there is no push. */
  projectFiles?(req: { folder: string }): Promise<MeshProjectFilesResult>;
  watchedFiles?(req: { chatId: string; paths: string[] }): Promise<MeshWatchedFilesResult>;
  /** Fetch one, or stop fetching it. `ok:false`: it is not one that is waiting. */
  getProjectFile?(req: { folder: string; path: string }): Promise<{ ok: boolean }>;
  stopProjectFile?(req: { folder: string; path: string }): Promise<{ ok: boolean }>;
  trashList?(): Promise<MeshTrashListResult>;
  trashRestore?(ids: string[]): Promise<MeshTrashRestoreResult>;
  trashRestoreAll?(): Promise<MeshTrashRestoreResult>;
  setBatteryAskShown?(shown: boolean): Promise<{ ok: boolean }>;
  /** The same-wifi setting and whether this build can run it. */
  directGet?(): Promise<MeshDirectSetting>;
  /** Turn same-wifi on or off now (no restart); the choice is remembered. */
  directSet?(enabled: boolean): Promise<MeshDirectSetting>;
  setCloudCaching?(on: boolean): Promise<MeshAck>;
  setKeepOldChats?(on: boolean): Promise<MeshAck>;
  /** Make another version its own chat ("(version 2)") and take it off this chat's list. No channel yet: without it the button is not drawn. */
  resumeSecondVersion?(chatId: string, version: string, pick?: { model?: string; binding?: { providerId: string; modelId: string } }): Promise<MeshContinueResult>;
  /** Delete another version for good, on every device. No channel yet: without it the button is not drawn. */
  deleteSecondVersion?(chatId: string, version: string): Promise<MeshAck>;
  /** Super-host phase 1: stubs the screens call. The real channels (`mesh:rename-device`, `mesh:make-super-host`, `mesh:remove-super-host`) arrive in phase 2; optional so a build without them draws the screens and the buttons do nothing. */
  renameDevice?(name: string): Promise<MeshAck>;
  makeSuperHost?(): Promise<MeshAck>;
  removeSuperHost?(): Promise<MeshAck>;
  /** Has the person answered the network-access window (Windows and macOS)? */
  directAskShown?(): Promise<{ shown: boolean }>;
  /** Remember that the window was answered; same-wifi starts listening right away when it is on. */
  setDirectAskShown?(shown: boolean): Promise<{ shown: boolean }>;
  restoreFromBackup?(req: { provider: MeshBackupProvider }): Promise<MeshRestoreFromBackupResult>;
  onSyncProblemsChanged?(cb: () => void): () => void;
  /** Progress, done and failed of the copies this window started. Returns its unsubscribe. */
  onFetchProjectEvent?(cb: (e: MeshFetchEvent) => void): () => void;
  /** Called when there may be something new to show (a change arrived while the app was open). Returns its unsubscribe. A host that cannot push gives a do-nothing one. */
  onStateChanged(cb: (state: MeshState) => void): () => void;
  onNoticesChanged(cb: () => void): () => void;
  /** Settings from another device were written here: the rows (absent for a screen that is only poked). */
  onSettingsArrived?(cb: (rows?: string[] | null) => void): () => void;
}

/** What a start was missing that a button here can supply. */
export type MissingToStart = 'claude-missing' | 'agy-missing' | 'agy-signed-out';
