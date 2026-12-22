// Session status colours (type and labels only):
//   green  — thinking or running a tool
//   red    — halted until the person acts
//   amber  — cannot tell whether it needs them, or an unseen failure
//   blue   — something new to read
//   gray   — idle
export type SessionStatusColor = 'green' | 'red' | 'amber' | 'blue' | 'gray';

// The status pill's words in the All sessions menu. Gray is "Idle" everywhere (the task
// popup's "Mark inactive" is a different thing).
export const STATUS_LABEL: Record<SessionStatusColor, string> = {
  green: 'Working',
  red: 'Needs input',
  amber: 'May need you',
  blue: 'Response ready',
  gray: 'Idle',
};
