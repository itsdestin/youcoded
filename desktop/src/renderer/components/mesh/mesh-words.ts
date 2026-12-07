// Every word the Devices screens show, in one place (all of it DRAFT wording, to be confirmed by Destin screen by screen:
// design.md section 2 "final wording is confirmed when each screen is reviewed").
//
// WHY one file: the owner reviews wording, not code. Keeping the strings together means one list to read and edit, and no
// screen invents a sentence about a failure's cause: `failureWords` turns each NAMED reason the engine reports into exactly what
// is known (docs/error-message-standards.md: never invent an error cause).
import type { MeshFailure, MeshHoldings } from '../../../shared/mesh-devices-types';
import { deviceNoun } from '../../platform';

/** "Windows computer", "Mac computer"... from the roster's platform word. Unknown words are shown as they are (never guessed). */
export function kindLabel(platform: string): string {
  switch (platform) {
    case 'win32': return 'Windows computer';
    case 'darwin': return 'Mac computer';
    case 'linux': return 'Linux computer';
    case 'android': return 'Android device';
    case 'ios': return 'iPhone or iPad';
    default: return platform || 'Device';
  }
}

/** "2 days ago". Never rounds up to a bigger unit than has fully passed. */
export function agoText(ms: number, now: number): string {
  const m = Math.max(0, Math.floor((now - ms) / 60_000));
  if (m < 1) return 'just now';
  if (m < 60) return m === 1 ? '1 minute ago' : `${m} minutes ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return h === 1 ? '1 hour ago' : `${h} hours ago`;
  const d = Math.floor(h / 24);
  if (d < 14) return d === 1 ? '1 day ago' : `${d} days ago`;
  const w = Math.floor(d / 7);
  return w < 9 ? `${w} weeks ago` : `${Math.floor(d / 30)} months ago`;
}

/** "212 chats, 4 projects". `projects` null = this device cannot say yet (then only the chats are named). */
export function holdingsText(h: MeshHoldings | null): string {
  if (!h) return 'not counted yet';
  const chats = h.chats === 1 ? '1 chat' : `${h.chats} chats`;
  if (h.projects === null) return chats;
  return `${chats}, ${h.projects === 1 ? '1 project' : `${h.projects} projects`}`;
}

/** "Phone, Laptop and Tablet" (no "this device"). */
function joinNames(names: string[]): string {
  return names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

export const W = {
  rowTitle: 'Devices',
  rowNone: 'Not paired with other devices yet',
  rowOnly: 'This device only',
  rowSome: (others: number) => (others === 1 ? 'This device and 1 other' : `This device and ${others} others`),

  listTitle: 'Devices',
  thisDevice: 'This device',
  // Destin, devices built-screens deck, R-2, 2026-12-07: the group is called "Paired devices".
  otherDevices: 'Paired devices',
  online: 'Online',
  offline: 'Offline',
  lastOn: (ago: string) => `Last on ${ago}`,
  alwaysOn: 'Always on',
  notFinished: 'Not finished joining',
  addedBy: (name: string) => `Added by ${name}`,
  addDevice: 'Add a device',
  joinOther: 'Join another set of devices',
  remove: 'Remove',
  listUnpaired: 'This device is not paired with any other yet. Pair it with a device you already use.',
  listJoin: 'Join your devices',

  addTitle: 'Add a device',
  addHow: 'On the new device, open YouCoded, go to Settings, then Devices, then Join. Scan this code.',
  addTypeLabel: 'Or type this code on the new device',
  // Destin, devices built-screens deck, R-3, 2026-12-07: a code that runs out is replaced on its own, so the one quiet line says when the code changes (no "stopped working" state).
  addExpires: (minutes: number) => (minutes <= 1 ? 'A new code appears in under a minute.' : `A new code appears in ${minutes} minutes.`),
  addRenewing: 'a new code',
  addOpening: 'Making a code',

  joinTitle: 'Join your devices',
  joinHow: 'On a device you already use, open Settings, then Devices, then Add a device. Point this camera at the code.',
  joinTypeInstead: 'Type a code instead',
  joinTypeTitle: 'Type the code',
  joinTypeHow: 'The code is on your other device, under Add a device.',
  joinCodeLabel: 'Code',
  joinCodePlaceholder: 'XXXX-XXXX-XXXX-XXXX-XXX',
  joinButton: 'Join',
  joinWaitingCamera: 'Opening the camera',

  askTitle: 'Add this device?',
  askAfterName: ' wants to join your devices. Check that it shows this number.',
  askAdd: 'Add this device',
  cancel: 'Cancel',
  waitTitle: 'Join your devices',
  waitBody: 'Check that the other device shows this number.',
  waitUnder: 'Waiting for the other device to say yes.',
  connecting: 'Connecting to the other device',
  finishing: 'Finishing',
  waitAgree: (name: string) => `Waiting for ${name} to agree.`,

  // B-5, owner note: clearer about what happens on combining, still short.
  combineTitle: 'Combine your devices?',
  combineIntro: 'Both sides already hold chats and projects. Combining puts them together. Nothing is deleted.',
  combineThis: 'This device',
  combineOthers: 'Other devices',
  // Destin, devices built-screens deck, R-6, 2026-12-07: the lines under the two groups ("A chat on both shows once...", "Together: ...") are gone.
  combineYes: 'Combine everything',

  // C-7, owner note: tighter
  removeTitle: (name: string) => `Remove ${name}?`,
  removeBody: (name: string) => `${name} stops getting new chats. Chats it hosts move to your other devices.`,
  removeKeeps: () => 'It keeps what it has and can be added again. Anything it had not sent is lost unless you add it again.',
  // C-8, owner notes: nothing ticked; one line of reason
  addedTitle: (name: string) => `${name} also added these devices`,
  addedReason: (name: string) => `If ${name} was lost or stolen, check these are yours. Tick any to remove them too.`,
  removeOne: (name: string) => `Remove ${name}`,
  removeMany: (n: number) => `Remove ${n} devices`,
  removing: 'Removing',
  removePending: 'The removal is saved here and will reach your other devices when this device is back online.',
  partialRemoved: (removed: string[], notRemoved: string[]) => `${joinNames(removed)} ${removed.length === 1 ? 'was' : 'were'} removed.${notRemoved.length ? ` ${joinNames(notRemoved)} ${notRemoved.length === 1 ? 'was' : 'were'} not removed.` : ''}`,

  // C-9
  // WHY the name moved into the sentence under the title: the longer title was cut off at phone width ("Tablet has not been on for 34 da…").
  staleTitle: (_name: string, days: number) => `Not on for ${days} days`,
  staleBody: (name: string, days: number) => `${name} has not been on for ${days} days. Remove it from your devices?`,
  staleUnder: 'Nothing is removed unless you say yes.',
  staleRemove: (name: string) => `Remove ${name}`,
  staleKeep: 'Keep it',

  // "Laptop was added by Phone." / "Laptop and Tablet were removed by Phone." The floating notice that tells a person about a change they did not make on this device (draft wording; the owner edits it).
  noticeAdded: (names: string[], by: string) => `${joinNames(names)} ${names.length === 1 ? 'was' : 'were'} added by ${by}.`,
  noticeRemoved: (names: string[], by: string) => `${joinNames(names)} ${names.length === 1 ? 'was' : 'were'} removed by ${by}.`,

  // (when the device that removed it is not one this device knows, there is no name to give and the sentence stops at "devices")
  noticeRemovedHere: (by: string) => (by ? `This device was removed from your devices by ${by}.` : 'This device was removed from your devices.'),

  loading: 'devices',
  tryAgain: 'Try again',
  back: 'Back',
  done: 'Done',
  joinedNote: 'This device joined your devices.',
  addedNote: (name: string) => `${name} was added.`,
} as const;

/**
 * How a device is named on any chat surface (the status-bar chip and the Resume rows; approved mockups chats-2 L-1, watching-2 T-2): this device reads "This computer" /
 * "This phone"; another device reads its name, with "(offline)" beside it when it is off.
 */
export function deviceLabel(d: { name: string; isThis: boolean; offline: boolean }): string {
  if (d.isThis) return `This ${deviceNoun()}`;
  return d.offline ? watchWords.chipOffline(d.name) : d.name;
}

/** What a chat that runs on another device says in the band above the message box and in the status bar (Destin, watching deck W-1..W-9). Draft wording: one short everyday line each. */
export const watchWords = {
  chipOffline: (name: string) => `${name} (offline)`,
  offline: (name: string) => `${name} is offline.`,
  notSent: (name: string) => `Not sent. ${name} went offline.`,
  notConfirmed: (name: string) => `${name} did not confirm it got your message.`,
  stillConnecting: (name: string) => `Not sent. Still connecting to ${name}.`,
  updateNeeded: 'Update YouCoded to keep using this chat.',
  closed: (name: string) => `${name} no longer has this chat open.`,
  connecting: (name: string) => `Connecting to ${name}…`,
  continueHere: 'Continue here',
  continuing: 'Continuing here…',
  continued: 'Now continuing on this device.',
  otherDevice: 'Another device',
} as const;

/** A named reason as words. `message` for a specific, accurate sentence; `general` for the reasons that name no cause the engine knows. */
export function failureWords(f: MeshFailure): { message: string } | { general: true } {
  switch (f.reason) {
    case 'off': return { message: 'Devices is not switched on.' };
    case 'not-in-set': return { message: 'This device is not part of a set of devices yet.' };
    case 'relay-not-ready': return { message: 'This device is offline right now, so it cannot make a code.' };
    case 'joining-another': return { message: 'This device is joining another set, so it cannot add a device at the same time.' };
    case 'hosting-invite': return { message: 'This device is showing a code. Close it before joining another device.' };
    case 'removed-device': return { message: 'The other devices removed this device earlier, so they cannot add it back this way.' };
    case 'bad-code': return { message: 'That is not a full code. It is 19 letters and digits.' };
    case 'wrong-code': return { message: 'The other device did not accept that code. Check it and try again.' };
    case 'code-closed': return { message: 'The other device closed that code. Make a new one there.' };
    case 'busy': return { message: 'The other device is busy with another pairing. Try again in a moment.' };
    case 'declined': return { message: 'The other device did not add this device.' };
    case 'declined-here': return { message: 'You cancelled. Nothing was added.' };
    case 'meeting-ended': return { message: 'The other device ended the pairing before it finished.' };
    case 'cannot-reach': return { message: 'This device could not connect to start pairing.' };
    case 'too-many-devices': return { message: 'Together these would be more devices than one set can hold. Remove some first.' };
    case 'device-known': return { message: 'One of those devices is already in your set.' };
    case 'same-set': return { message: 'These devices are already together.' };
    case 'set-receiving': return { message: 'This set is busy adding a device. Try again in a moment.' };
    case 'set-leaving': return { message: 'Those devices are moving to another set. Try again later.' };
    case 'refused-other': return { message: 'The other device could not combine these two sets.' };
    case 'question-changed': return { message: 'The question changed while you were looking. Check the new one.' };
    case 'not-an-active-device': return { message: 'That device is no longer in your list.' };
    case 'not-in-preview': return { message: 'Those devices are not the ones that were shown. Nothing was removed. Open Remove again.' };
    case 'device-is-on': return { message: 'That device is on now, so it was not removed.' };
    case 'not-stale-now': return { message: 'That device is no longer past 30 days, so nothing was removed.' };
    case 'chat-checking': return { message: 'Your devices are still comparing their copies of this chat. Try again in a moment.' };
    case 'chat-unreachable': return { message: 'This chat is only on devices that are off right now.' };
    case 'chat-too-big': return { message: 'This chat is too big to bring to this device.' };
    case 'chat-not-found': return { message: 'This device has no copy of this chat to continue.' };
    case 'chat-arriving': return { message: 'The chat is still arriving here. Try again in a moment.' };
    case 'already-here': return { message: 'This device already runs this chat.' };
    case 'removal-pending': return { message: W.removePending };
    default: return { general: true };
  }
}
