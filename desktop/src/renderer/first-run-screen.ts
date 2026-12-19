/**
 * Whether the welcome screen shows its first-time version ("Start your first session") rather
 * than the everyday "No active session".
 *
 * WHY this is a function with its own test (Destin, 2026-09-11, on his phone: "sometimes
 * erroneously showing me the very first run 'start your first session' screen when i connect
 * via remote access"): the screen was decided by `sessions.length === 0 && hasResumable ===
 * false`, and `hasResumable` was set to false whenever the question about past conversations
 * FAILED — which over remote access happens on every dropped connection, and the question was
 * never asked again. A failed question is not an answer of "none", and the list of open
 * sessions arrives after the screen first renders, so "not asked yet" and "not answered yet"
 * must both keep the everyday screen.
 */
export function showFirstRunWelcome(state: {
  /** Open sessions this device knows about. */
  sessionCount: number;
  /** true: past conversations exist. false: there are none. null: unknown — not asked yet, the
   *  question failed, or the computer answered something that was not a list. */
  hasResumable: boolean | null;
  /** Whether the list of open sessions has arrived at least once. */
  sessionListLoaded: boolean;
}): boolean {
  if (!state.sessionListLoaded) return false;
  if (state.sessionCount > 0) return false;
  return state.hasResumable === false;
}

/**
 * Whether a PHONE with no open chat draws its own new-chat screen (the Sessions tab's look) rather than the desktop's
 * "No active session" page, its Starting strip or its Couldn't-start strip.
 *
 * WHY (iPhone sweep, 2026-12-17): the phone screen used to need `hasResumable === false`, so every other way of having
 * no chat — after Create, after a failed start, a past-chats lookup that failed or was slow, closing the last chat
 * (the closed chat is itself a past chat), every launch's first moments — fell through to the desktop page. On a phone
 * the answer is: no chat, nothing about to open, and the list of open chats has arrived => the phone's own screen.
 */
export function phoneShowsNewChatScreen(state: {
  /** The phone app (not a narrow desktop window). */
  inPhoneApp: boolean;
  sessionCount: number;
  sessionListLoaded: boolean;
  /** A past chat is already open in a tab. */
  pastChatOpen: boolean;
  /** The phone is still catching up with its computer's copy. */
  catchingUp: boolean;
  /** The phone is asking for / about to open its last chat. */
  openingLastChat: boolean;
}): boolean {
  return state.inPhoneApp && state.sessionCount === 0 && state.sessionListLoaded
    && !state.pastChatOpen && !state.catchingUp && !state.openingLastChat;
}
