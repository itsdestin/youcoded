// Every word the Devices screens show, in one place (all of it DRAFT wording, to be confirmed by Destin screen by screen:
// design.md section 2 "final wording is confirmed when each screen is reviewed").
//
// WHY one file: the owner reviews wording, not code. Keeping the strings together means one list to read and edit, and no
// screen invents a sentence about a failure's cause: `failureWords` turns each NAMED reason the engine reports into exactly what
// is known (docs/error-message-standards.md: never invent an error cause).
import type { MeshFailure, MeshHoldings } from '../../../shared/mesh-devices-types';
import { deviceNoun } from '../../platform';
import { formatBytes } from '../../../shared/format-bytes';
import { reachNow } from './reach';
import { noRoomWords } from '../../utils/notice-words';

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

/** Does a side hold anything to combine? A side that was not counted at all (null) counts as "maybe", so nothing is ever claimed empty without being counted.
 *  WHY a project count of null does NOT count as "maybe" (two-computer test: the question still appeared with "0 chats" on both sides): the engine reports `projects: null` whenever it does not count projects (every real device), and the screen then names only the chats; so only the chats and a counted project number decide. */
const holdsAny = (h: MeshHoldings | null): boolean => !h || h.chats > 0 || (h.projects ?? 0) > 0;
/** True only when BOTH sides were counted and both are empty: then there is nothing to combine and the question is never asked. */
export function nothingToCombine(mine: MeshHoldings | null, theirs: MeshHoldings | null): boolean {
  return !!mine && !!theirs && !holdsAny(mine) && !holdsAny(theirs);
}

/** "Phone, Laptop and Tablet" (no "this device"). */
function joinNames(names: string[]): string {
  return names.length <= 1 ? (names[0] ?? '') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
}

