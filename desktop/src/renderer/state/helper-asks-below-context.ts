import { createContext } from 'react';

/** True inside a chat, which repeats every helper's Yes / No as its own card at the bottom (helperAsksOf). The
 *  helper's card then shows the step without a second pair of buttons, which read as a second request. */
export const HelperAsksBelowContext = createContext(false);
