// What to tell a player when the game server ends their room (or never lets them in).
// WHY a table here: the server closes rooms with numbered codes (worker games relay-room); a bare
// number means nothing to a player, and before this the game screens never looked at the code, so
// they sat on "Joining" / "Waiting" or kept moving on a board nobody received.
// Wording is plain and says only what the code proves (docs error-message standards: never invent a cause).
const ROOM_END_MESSAGES: Record<number, string> = {
  4001: 'This game was opened on another of your devices, so it ended here.',
  4002: 'This game already has two players.',
  4010: 'This game reached its 6-hour limit and ended.',
  4011: 'This game ended because nobody played for 30 minutes.',
  4012: 'The game server ended this game because a message was too large.',
  4013: 'The game server ended this game because too many messages were sent too quickly.',
  4014: "This game ended because you aren't signed in to YouCoded.",
};

// Any other number the server picks for its own reasons (4000 and up) still means "the server ended it";
// we just don't claim to know why.
const UNKNOWN_END_MESSAGE = 'The game server ended this game.';

/** Shown when a one-time pass for the room could not be had (signed out, offline). */
export const ROOM_PASS_FAILED_MESSAGE =
  "Couldn't join the game. Check that you're online and signed in to YouCoded.";

/** The words for a server-chosen close code, or null for an ordinary drop (network loss, normal close),
 *  which the connection keeps retrying quietly as before. */
export function roomEndMessage(code: number): string | null {
  if (code < 4000 || code > 4999) return null;
  return ROOM_END_MESSAGES[code] ?? UNKNOWN_END_MESSAGE;
}