export const W = {
  rowTitle: 'Devices',
  // DRAFT (the owner approves wording later): the engine could not start; its cause is not known, so none is named
  rowStartFailed: "Couldn't start",
  startFailedTitle: "Devices couldn't start",
  startFailedExplainer: 'Something stopped Devices from starting, and no reason came back. Reporting it sends the app\'s logs along.',
  rowNone: 'Not paired with other devices yet',
  rowOnly: 'This device only',
  rowSome: (others: number) => (others === 1 ? 'This device and 1 other' : `This device and ${others} others`),

  listTitle: 'Devices',
  thisDevice: 'This device',
  // Destin, devices built-screens deck, R-2, 2026-12-07: the group is called "Paired devices".
  otherDevices: 'Paired devices',
  // Destin, design-2 S-4: "Online" became "Connected"; then how: the engine's `path` says direct (same wifi) or through the relay. The two longer sentences are his words, DRAFT.
  online: 'Connected',
  direct: 'Direct local connection',
  viaRelay: 'Connected via YouCoded mesh relay',
  offline: 'Offline',
  lastOn: (ago: string) => `Last on ${ago}`,
  // Super-host (approved pictures cog-menu, confirm, warn, tag). DRAFT, wording pass later: rename window, first-time lines.
  superHostTag: 'Super-host',
  // DRAFT: the holder's own line while it is still fetching
  catchingUp: 'Catching up',
  cogLabel: 'This device settings',
  cogRename: 'Rename',
  cogMake: 'Make super-host',
  cogStop: 'Stop being super-host',
  renameTitle: 'Rename',
  renameLabel: 'Name',
  renameSave: 'Save',
  makeTitle: 'Make super-host?',
  makeMove: (holder: string) => `${holder} is the super-host now. This moves the role here. ${holder} stays paired and keeps its copy.`,
  // the first two lines of makeFirst say what the role can read and what passes through our server: shown whoever held it before
  privacyLines: 2,
  makeFirst: ['This device reads everything in your set.', 'Messages sent while you are away from home pass through our server.', 'This device keeps a full copy.'],
  notReachableSince: (when: string) => `Not reachable since ${when}`,
  holdingBox: 'Our server is holding your chats until the super-host is back. Check that it is on and online.',
  /** The same box with cloud caching off, when no server holds anything. */
  holdingCheck: 'Check that it is on and online.',
  notFinished: 'Not finished joining',
  addedBy: (name: string) => `Added by ${name}`,
  addDevice: 'Add a device',
  joinOther: 'Join another set of devices',
  // the fourth card of the first setup screen (title approved; the line is a draft)
  setupJoinLine: 'If you already use YouCoded.',
  remove: 'Remove',
  // DRAFT: what pairing lets the other devices do, on the page and behind its (i)
  trustLine: 'Paired devices can do everything on each other, including running commands.',
  aboutTitle: 'About Devices',
  aboutIntro: 'Devices you pair are fully trusted by each other.',
  aboutHeading: 'What a paired device can do',
  aboutBody: ['It can read your chats and files, type into chats on your other devices, and run commands there.', 'Only pair devices that are yours.'],
  // DRAFT: Linux without a password safe, the one start failure whose cause is known
  noSafeExplainer: 'This computer has no password safe to keep your device key in. Set one up (GNOME Keyring or KWallet), then restart YouCoded.',
  listJoin: 'Join an existing network',

  addTitle: 'Add a device',
  // Destin's words (simplification deck, round 10); the minutes are live.
  addHow: (minutes: number) => `Open YouCoded, then Settings > Devices > Join. Scan or type the code below. Codes reset in ${minutes}m.`,
  addRenewing: 'a new code',
  addOpening: 'Making a code',

  joinTitle: 'Join an existing network',
  joinHow: 'On a device you already use, open Settings > Devices > Add a device. Point this camera at the code.',
  joinTypeInstead: 'Type a code instead',
  joinTypeTitle: 'Type the code',
  joinTypeHow: 'The code is on your other device, under Settings > Devices > Add a device.',
  joinCodeLabel: 'Code',
  joinCodePlaceholder: 'XXXX-XXXX-XXXX-XXXX-XXX',
  joinButton: 'Join',
  joinWaitingCamera: 'Opening the camera',

  // Destin's words, mesh deck round 3 (the pairing screen on both devices)
  askTitle: 'Pair this device?',
  pairAsk: 'It should show this number:',
  pairNetwork: 'This will unify additional paired devices into a network consisting of:',
  askAdd: 'Pair',
  cancel: 'Cancel',
  connecting: 'Connecting to the other device',
  finishing: 'Finishing',
  waitFor: (name: string) => `Waiting for ${name}`,

  // B-5, owner note: clearer about what happens on combining, still short.
  combineTitle: 'Combine your devices?',
  combineThis: 'This device',
  combineOthers: 'Other devices',
  // Destin, devices built-screens deck, R-6, 2026-12-07: the lines under the two groups ("A chat on both shows once...", "Together: ...") are gone.
  combineYes: 'Combine everything',

  // C-7, owner note: tighter
  removeTitle: (name: string) => `Remove ${name}?`,
  removeBody: (name: string) => `${name} stops getting new chats. Chats that run on it move to your other devices.`,
  removeKeeps: () => 'Anything it had not sent is lost unless you add it again.',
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
  staleBody: () => 'Remove it from your devices?',
  staleRemove: (name: string) => `Remove ${name}`,
  staleKeep: 'Keep it',

  // "Laptop was added by Phone." / "Laptop and Tablet were removed by Phone." The floating notice that tells a person about a change they did not make on this device (draft wording; the owner edits it).
  noticeAdded: (names: string[], by: string) => `${joinNames(names)} ${names.length === 1 ? 'was' : 'were'} paired by ${by}.`,
  noticeRemoved: (names: string[], by: string) => `${joinNames(names)} ${names.length === 1 ? 'was' : 'were'} removed by ${by}.`,

  // (when the device that removed it is not one this device knows, there is no name to give and the sentence stops at "devices")
  noticeRemovedHere: (by: string) => (by ? `This device was removed from your devices by ${by}.` : 'This device was removed from your devices.'),

  loading: 'devices',
  tryAgain: 'Try again',
  // DRAFT: when the engine did not name the device that has the project
  anotherDevice: 'another device',
  dismiss: 'Dismiss',
  back: 'Back',
  done: 'Done',
  joinedNote: 'This device paired with your devices.',
  addedNote: (name: string) => `${name} was paired.`,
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
  // DRAFT: said only when the system itself reports no network (the first half of the pairing code's refusal, on its own).
  offlineHere: 'This device is offline right now.',
  // the popup before a chat of a device that is off is continued here: one sentence for the Resume list and the offline bar
  continueOffline: (name: string) => `Continuing here moves it to this device, and anything ${name} has not sent yet shows up as a second version.`,
  chipOffline: (name: string) => `${name} (offline)`,
  offline: (name: string) => `${name} is offline.`,
  behindOffline: (name: string, lines: number) => `${name} has ${lines} newer ${lines === 1 ? 'line' : 'lines'} and is offline`,
  notSent: (name: string) => `Not sent. ${name} went offline.`,
  notConfirmed: (name: string) => `${name} did not confirm it got your message.`,
  stillConnecting: (name: string) => `Not sent. Still connecting to ${name}.`,
  updateNeeded: 'Update YouCoded to keep using this chat.',
  update: 'Update',
  connecting: (name: string) => `Connecting to ${name}…`,
  continueHere: 'Continue here',
  // Approved verbatim (questions-13 S-12), the one sentence for a chat whose contents are only on a device that is off. WHY it says what is wrong and what will fix it, not that the chat "is on" the device.
  storedOffline: (name: string) => `This chat is stored on ${name}, which is offline. It will open when ${name} is on.`,
  otherDevice: 'Another device',
} as const;

