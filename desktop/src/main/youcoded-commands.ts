// Slash commands with their own UI: keep in sync with slash-command-dispatcher.ts (its test checks `runsIn`).

import type { CommandEntry } from '../shared/types';

export const YOUCODED_COMMANDS: CommandEntry[] = [
  { name: '/compact', description: 'Compact conversation with native spinner card', source: 'youcoded', clickable: true, runsIn: 'both' },
  { name: '/clear',   description: 'Clear conversation timeline with native marker', source: 'youcoded', clickable: true, runsIn: 'both', aliases: ['/reset', '/new'] },
  { name: '/model',   description: 'Open native model picker',                        source: 'youcoded', clickable: true, runsIn: 'both' },
  { name: '/fast',    description: 'Toggle fast mode',                                source: 'youcoded', clickable: true, runsIn: 'both' },
  { name: '/effort',  description: 'Open effort-level picker',                        source: 'youcoded', clickable: true, runsIn: 'both' },
  { name: '/copy',    description: 'Copy assistant response to clipboard',            source: 'youcoded', clickable: true, runsIn: 'both' },
  { name: '/resume',  description: 'Open native Resume Browser',                      source: 'youcoded', clickable: true, runsIn: 'both' },
  { name: '/config',  description: 'Open Preferences popup',                          source: 'youcoded', clickable: true, runsIn: 'both', aliases: ['/settings'] },
  { name: '/cost',    description: 'Show native Usage card',                          source: 'youcoded', clickable: true, runsIn: 'both', aliases: ['/usage'] },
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
