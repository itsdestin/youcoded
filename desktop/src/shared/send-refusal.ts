// Why a send from the message box did not go out, for the one log line each refusal writes (never the message).
// WHY (two-computer run, 2026-12-21): Enter did nothing three runs running and no log anywhere said why.
export const SEND_REFUSALS = [
  'popup-open',        // Enter belonged to a window open over the chat
  'box-disabled',      // chat not started yet, or moved away
  'chat-not-ready',    // moving here, or a local model still starting
  'file-not-ready',    // an attachment is still going to the other device, or failed
  'card-waiting',      // an unanswered card in the chat
  'claude-screen',     // something in Claude Code's own screen has the keyboard
  'not-connected',
  'other-device',      // a terminal-mode send into a chat another device runs
  'chat-moving',
  'host-refused',      // the computer running the chat said no
] as const;
export type SendRefusal = typeof SEND_REFUSALS[number];