/**
 * The offer shown when "Continue here" / "Move to this device" / Resume meets a chat whose project is not on this device (owner deck mesh-sync-talk-only-offer, 2026-12-10: the "one main button" layout).
 * Wording approved by the owner (project-copy-3 deck T-1, 2026-12-12): title "Continue on this device", main button "Continue without project files". He rejected earlier "talk here" / "talk only" wording anywhere the person can see it.
 */
export const talkOfferWords = {
  // `where` names the device the chat is going to; only the name differs between bringing a chat here and sending it away
  title: (where = 'this device') => `Continue on ${where}`,
  lead: (where = 'this device') => `The project for this chat is not on ${where}.`,
  main: 'Continue without project files',
  cancel: 'Cancel',
} as const;

/**
 * Copying the chat's project to this device (owner decks mesh-sync-project-copy and -2, 2026-12-10/11). Every sentence is the one on the approved slide, with his edits: the "you can keep chatting" line is gone, the finished
 * line is his own sentence. The card and button wording is his own (project-copy-3 T-2); every other sentence here was approved as written on that deck's wording page (T-3 to T-8). Still DRAFT: only the ones marked so below (sentences added since).
 */
export const copyWords = {
  second: 'Enable sync for this project',
  // P-3, approved: the reason lives only in the hover hint of the greyed button
  offHint: (deviceName: string) => `${deviceName} is off. Turn it on to copy the project.`,
  // DRAFT: the same hint when the app cannot say which device (no name is known)
  offHintUnnamed: 'The other device is off. Turn it on to copy the project.',
  // DRAFT: the hint for a reason the engine names that is not "off" (it stays general: only the engine's own named reasons have their own sentence below)
  unavailableHint: 'This project cannot be copied right now.',
  confirmTitle: 'Enable sync for this project?',
  // the owner's own words, in every state and direction
  missing: (project: string, holders: readonly string[], where = 'this device') => `Files for “${project}” are stored only on ${holders.length > 1 ? `${holders.slice(0, -1).join(', ')} and ${holders[holders.length - 1]}` : holders[0]}. Enable sync to access project files on ${where}.`,
  after: 'After downloading, changes to the project’s files will automatically sync across your devices. Sensitive files like passwords and keys, and rebuildable files like installed packages, are not transferred between devices.',
  go: 'Enable sync and download',
  // DRAFT (Q-89), the owner has not decided it
  notOnIphone: 'Project files aren’t on iPhone yet',
  // the app's existing sentence (git-on-demand.ts GIT_MISSING_MESSAGE)
  gitMissing: 'Git is not installed on this computer. Install Git, then try again.',
  cancel: 'Cancel',
  // the size block: the engine's own numbers
  needed: (size: string) => `About ${size} needed`,
  free: (size: string, where = 'this device') => `${size} free on ${where}`,
  // the strip above the message box (V-1, Q-2 "two", Q-3 "two")
  copying: 'Copying the project',
  waiting: (deviceName: string) => `Waiting for ${deviceName}`,
  // DRAFT, the owner has not decided it
  stillMissing: (names: string[]) => (names.length === 1 ? `${names[0]} gets the latest changes when it’s back on.` : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]} get the latest changes when they’re back on.`),
  // DRAFT, the owner has not decided these
  notSynced: {
    unreadable: (name: string) => `“${name}” can’t be read on this device yet. Close it if it’s open; it carries on by itself.`,
    unwritable: (name: string) => `“${name}” can’t be updated on this device yet. Close it if it’s open; it carries on by itself.`,
    blocked: (name: string) => `“${name}” can’t be saved on this device yet. It carries on by itself.`,
    missing: (name: string) => `“${name}” isn’t on this device yet. It carries on by itself.`,
    link: (name: string) => `“${name}” is a shortcut, so it isn’t synced.`,
    repository: (name: string) => `“${name}” is its own Git project, so it isn’t synced.`,
  },
  notSyncedMore: (n: number) => (n === 1 ? '1 more file or folder isn’t syncing.' : `${n} more files or folders aren’t syncing.`),
  waitingDetail: (deviceName: string) => `${deviceName} is off. This carries on by itself when it is back on.`,
  // DRAFT: a copy that is queued behind another one, or picked up again after the app restarted (no device is named yet)
  queued: 'Waiting for its turn',
  stop: 'Stop',
  // S-4, the owner's own sentence, all on one line, no loading bar
  done: (projectName: string) => `${projectName} sync is complete. The assistant may now access this project's files.`,
  // S-5
  stopped: (deviceName: string) => `Copy stopped. Nothing was kept. The project is still on ${deviceName}.`,
  noSpace: (free?: number) => noRoomWords(free),
  // DRAFT: two folders there that this computer would take for one
  folderNames: (holder: string) => `Two folders there clash. Rename one on ${holder}.`,
  // DRAFT sentences for engine reasons the slides did not draw; each is true of exactly the reason it is shown for
  heldAfter: 'Some files that change how your assistant or editor works were not copied.',
  holderOff: (deviceName: string) => `${deviceName} turned off before the copy could start. Nothing was copied.`,
  // DRAFT: the other device will not share this project's location (U8)
  cannotShare: "The other device will not share this project's location, so it cannot be copied. Nothing was copied.",
  // DRAFT: the chat is no longer in the list of chats (U8)
  chatGone: 'This chat is no longer in your list of chats. Nothing was copied.',
  alreadyThere: 'A project with this name is already on this device. Nothing was copied and nothing was changed.',
  // the restricted chat was reopened as it was, with the unsent text
  switchFailed: "The project is here, but the chat could not switch to using its files. The chat is open as before.",
  // DRAFT: the switch failed and the chat could not be reopened either; the unsent text is saved
  switchLost: "The project is here, but the chat could not switch to using its files and could not be reopened. Open it again from the Resume list. Your unsent message is saved.",
  // DRAFT: a native chat is not switched by itself
  manualDetail: 'To use its files, open this chat again from the Resume list.',
  tryAgain: 'Try again',
  // DRAFT: when the engine did not name the device that has the project
  anotherDevice: 'another device',
  dismiss: 'Dismiss',
} as const;

