import type { ExplainerSection } from '../SettingsExplainer';

// The text behind the (i) on Settings → Permissions, in layman's terms (no tool ids or rule
// syntax). Data only; SettingsExplainer renders it. The page itself has no mode control: mode
// is per conversation, set from the chat's status-bar chip.
export const PERMISSIONS_EXPLAINER_INTRO =
  'The assistant asks you before doing anything that changes your computer — running a command, editing a file. Choosing “Always allow” when it asks is what puts something on this list. How often it asks in the first place is a separate setting, explained below.';

export const PERMISSIONS_EXPLAINER_SECTIONS: ExplainerSection[] = [
  {
    // Names match the chip exactly (StatusBar PERMISSION_DISPLAY). There is no saved default mode.
    heading: 'How much it asks',
    paragraphs: [
      'Each conversation has its own mode, and you can change it part-way through from the bar at the bottom of the chat. These modes are for chats with the built-in assistant; chats in Claude Code follow Claude Code\'s own rules.',
    ],
    bullets: [
      { term: 'Ask first', text: 'asks before anything that changes your files or runs a command, and the first time it visits each new website. Reading and searching inside your project, and a built-in list of look-only commands, never ask.' },
      { term: 'Auto edit', text: 'edits files without asking, but still asks before running commands, except the look-only ones.' },
      { term: 'Plan', text: 'reads and searches only, then shows you a plan. Nothing is changed or run until you approve it.' },
      { term: 'Full auto', text: "works without asking, apart from the things it always asks about. An extra check, off unless you turn it on on the Permissions screen, can stop some commands first. Use it when you're watching." },
    ],
  },
  {
    // WHY not "Presets": the person makes their own now, and Settings calls them assistants.
    heading: 'Assistants',
    paragraphs: [
      'When you start a conversation you pick an assistant, which decides the starting mode.',
    ],
    bullets: [
      { term: 'Assistant', text: 'starts cautious and asks about most things.' },
      { term: 'Coder', text: "starts able to edit files without asking, since that's most of the work." },
      { term: 'Your own', text: 'starts in Ask first or Auto edit, whichever you chose for it. It can never start in Full auto.' },
    ],
  },
  {
    // Companion to NeverAskCommands.tsx.
    heading: 'Commands that never ask',
    paragraphs: [
      "A built-in list of look-only commands (like listing files, searching, or checking what changed in git) runs without asking in Ask first and Auto edit. Each is only allowed in its looking form: the same command used to change or delete something, send something out, or run another program still asks.",
      'Anything that points at passwords, keys or saved logins asks first, and so does a search through a folder that holds such a file, or any file outside the project folder. So does git in a project whose own settings make git launch other programs, and git remote (it can show a saved password). You cannot add to this list; “Always allow” is for everything else.',
    ],
  },
  {
    // Do not say "cannot be turned off": these are `ask` entries, and a remembered "Always allow"
    // (behind a second confirm) wins from then on.
    heading: 'Things it always asks about',
    paragraphs: [
      "The short list on this screen asks every time, whatever mode you're in — even Full auto, even in a folder where you've approved everything else. They're the things that are hardest to undo.",
      'If you choose “Always allow” on one of these, the app asks you to confirm, and from then on that one exact thing stops asking. It appears in the list like any other approval, and removing it puts the question back.',
    ],
  },
  {
    heading: "Approvals you've already given",
    paragraphs: [
      // "Every approval belongs to the folder" would be false: a grant on your own specialist has
      // no folder and applies everywhere.
      'Most approvals belong to the folder you were working in when you gave them — the same request in another folder asks again. The exception is your own specialists: allowing one of them applies in every folder, under “All projects”.',
      "Removing an approval doesn't undo anything it already did. It only means you'll be asked the next time.",
    ],
  },
  {
    // Claude Code keeps its own allow list, which nothing here reads or writes.
    heading: 'Approvals you gave Claude Code',
    paragraphs: [
      "Conversations running on Claude Code keep their own separate list of approvals, which this screen doesn't manage. You can change those in Claude Code's own settings.",
    ],
  },
];
