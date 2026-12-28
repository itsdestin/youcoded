// Messages the app sends to its screens where the computer's windows and the phone/browser page differ ON PURPOSE.
// tests/bridge-surface.test.ts holds this list to both sides: a new message that reaches only one side, with no
// entry here, turns it red. The page drops an unlisted message in silence (remote-shim.ts PLAIN_PUSHES).

const BUDDY = 'the floating buddy exists only on a computer';
const WINDOWS = 'a phone or browser has one window: no tabs are dragged between windows';
const FRAME = 'there is no window frame to close or make full screen';
const UPDATES = 'the computer updates itself; the phone app updates through its own store or download';
const OFFICE_QUIT = 'the computer asks its own document editors before it closes';

/** Sent to the computer's windows, never to the phone or browser page. */
export const PUSHES_NOT_FOR_PHONE: Record<string, string> = {
  'buddy:attach-file': BUDDY, 'buddy:bar-state': BUDDY, 'buddy:chat-size': BUDDY, 'buddy:chat-state': BUDDY, 'buddy:mascot-state': BUDDY, 'buddy:status-changed': BUDDY,
  'session:attention-summary': BUDDY, 'session:seen-in-buddy': BUDDY,
  'session:cross-window-cursor': WINDOWS, 'session:ownership-acquired': WINDOWS, 'session:ownership-lost': WINDOWS,
  'window:directory-updated': WINDOWS, 'window:leader-changed': WINDOWS,
  'window:close-request': FRAME, 'window:close-request-cancelled': FRAME, 'window:fullscreen-changed': FRAME,
  'update:install-progress': UPDATES, 'update:progress': UPDATES,
  'office:journal-request': OFFICE_QUIT, 'office:unsaved-prompt': OFFICE_QUIT,
  'session:focus-request': 'sent by the buddy and by a clicked computer notification; the phone app handles its own taps (use-open-session-from-host.ts)',
  'first-run:state': 'only the phone\'s own app listens (it is delivered there); a browser never sets the computer up',
  'remote:status': 'a visiting page is itself the remote connection and reads its own state',
  'tts:chunk': 'the computer\'s speech sound goes to its own window; a phone speaks with its own voice',
  'performance:drawing-changed': 'a phone draws with its own graphics chip, so the computer\'s answer is about the wrong screen',
};

/** Reach the page by another road than a socket message of the same name. */
export const PUSHES_ANOTHER_WAY: Record<string, string> = {
  'voice:event': 'the Android app hands voice words straight to its page (android-local-bridge.ts)',
  'ui:action:received': 'arrives as \'ui:action\', which the page renames',
  'pty:output': 'drawn only for a session this page has opened (remote-shim-pushes and terminal tests cover it)',
};

/** Taken by the phone/browser page and never sent to a computer window. */
export const PHONE_ONLY_PUSHES: Record<string, string> = {
  'system:back': 'the Android hardware back button',
  'pty:reset': 'the page replays it itself when it rejoins a session',
  'ui:action': 'one screen\'s action relayed to the others (computer windows get ui:action:received)',
  'wall:state': 'tells a connected page the computer\'s wall address came up',
};