/**
 * Sync problems (owner deck project-copy-3 Q-1, picked "a quiet mark under the project, and a list"). Every sentence is a DRAFT for the owner's wording pass except the drawn ones (title, mark,
 * update not arrived, stopped + button), which are the drawing's own. One plain sentence per reason code; a code the app does not know gets the general line, never an invented cause.
 */
export const problemWords = {
  title: 'Sync problems',
  mark: 'Sync problem',
  setUp: 'Set up sync again',
  close: 'Close',
  // DRAFT: the small confirmation before sync is set up again (Q-5: asked behind a small confirm)
  confirmTitle: 'Set up sync again?',
  confirmBody: (name: string) => `Sync will be set up again for ${name} from its files as they are on this device.`,
  // DRAFT: when setting it up again did not work
  setUpFailed: "Couldn't set up sync again.",
  neverArrived: 'An update from another device has not arrived yet. It will carry on by itself.',
  // the drawing's own sentence when the device's name is known (the hex id is never shown)
  neverArrivedFrom: (name: string) => `An update from ${name} has not arrived yet. It will carry on by itself.`,
  // DRAFT: a repair of the project's history could not run right now (usually the disk is full); nothing was changed
  repairPostponed: 'Sync for this project needs a repair that could not run right now, often because the disk is full. Nothing was changed, and it will be tried again later.',
  stopped: 'Sync stopped for this project and cannot start by itself.',
  // DRAFT, one per reason
  rootMissing: "This project's location is missing on this device. Sync carries on by itself when it is back.",
  rootUnreadable: "This project's location cannot be read right now. Sync carries on by itself when it can.",
  rootEmpty: "This project's location is empty, so nothing was synced. This keeps your other devices' files safe.",
  rootOther: "A different project is at this project's location now, so this one isn't syncing.",
  refused: 'Another device keeps refusing updates for this project. Sync for it has stopped.',
  keptChanging: 'A file kept changing, so it was not synced yet. It will be tried again by itself.',
  // DRAFT: the engine rebuilt a damaged history by itself; it clears itself
  historyRebuilt: 'Sync for this project had a problem and was repaired. It is catching up with your other devices by itself.',
  // DRAFT: a file another device deleted could not be moved to the trash, so it stayed
  trashFailed: 'A file deleted on another device could not be moved to the trash, so it was left in place here.',
  windowsName: (name: string, to: string) => `Windows can’t save “${name}”. Rename it to “${to}” to sync it there.`,
  // his picture (Q-79); "Rename" for one file
  windowsNames: (n: number) => `Windows can’t save ${n} files.`,
  // DRAFT
  capitalsName: (a: string, b: string) => `Windows and Mac can’t keep both “${a}” and “${b}”.`,
  // DRAFT: the device that cannot hold both folders
  capitalsFolders: (a: string, b: string) => `Not syncing: folders “${a}” and “${b}” clash.`,
  // (on the Windows device itself, which has no such file to rename; the second line is a DRAFT)
  windowsNameHere: (name: string) => `Windows can’t save “${name}”.`,
  renameThere: (n: number, device: string) => `You can rename ${n > 1 ? 'them' : 'it'} on ${device}.`,
  renameAll: 'Rename all',
  renameOne: 'Rename',
  renameTitle: (n: number) => `Rename ${n} ${n === 1 ? 'file' : 'files'}`,
  renameBody: 'The new names appear on every device. Anything that points to an old name won’t find it.',
  renameNow: 'Now',
  renameNew: 'New name',
  // DRAFT: the ones that were left out
  renameLeft: (n: number) => `${n === 1 ? 'This file was' : `These ${n} files were`} not renamed: open or changing, or the new name is taken.`,
  renameFailed: 'The files could not be renamed.',
  general: "This project's sync needs a look.",
  // his words (q10#Q-2); the second form, for a device whose name is not known, is DRAFT
  newerElsewhere: (name?: string) => (name ? `${name} has newer files and is offline` : 'Another device has newer files and is offline'),
} as const;
/** Reasons the person need do nothing about, with every file still getting across: the project's label stays as it is and the sentence waits inside its box. */
export const QUIET_PROBLEMS: ReadonlySet<string> = new Set(['repair-postponed', 'history-rebuilt', 'trash-failed', 'newer-files-elsewhere']);

