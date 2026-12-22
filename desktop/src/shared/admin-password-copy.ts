// The words shown when YouCoded turns down an admin password request. Main appends the model line to the command's result and
// the card finds that line in the saved result, so the explanation survives reloads and reaches a phone without an extra event.

/** What the person sees on the command's card. */
export const ADMIN_REFUSED_CARD_LINE =
  "YouCoded couldn't confirm this password request came from your computer's admin program, so it didn't ask for your password.";

/** Fixed start of the line the assistant reads — the card keys on it. */
export const ADMIN_REFUSED_MODEL_MARKER = '[YouCoded] The admin password request was refused';

/** The line appended to the command's result for the assistant. `reason` is a
 *  verify/server reason code (never an environment value or anything secret). */
export function adminRefusedModelLine(reason: string): string {
  return `${ADMIN_REFUSED_MODEL_MARKER} because it could not be verified as coming from the system's sudo ` +
    `(reason: ${reason}). Do not retry the same way; tell the user sudo couldn't be used here.`;
}
