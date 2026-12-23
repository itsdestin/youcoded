/**
* First-time welcome ("Start your first session") vs "No active session". A failed past-chats
* lookup is not "none", and the open-session list arrives late: "not asked" and "not
* answered" both keep the everyday screen.
*/
export function showFirstRunWelcome(state: {
  /** Open sessions this device knows about. */
  sessionCount: number;
  /** true/false: past conversations exist or not. null: unknown. */
  hasResumable: boolean | null;
  /** Whether the list of open sessions has arrived at least once. */
  sessionListLoaded: boolean;
}): boolean {
  if (!state.sessionListLoaded) return false;
  if (state.sessionCount > 0) return false;
  return state.hasResumable === false;
}

/**
* A phone with no chat draws its own new-chat screen instead of the desktop's pages: when
* there is no chat, nothing about to open, and the open-chats list has arrived.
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