/** The sentence for one reason code. `file` is what the engine named, with the name it suggests. */
export function problemLine(reason: string, deviceName?: string, file?: { path?: string; to?: string }): string {
  const P = problemWords;
  if (reason === 'windows-name' && file?.path) return file.to ? P.windowsName(file.path, file.to) : P.windowsNameHere(file.path);
  if (reason === 'capitals-name' && file?.path && file.to) return P.capitalsName(file.to, file.path);
  if (reason === 'capitals-folders' && file?.path && file.to) return P.capitalsFolders(file.to, file.path);
  if (reason === 'diverged') return sameProjectWords.diverged;
  if (reason === 'update-never-arrived') return deviceName ? P.neverArrivedFrom(deviceName) : P.neverArrived;
  if (reason === 'repair-postponed') return P.repairPostponed;
  if (reason === 'newer-files-elsewhere') return P.newerElsewhere(deviceName);
  if (reason === 'project-root-gone:history-gone') return P.stopped;
  if (reason === 'project-root-gone:missing') return P.rootMissing;
  if (reason === 'project-root-gone:unreadable') return P.rootUnreadable;
  if (reason === 'project-root-gone:empty') return P.rootEmpty;
  if (reason.startsWith('project-root-gone')) return P.rootOther;
  if (reason === 'history-rebuilt') return P.historyRebuilt;
  if (reason === 'trash-failed') return P.trashFailed;
  if (reason.startsWith('transfer-stopped')) return P.refused;
  if (reason.startsWith('file-kept-changing')) return P.keptChanging;
  return P.general;
}

/** The size as the app writes sizes elsewhere (GB with one decimal from 1 GB up, MB below). */
export function copySize(bytes: number): string { return formatBytes(bytes); }

/**
 * The confirmation popup for moving a chat to another device (watching deck 2, T-4/T-5: "a confirmation popup that explains consequences of moving, if any").
 * DRAFT wording, everyday words. The lines are built ONLY from facts that are true for this chat at this moment (see `moveLines`); with none, one plain sentence.
 */
export const moveWords = {
  menuLabel: 'Devices',
  manage: 'Manage devices…',
  /** The popup's title and its main button are the same words. */
  to: (name: string) => `Move to ${name}`,
  here: 'Continue here',
  working: (name: string) => `Moving to ${name}…`,
  workingHere: 'Continuing here…',
  checking: 'Checking…',
  /** Said when the move costs nothing and nothing runs (the approved picture of this popup). */
  none: (name: string) => `The chat will continue on ${name}.`,
  cancel: 'Cancel',
  ok: 'OK',
  cannot: (name: string) => `${name} can't take this chat`,
  /** DRAFT: the button beside it. */
  signIn: 'Sign in',
} as const;

/** What is true now about a move, in the terms the lines need. `from` = the device the chat runs on now ("this device" when it is here); `to` = where it goes. */
export interface MoveSituation {
  /** The chat runs on THIS device now (the person is sending it away). */
  fromHere: boolean;
  from: string;
  to: string;
  replyRunning: boolean;
  commandsRunning: number;
  helpersRunning: number;
  /** A message is waiting to be sent in the chat (queued behind a card or pop-up). */
}
/** The decided sentence (decided-sources 2.1, table "The switch waits for a running reply to end."). */
export const MOVE_WAITS_LINE = 'The switch waits for a running reply to end.';
const MESSAGE_WAITING_LINE = 'A message is still waiting to be sent in this chat. Send or remove it, then move the chat.';
/** Said by the Continue-here strip when the running device refuses (that strip does not wait; the Move popup does, see MOVE_WAITS_LINE). */
const REPLY_RUNNING_LINE = 'A reply is still being written. Wait for it to finish, or stop it, then move the chat.';
/**
 * One short plain line per consequence that is TRUE for this move (never a generic list). Why each line is true:
 *   - a reply being written (or a message still waiting to go) makes the move wait: the window keeps trying until the running device says it is idle (MoveChat.tsx, pending-move.ts);
 *   - commands and helpers run inside the session of the device the chat LEAVES, and that session is ended when the chat moves (move-follow.ts), here or on the other device, so they stop;
 *   - project files travel only when the project is shared; otherwise files the chat changed stay on the device that changed them.
 *   (The "always allow rules are asked again" line was dropped on the owner's word: "wasted text. literally nobody cares".)
 */
