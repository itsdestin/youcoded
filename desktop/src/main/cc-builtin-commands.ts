// Claude Code's built-in slash commands, hand-maintained: CC ships no manifest of them and its
// SDK init list omits most. Last verified against CLI v2.1.211 (docs/cc-dependencies.md).
// Top-level CLI subcommands (`claude project purge`) are not slash commands and stay out.
// All are unclickable (terminal-only panels); to make one clickable, move it to
// youcoded-commands.ts and add a case in slash-command-dispatcher.ts.

import type { CommandEntry } from '../shared/types';

export const DISABLED_REASON = (name: string): string =>
  `Please run ${name} in Terminal View.`;

const CC_BUILTIN_LIST: CommandEntry[] = [
  { name: '/help',            description: 'Show Claude Code help',                            source: 'cc-builtin', clickable: false, disabledReason: DISABLED_REASON('/help') },
  { name: '/status',          description: 'Show chat, settings and sign-in status',            source: 'cc-builtin', clickable: false, disabledReason: DISABLED_REASON('/status') },
  { name: '/permissions',     description: 'Choose what Claude may do without asking',                          source: 'cc-builtin', clickable: false, disabledReason: DISABLED_REASON('/permissions') },
  { name: '/memory',          description: 'Edit the notes Claude remembers (CLAUDE.md)',                      source: 'cc-builtin', clickable: false, disabledReason: DISABLED_REASON('/memory') },
  // No /agents: in current CC it is a stub that only says the wizard is gone.
  { name: '/mcp',             description: 'Manage connections (MCP)',                               source: 'cc-builtin', clickable: false, disabledReason: DISABLED_REASON('/mcp') },
  { name: '/plugin',          description: 'Manage plugins',                                   source: 'cc-builtin', clickable: false, disabledReason: DISABLED_REASON('/plugin') },
  { name: '/hooks',           description: 'Manage commands that run automatically (hooks)',                                     source: 'cc-builtin', clickable: false, disabledReason: DISABLED_REASON('/hooks') },
  { name: '/doctor',          description: 'Diagnose the installation',                        source: 'cc-builtin', clickable: false, disabledReason: DISABLED_REASON('/doctor') },
  { name: '/logout',          description: 'Sign out of your Anthropic account',               source: 'cc-builtin', clickable: false, disabledReason: DISABLED_REASON('/logout') },
  { name: '/context',         description: 'Show how full this chat is',                source: 'cc-builtin', clickable: false, disabledReason: DISABLED_REASON('/context') },
  { name: '/review',          description: 'Review a pull request',                            source: 'cc-builtin', clickable: false, disabledReason: DISABLED_REASON('/review') },
  { name: '/security-review', description: 'Review pending changes for security issues',       source: 'cc-builtin', clickable: false, disabledReason: DISABLED_REASON('/security-review') },
  { name: '/init',            description: 'Create a CLAUDE.md notes file',                      source: 'cc-builtin', clickable: false, disabledReason: DISABLED_REASON('/init') },
  // /extra-usage still works as an alias; list the canonical name only.
  { name: '/usage-credits',   description: 'Configure usage credits',                          source: 'cc-builtin', clickable: false, disabledReason: DISABLED_REASON('/usage-credits') },
  { name: '/heapdump',        description: 'Save a memory report for troubleshooting',                             source: 'cc-builtin', clickable: false, disabledReason: DISABLED_REASON('/heapdump') },
  { name: '/insights',        description: 'Show session insights',                            source: 'cc-builtin', clickable: false, disabledReason: DISABLED_REASON('/insights') },
  { name: '/team-onboarding', description: 'Team setup flow',                                  source: 'cc-builtin', clickable: false, disabledReason: DISABLED_REASON('/team-onboarding') },
  // The trailing version is the CC release that added each.
  { name: '/cd',              description: 'Move this chat to another folder',     source: 'cc-builtin', clickable: false, disabledReason: DISABLED_REASON('/cd') },              // CC v2.1.169
  { name: '/goal',            description: 'Set a goal Claude checks before stopping',         source: 'cc-builtin', clickable: false, disabledReason: DISABLED_REASON('/goal') },            // CC v2.1.139
  { name: '/reload-skills',   description: 'Reload skills without restarting',     source: 'cc-builtin', clickable: false, disabledReason: DISABLED_REASON('/reload-skills') },   // CC v2.1.152
  { name: '/scroll-speed',    description: 'Adjust mouse wheel scroll speed',                  source: 'cc-builtin', clickable: false, disabledReason: DISABLED_REASON('/scroll-speed') },    // CC v2.1.139
];

// `runsIn` hides these in YouCoded-runtime chats; stamped here so a new entry cannot be forgotten.
export const CC_BUILTIN_COMMANDS: CommandEntry[] = CC_BUILTIN_LIST.map((c) => ({ ...c, runsIn: 'claude-code' as const }));
