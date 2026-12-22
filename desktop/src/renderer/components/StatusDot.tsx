// Status dot component removed — only the type is still used across the app.
//
// Colors map to:
//   green  — actively thinking or running a tool
//   red    — halted until the person acts (card #232)
//   amber  — the app cannot tell whether it needs them, or a failure they have not seen
//   blue   — something new to read: a finished reply, or the assistant's own notification
//   gray   — idle / nothing to report
export type SessionStatusColor = 'green' | 'red' | 'amber' | 'blue' | 'gray';

// The words the All sessions menu's status pill puts next to each color.
// Destin named four of them in the P-8 review (2026-08-28) and amber's on card #232 (deck e1-Q-8).
// WHY gray reads "Idle": Destin, 2026-12-08 (phone-menu deck): "i'd like to change "inactive" to "idle"
// everywhere it appears." The task popup's "Mark inactive" is a different idea (a task set aside) and stays.
export const STATUS_LABEL: Record<SessionStatusColor, string> = {
  green: 'Working',
  red: 'Needs input',
  amber: 'May need you',
  blue: 'Response ready',
  gray: 'Idle',
};