export function moveLines(m: MoveSituation): string[] {
  const out: string[] = [];
  // WHY the move now waits instead of refusing (owner's decision, questions-13 Q-7, decided-sources 2.1: "The switch waits for a running reply to end"): the sentence is the decided one, word for word.
  // A message still waiting to be sent is delivered by the chat's own queue first (nothing is dropped or sent twice), so it is the same wait.
  if (m.replyRunning) out.push(MOVE_WAITS_LINE);
  const on = m.fromHere ? '' : ` on ${m.from}`;
  const n = (k: number, one: string, many: string): string => (k === 1 ? one : many.replace('#', String(k)));
  if (m.commandsRunning > 0) out.push(n(m.commandsRunning, `1 command running in the background${on} will stop.`, `# commands running in the background${on} will stop.`));
  if (m.helpersRunning > 0) out.push(n(m.helpersRunning, `1 specialist still working${on} will stop.`, `# specialists still working${on} will stop.`));
  return out;
}

/** A named reason as words. `message` for a specific, accurate sentence; `general` for the reasons that name no cause the engine knows. */
export function failureWords(f: MeshFailure, deviceName?: string): { message: string } | { general: true } {
  // WHY before the switch: this device failed, so none of the "That device ..." sentences below would be true (approved 2026-12-21, on the wording list)
  if (f.here && f.reason !== 'update-needed' && f.reason !== 'claude-missing' && f.reason !== 'chat-not-found' && !f.reason.startsWith('agy-')) return { message: "This device couldn't start this chat." };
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
    case 'declined': return { message: 'The other device did not pair this device.' };
    case 'declined-here': return { message: 'You cancelled. Nothing was paired.' };
    case 'meeting-ended': return { message: 'The other device ended the pairing before it finished.' };
    case 'cannot-reach': return { message: 'This device could not connect to start pairing.' };
    case 'too-many-devices': return { message: 'Together these would be more devices than one set can hold. Remove some first.' };
    case 'same-set': return { message: 'These devices are already paired.' };
    case 'refused-other': return { message: 'The other device could not combine these two sets.' };
    case 'question-changed': return { message: 'The question changed while you were looking. Check the new one.' };
    // Super-host refusals (phase 2). DRAFT wording for the wording pass: each says only what was checked.
    case 'phone': return { message: 'A phone cannot be the super-host. Choose a computer.' };
    case 'no-secret-store': return { message: 'This computer has no safe place to keep the key, so it cannot be the super-host.' };
    case 'no-chat-store': return { message: 'Chats are not being kept on this device, so it cannot be the super-host.' };
    case 'not-holder': return { message: 'Only the super-host itself can stop being the super-host.' };
    case 'name-empty': return { message: 'The name cannot be blank.' };
    case 'name-too-long': return { message: 'That name is too long. Use 120 characters or fewer.' };
    case 'not-an-active-device': return { message: 'That device is no longer in your list.' };
    case 'not-in-preview': return { message: 'Those devices are not the ones that were shown. Nothing was removed. Open Remove again.' };
    case 'device-is-on': return { message: 'That device is on now, so it was not removed.' };
    case 'not-stale-now': return { message: 'That device is no longer past 30 days, so nothing was removed.' };
    case 'chat-checking': return { message: 'Your devices are still comparing their copies of this chat. Try again in a moment.' };
    // WHY the device is named when the caller knows it (Destin: "the copy is poor/confusing"): the approved S-12 sentence says which device and what makes it open; without a name the old generic line stays.
    case 'chat-unreachable': return reachNow() === 'offline' ? { message: watchWords.offlineHere } : reachNow() !== 'known' ? { general: true } : { message: deviceName ? watchWords.storedOffline(deviceName) : 'This chat is only on devices that are off right now.' };
    // DRAFT wording: Destin has not approved it.
    case 'server-full': return { message: `Our server is full, so this chat can’t be brought here until ${deviceName ?? 'the device that has it'} is on.` };
    case 'chat-too-big': return { message: 'This chat is too big to bring to this device.' };
    case 'chat-not-found': return { message: 'This device has no copy of this chat to continue.' };
    case 'chat-arriving': return { message: stuckWords.downloading };
    case 'already-here': return { message: 'This device already runs this chat.' };
    case 'reply-running': return { message: REPLY_RUNNING_LINE };
    case 'message-waiting': return { message: MESSAGE_WAITING_LINE };
    case 'model-missing': return { message: 'That device does not have this chat\'s model.' };
    case 'signed-out': return { message: `Claude isn’t signed in on ${deviceName ?? 'that device'}.` };
    // the Cloud providers card's own words
    case 'claude-missing': return { message: 'Claude Code is not installed' };
    // DRAFT wording: these name no device, because they are also said on the device that cannot run the chat
    // DRAFT when `on` names another computer: the approved sentence says "this device"
    case 'no-room': return { message: noRoomWords(typeof f.detail === 'number' ? f.detail : undefined, f.on) };
    case 'agy-missing': return { message: 'Antigravity is not installed' };
    case 'agy-signed-out': return { message: 'Antigravity is not signed in' };
    case 'update-needed': return { message: watchWords.updateNeeded };
    case 'agy-notice': return { message: `Start a new Antigravity chat ${f.here ? 'here' : 'there'} once, to accept its notice.` };
    case 'cannot-start': return { message: `${deviceName ?? 'That device'} couldn’t start this chat.` };
    case 'device-offline': return reachNow() === 'offline' ? { message: watchWords.offlineHere } : reachNow() !== 'known' ? { general: true } : { message: 'That device is not connected right now. Try again when it is on.' };
    case 'no-answer': return { message: 'That device did not answer.' };
    case 'project-missing': return { message: 'That device does not have this chat\'s project.' };
    // DRAFT: told to the device that lost when two devices tried to take one chat; names where it runs now
    case 'chat-moved-first': return { message: `This chat moved to ${typeof f.detail === 'string' && f.detail ? f.detail : (deviceName ?? 'another device')} first.` };
    case 'target-busy': return { message: 'That device is busy with another chat. Try again in a moment.' };
    case 'removal-pending': return { message: W.removePending };
    default: return { general: true };
  }
}

