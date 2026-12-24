// Which outside agents exist on this computer and which the person switched on (~/.youcoded/linked-agents.json).
// Nothing is ever installed: an agent is listed only when its program is already here.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { NativeHome } from '../native-home';
import { log } from '../logger';
import { isRecord } from '../store-file';
import { KNOWN_LINKED_AGENTS, type LinkedAgentView, type LinkedAgentsWriteResult } from '../../shared/linked-agents';

const FILE = 'linked-agents.json';

export interface LinkedAgentSpec { id: string; name: string; command: string; args: string[] }
interface Stored { enabled: string[]; custom: Array<{ name: string; command: string; args: string[] }> }

/** Full path of a program on PATH, or null. */
export type ProgramFinder = (command: string) => Promise<string | null>;

/** PATH, plus where OpenCode's and Bun's installers put programs: they add those to the terminal's startup file
 *  only, which an app opened from a menu never reads. */
export function findProgram(command: string, home = os.homedir()): Promise<string | null> {
  const which = require('which') as (cmd: string, opts: { nothrow: true; path: string }) => Promise<string | null>;
  const extra = [path.join(home, '.opencode', 'bin'), path.join(home, '.bun', 'bin')];
  return which(command, { nothrow: true, path: [process.env.PATH ?? '', ...extra].join(path.delimiter) });
}

/** Words split on spaces, with "double" or 'single' quotes keeping spaces. No shell ever reads this. */
export function splitCommand(line: string): string[] | null {
  const words: string[] = [];
  let word = '';
  let has = false;
  let quote: string | null = null;
  for (const ch of line) {
    if (quote) {
      if (ch === quote) quote = null; else word += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch; has = true;
    } else if (/\s/.test(ch)) {
      if (has) words.push(word);
      word = ''; has = false;
    } else {
      word += ch; has = true;
    }
  }
  if (quote) return null;
  if (has) words.push(word);
  return words;
}

// Windows starts a .cmd program through a shell, where these would run a second command.
const SHELL_CHARS = /[&|<>^%\r\n]/;
const ANTIGRAVITY = /^(agy|antigravity)([-_.].*)?$/i;

function parse(raw: unknown): Stored {
  if (!isRecord(raw)) return { enabled: [], custom: [] };
  const enabled = Array.isArray(raw.enabled) ? raw.enabled.filter((v): v is string => typeof v === 'string') : [];
  const custom = (Array.isArray(raw.custom) ? raw.custom : []).filter((v): v is Stored['custom'][number] =>
    isRecord(v) && typeof v.name === 'string' && typeof v.command === 'string' && Array.isArray(v.args) && v.args.every((a) => typeof a === 'string'));
  return { enabled, custom };
}

export class LinkedAgents {
  private stored: Stored = { enabled: [], custom: [] };
  private loaded = false;

  constructor(private readonly home: NativeHome, private readonly find: ProgramFinder = (command) => findProgram(command)) {}

  /** Read off the main thread, before a chat's tools are first built. A damaged file reads as nothing switched on. */
  async load(): Promise<void> {
    let raw: unknown = null;
    try {
      raw = JSON.parse(await fs.promises.readFile(path.join(this.home.root, FILE), 'utf8'));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') log('WARN', 'LinkedAgents', 'could not read the outside-agents list — none are offered', { error: String(error) });
    }
    this.stored = parse(raw);
    this.loaded = true;
  }

  private all(): LinkedAgentSpec[] {
    return [
      ...KNOWN_LINKED_AGENTS.map((a) => ({ id: a.id, name: a.name, command: a.command, args: [...a.args] })),
      ...this.stored.custom.map((c) => ({ id: c.name, name: c.name, command: c.command, args: c.args })),
    ];
  }

  /** What the Ask tool offers, from the last load or change. */
  enabledNow(): Array<{ id: string; name: string }> {
    return this.all().filter((a) => this.stored.enabled.includes(a.id)).map(({ id, name }) => ({ id, name }));
  }

  /** The launch of a switched-on agent; null when it is off or unknown. */
  specFor(id: string): LinkedAgentSpec | null {
    const wanted = id.trim().toLowerCase();
    return this.all().find((a) => this.stored.enabled.includes(a.id) && (a.id.toLowerCase() === wanted || a.name.toLowerCase() === wanted)) ?? null;
  }

  resolve(command: string): Promise<string | null> { return this.find(command); }

  async list(): Promise<LinkedAgentView[]> {
    await this.load();
    const rows = await Promise.all(this.all().map(async (a) => {
      const known = KNOWN_LINKED_AGENTS.find((k) => k.id === a.id);
      const custom = !known;
      const found = (await this.find(a.command)) !== null;
      const adds = !found && known && 'adds' in known && (await this.find(known.adds.to)) !== null ? known.adds : null;
      return { id: a.id, name: a.name, command: [a.command, ...a.args].join(' '), enabled: this.stored.enabled.includes(a.id), custom, found,
        ...(adds ? { needs: { piece: a.command, install: adds.install } } : {}) };
    }));
    // A built-in that is not on this computer is not listed; an added one stays, so it can be removed.
    return rows.filter((r) => r.found || r.custom || r.needs);
  }

  private async write(change: (stored: Stored) => Stored): Promise<LinkedAgentsWriteResult> {
    try {
      let next: Stored = this.stored;
      await this.home.mutateJson(FILE, (current) => {
        next = change(parse(current));
        return { v: 1, ...next };
      });
      this.stored = next;
      this.loaded = true;
      return { ok: true, agents: await this.list() };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }

  async setEnabled(id: string, enabled: boolean): Promise<LinkedAgentsWriteResult> {
    if (!this.loaded) await this.load();
    if (!this.all().some((a) => a.id === id)) return { ok: false, error: 'That agent is no longer in the list.' };
    return this.write((s) => ({ ...s, enabled: [...s.enabled.filter((e) => e !== id), ...(enabled ? [id] : [])] }));
  }

  /** Added switched OFF, like every other row. */
  async add(name: string, commandLine: string): Promise<LinkedAgentsWriteResult> {
    await this.load();
    const label = name.trim().replace(/\s+/g, ' ');
    if (!label || label.length > 40) return { ok: false, error: 'Give it a name of up to 40 characters.' };
    const lower = label.toLowerCase();
    if (this.all().some((a) => a.id.toLowerCase() === lower || a.name.toLowerCase() === lower)) return { ok: false, error: 'That name is already in the list.' };
    const words = splitCommand(commandLine.trim());
    if (!words) return { ok: false, error: 'A quote in the command is not closed.' };
    const [command, ...args] = words;
    if (!command) return { ok: false, error: 'Enter the command that starts it.' };
    if (ANTIGRAVITY.test(path.basename(command))) return { ok: false, error: 'Antigravity can’t be added here. It has its own place under Cloud providers.' };
    if (args.some((a) => SHELL_CHARS.test(a))) return { ok: false, error: 'The command can’t use the characters & | < > ^ %.' };
    if ((await this.find(command)) === null) return { ok: false, error: `“${command}” wasn’t found on this computer.` };
    return this.write((s) => ({ ...s, custom: [...s.custom, { name: label, command, args }] }));
  }

  async remove(id: string): Promise<LinkedAgentsWriteResult> {
    return this.write((s) => ({ enabled: s.enabled.filter((e) => e !== id), custom: s.custom.filter((c) => c.name !== id) }));
  }
}
