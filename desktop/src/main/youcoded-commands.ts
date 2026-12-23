// Slash commands with their own UI: keep in sync with slash-command-dispatcher.ts (its test checks `runsIn`).

import type { CommandEntry } from '../shared/types';

export const YOUCODED_COMMANDS: CommandEntry[] = [
  { name: '/compact', description: 'Summarize the chat to free up room', source: 'youcoded', clickable: true, runsIn: 'both' },
  { name: '/clear',   description: 'Clear the chat and start fresh', source: 'youcoded', clickable: true, runsIn: 'both', aliases: ['/reset', '/new'] },
  { name: '/model',   description: 'Choose a model',                        source: 'youcoded', clickable: true, runsIn: 'both' },
  { name: '/fast',    description: 'Turn fast mode on or off',                                source: 'youcoded', clickable: true, runsIn: 'both' },
  { name: '/effort',  description: 'Choose how hard it thinks',                        source: 'youcoded', clickable: true, runsIn: 'both' },
  { name: '/copy',    description: 'Copy the last reply',            source: 'youcoded', clickable: true, runsIn: 'both' },
  { name: '/resume',  description: 'Open a past chat',                      source: 'youcoded', clickable: true, runsIn: 'both' },
  { name: '/config',  description: 'Open Preferences',                          source: 'youcoded', clickable: true, runsIn: 'both', aliases: ['/settings'] },
  { name: '/cost',    description: 'Show your usage',                          source: 'youcoded', clickable: true, runsIn: 'both', aliases: ['/usage'] },
];

// One searchable row per alias, inheriting from its command.
export function expandWithAliases(entries: CommandEntry[]): CommandEntry[] {
  const out: CommandEntry[] = [];
  for (const entry of entries) {
    out.push({ ...entry, aliases: undefined });
    for (const alias of entry.aliases ?? []) {
      out.push({ ...entry, name: alias, aliases: undefined });
    }
  }
  return out;
}