/** Backup & sync: the GitHub backup's status (walkthrough-1 Q-2, the pill) and "Restore from backup" (Q-1). The sentences are from the owner's drawings; every one is DRAFT until the wording pass. */
export const backupWords = {
  title: 'Backup to GitHub',
  // the label above the status, one per state (from the drawing)
  recent: 'Uploaded recently',
  stale: 'Not uploaded for 48 hours',
  failedLabel: 'Upload failed',
  // DRAFT: no upload has reached GitHub yet
  never: 'No upload yet',
  neverPill: 'Not yet',
  failedPill: 'Failed',
  // DRAFT: shown while "Try again" is backing up
  backingUp: 'Backing up…',
  failedBody: "Couldn't upload your backup to GitHub.",
  restoreLabel: 'Restore',
  restoreTitle: 'Restore from backup',
  restoreBody: 'Bring your chats and projects from your backup onto this device.',
  restoreButton: 'Restore',
  restoring: 'Restoring…',
  // DRAFT sentences below: what the restore says when it ends
  restoredNone: 'Everything in your backup is already on this device.',
  restored: (n: number) => (n === 1 ? 'Brought 1 chat from your backup onto this device.' : `Brought ${n} chats from your backup onto this device.`),
  restoredPartial: 'Some of your backup could not be brought over yet. Press Restore again to finish.',
  notPaired: 'Join your devices first, then restore.',
  notSwitchedOn: 'Devices is not switched on.',
  noGithub: 'No GitHub backup was found.',
  failed: "Couldn't restore from your backup.",
  pickTitle: 'Choose a backup to restore',
  providerName: { github: 'GitHub', drive: 'Google Drive', icloud: 'iCloud' } as const,
} as const;

/**
 * A paired device whose clock is far enough from this one's that direct connections at home are refused (design-2 S-6, Destin: BOTH a notice that stays AND a box at the top of Devices). All wording is DRAFT.
 * `seconds` is its clock minus this one's: negative = it is behind. WHY it says only "differs" about which clock is wrong: the engine cannot tell, so no cause is claimed beyond the measured gap.
 */
export const clockWords = {
  title: "Clocks don't match",
  fix: 'Turn on automatic date and time on both devices.',
  // "about 5 minutes", "about 1 hour": the gap is always over two minutes when this is shown
  gap(seconds: number): string {
    const m = Math.round(Math.abs(seconds) / 60);
    return m < 60 ? `about ${m} minute${m === 1 ? '' : 's'}` : `about ${Math.round(m / 60)} hour${Math.round(m / 60) === 1 ? '' : 's'}`;
  },
  line(c: { peerName: string | null; seconds: number; own?: boolean }): string {
    // DRAFT words, not yet approved.
    if (c.own) return `This device's clock is ${clockWords.gap(c.seconds)} ${c.seconds < 0 ? 'behind' : 'ahead'}, so automations don't run on it.`;
    const who = c.peerName ?? 'A paired device';
    return `${who}'s clock is ${clockWords.gap(c.seconds)} ${c.seconds < 0 ? 'behind' : 'ahead of'} this device's, so direct connections at home are paused.`;
  },
} as const;

/** The one-time popup after pairing a phone (design-2 S-1, "popup"). All wording is DRAFT. */
export const batteryWords = {
  title: 'Keep syncing when the app is closed',
  body: 'Allow YouCoded to keep running so your devices stay up to date.',
  allow: 'Allow',
  later: 'Not now',
  stillLimited: "Syncing may still pause when the app is closed. You can change this in Android's battery settings.",
  done: 'OK',
} as const;

/** This phone lost its Mesh key and must be paired again (design-2 S-2). All wording is DRAFT except the first line, which is Destin's. */
export const repairWords = {
  box: 'Unavailable - please re-pair your device.',
  detail: 'Existing chats and projects remain on this device.',
  pairAgain: 'Pair again',
  later: 'Later',
  popupTitle: 'Pair this phone again',
  popupBody: 'You must pair it again to access new chats and files on your other devices. Existing chats and projects remain on this device.',
} as const;

/** "Restore deleted files" (design-2 S-3, phones). The title is Destin's; the rest is DRAFT. */
export const trashWords = {
  title: 'Restore deleted files',
  restore: 'Restore',
  restoreAll: 'Restore all',
  none: 'No deleted files to restore.',
  loadFailed: "Couldn't load your deleted files.",
  removed: (ago: string) => `Removed ${ago}`,
  restored: (n: number) => (n === 1 ? 'Restored 1 file.' : `Restored ${n} files.`),
  // a file with the same name was already there, so the restored one is kept beside it under another name
  keptAs: (path: string, keptAs: string) => `${path} was put back as ${keptAs}, because a file with that name is already there.`,
  someFailed: (n: number) => (n === 1 ? "1 file couldn't be restored." : `${n} files couldn't be restored.`),
} as const;

/** The same-wifi switch in Devices and the window before the computer's own network question (design-2 S-4 / S-5, "popup"). All wording is DRAFT. */
export const directWords = {
  title: 'Connect directly on home wifi',
  askTitle: 'Allow YouCoded on your network?',
  askBody: "Your computer is about to ask whether YouCoded may find other devices on your network. Choose Allow, so your devices can connect directly on your wifi.",
  continue: 'Continue',
  cancel: 'Cancel',
} as const;

// ── Destin's words from mesh deck rounds 3 to 5. Do not reword or shorten any of them (feature-flow: his quoted words are exact). ──

/** A device that was away longer than the relay keeps things (90 days). */
export const awayWords = {
  title: (noun: string) => `Pair this ${noun} again`,
  body: (noun: string) => `This ${noun} was disconnected from a paired network for more than 90 days. You must pair it again to access new chats and files on your other devices. Existing chats and projects remain on this device.`,
};
/** The window on a device that followed a join. */
export const pairedWords = { title: 'New devices paired', lead: (noun: string) => `This ${noun} is now paired with:` };
/** The two switches on the Devices screen. */
export const switchWords = {
  allDevices: 'All your devices',
  cacheTitle: 'Enable cloud caching?',
  cacheBody: 'Temporarily hold your encrypted messages on YouCoded’s server if any of your devices are offline, so they can catch up later. All content is deleted immediately upon confirmation of delivery to all devices.',
  oldTitle: 'Keep specialists’ work from old chats',
  oldBody: (figure?: string) => `Lets you open what specialists did in old chats while your other devices are off.${figure ? ` Uses about ${figure}.` : ''}`,
};
/** A chat's second version, on its Resume card. */
export const versionWords = {
  title: 'Second version',
  popup: 'A copy of this conversation was continued differently on another device. You may read the outdated copy here.',
  titleSeveral: 'Other versions',
  popupSeveral: 'Copies of this conversation were continued differently on other devices. You may read the outdated copies here.',
  read: 'Read it',
  resume: 'Resume conversation',
  remove: 'Delete',
  cancel: 'Cancel',
  confirmTitle: 'Delete this version?',
  confirmBody: 'This can’t be undone. The original conversation isn’t affected.',
  subtitle: (device?: string, day?: string) => `Read only.${device && day ? ` ${device}, last updated ${day}.` : ''}`,
};
/** The strip above the message box for a chat that moved here and cannot run yet. */
export const stuckWords = {
  signedOut: (noun: string) => `Claude isn’t signed in on this ${noun}.`,
  signIn: 'Sign in',
  sendBack: (device: string) => `Send back to ${device}`,
  downloading: 'Downloading messages...',
  failed: 'This device couldn’t start this chat.',
  failedShort: 'Chat failed',
};

/** The page of a synced project whose folder is gone here (simplify#L-34, Q-78: approved). `otherProject` is DRAFT. */
export const goneWords = {
  missing: 'Folder missing',
  locate: 'Locate folder',
  restore: 'Restore',
  off: (device: string) => `${device} is off`,
  otherProject: 'That folder belongs to a different project, so it was not used.',
};

/** DRAFT words: in the open chat, when its file can no longer be followed. */
export const chatStoppedWords = { line: 'This chat has stopped syncing. Your other devices may not have its newest messages.' };

/** "Is this the same project?" (approved, project-copy P-8), asked before a copy lands on a folder that is there, and about two copies that share no history. */
export const sameProjectWords = {
  diverged: 'These copies have diverged',
  title: 'Is this the same project?',
  has: (name: string, device: string) => `This device already has a project called “${name}”, and so does ${device}.`,
  combined: 'If they are the same project, they are combined and no file is replaced.',
  apart: (name: string, device: string) => `If not, the copy from ${device} is kept apart as “${name} (from ${device})”.`,
  yes: 'Yes, the same project',
  no: 'No or not sure, keep both',
};

