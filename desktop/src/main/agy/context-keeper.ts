// One "What the assistant was given" record per Antigravity chat, on the shared native:session-context push. The disk half is scanned
// once per start/resume (what the chat STARTED with); the live half (model, mode, window, commands) merges in as agy reports it.
// Published only when what the panel shows changes.
import os from 'node:os';
import type { SessionContext } from '../../shared/types';
import type { AgyConfigState } from '../../shared/agy-model-types';
import type { AcpCommand, AcpSessionSetup } from './acp-types';
import { agyContextFile, buildAgyContext, type AgyDisk, type AgyLive, type AgyPluginInfo } from './agy-context';
import { failureKind } from './helpers';

export interface AgyContextDeps {
  /** The disk scan, run off the main thread (session-discovery worker). */
  scan(cwd: string, home: string, plugins: AgyPluginInfo[]): Promise<AgyDisk>;
  /** Null = could not be had. Run from the chat's folder, or project plugins (`.agents/plugins/`) are missed. */
  listPlugins(cwd: string): Promise<AgyPluginInfo[] | null>;
  /** The home folder agy runs with (tests: a temp one). Default: this user's. */
  home?: string;
}

/** The side updates read here; the rest are ignored. */
type SideLike = { kind: string } & Partial<{ commands: AcpCommand[]; size: number; currentModeId: string } & AgyConfigState>;

interface ChatContext {
  live: AgyLive; modes: Array<{ value: string; name: string }>; disk?: AgyDisk; plugins: AgyPluginInfo[] | null; appServers: string[]; key: string; run: number;
  /** How to look for newly offered names (set by describe): a skill added mid-chat. */
  again?: (names: string[]) => void;
  /** Names already rescanned for, so an unmatched built-in command never scans twice. */
  askedFor: Set<string>;
}

/** The plan name agy sends with a new conversation (`_meta.antigravity.tier.name`, recorded from 1.5.32 on). */
export function planOf(setup: AcpSessionSetup | null | undefined): string | undefined {
  const tier = (setup?._meta as { antigravity?: { tier?: { name?: unknown } } } | undefined)?.antigravity?.tier;
  return tier && typeof tier.name === 'string' && tier.name ? tier.name : undefined;
}

export class AgyContextKeeper {
  private readonly chats = new Map<string, ChatContext>();
  private runs = 0;

  constructor(private readonly deps: AgyContextDeps, private readonly publish: (sessionId: string, context: SessionContext) => void,
    private readonly log?: (message: string, data?: Record<string, unknown>) => void) {}

  /** Forget the earlier process's reports but keep the last scan, so rows on screen still open until (or unless) a new scan lands. */
  reset(sessionId: string): void {
    const before = this.chats.get(sessionId);
    this.chats.set(sessionId, { live: {}, modes: [], plugins: before?.plugins ?? null, appServers: before?.appServers ?? [], key: before?.key ?? '', run: ++this.runs, askedFor: new Set(), ...(before?.disk ? { disk: before.disk } : {}) });
  }

  forget(sessionId: string): void { this.chats.delete(sessionId); }

  /** agy answered `initialize` (its version) or `session/new`/resume (its plan name). */
  noteEngine(sessionId: string, facts: { version?: string; plan?: string }): void {
    const chat = this.chats.get(sessionId);
    if (!chat) return;
    if (facts.version) chat.live.version = facts.version;
    if (facts.plan) chat.live.plan = facts.plan;
    this.republish(sessionId);
  }

  noteSide(sessionId: string, update: SideLike): void {
    const chat = this.chats.get(sessionId);
    if (!chat) return;
    if (update.kind === 'config' && update.family) {
      chat.live.model = update.family.name || update.family.id;
      chat.live.effort = update.level?.name;
      if (update.modes) chat.modes = update.modes;
      if (update.mode) chat.live.mode = this.modeName(chat, update.mode);
    } else if (update.kind === 'mode' && update.currentModeId) chat.live.mode = this.modeName(chat, update.currentModeId);
    else if (update.kind === 'usage' && typeof update.size === 'number' && update.size > 0) chat.live.window = update.size;
    else if (update.kind === 'commands' && Array.isArray(update.commands)) { chat.live.commands = update.commands; this.rescanForNew(chat); }
    else return;
    this.republish(sessionId);
  }

  /** An offered name no scanned folder holds may be a skill added mid-chat: scan once per name. */
  private rescanForNew(chat: ChatContext): void {
    if (!chat.disk || !chat.again || !chat.live.commands) return;
    const known = new Set(chat.disk.skills.map((s) => s.name));
    const fresh = chat.live.commands.map((c) => c.name).filter((n) => !known.has(n) && !chat.askedFor.has(n));
    if (fresh.length === 0) return;
    for (const n of fresh) chat.askedFor.add(n);
    chat.again(fresh);
  }

  /** ADDS skills only: the rest of the record stays as the chat started. The plugin list is re-asked only for a name the start's
   *  list cannot place. */
  private async addSkills(sessionId: string, cwd: string, names: string[], current: () => boolean): Promise<void> {
    const home = this.deps.home ?? os.homedir();
    const wanted = new Set(names);
    const take = (found: AgyDisk) => {
      const chat = this.chats.get(sessionId);
      if (!chat?.disk) return;
      const have = new Set(chat.disk.skills.map((sk) => sk.name));
      const added = found.skills.filter((sk) => wanted.has(sk.name) && !have.has(sk.name));
      if (added.length === 0) return;
      chat.disk = { ...chat.disk, skills: [...chat.disk.skills, ...added] };
      for (const sk of added) wanted.delete(sk.name);
    };
    try {
      const chat = this.chats.get(sessionId);
      if (!chat) return;
      const first = await this.deps.scan(cwd, home, chat.plugins ?? []);
      if (!current()) return;
      take(first);
      if (wanted.size > 0) {
        const plugins = await this.deps.listPlugins(cwd).catch((error: unknown) => {
          this.log?.('antigravity plugin list could not be read', { sessionId, error: failureKind(error) });
          return null;
        });
        if (!current()) return;
        if (!plugins) { this.republish(sessionId); return; }
        const second = await this.deps.scan(cwd, home, plugins);
        if (!current()) return;
        take(second);
      }
      this.republish(sessionId);
    } catch (error) {
      this.log?.('antigravity chat context could not be described', { sessionId, error: failureKind(error) });
    }
  }

  /** agy's name for a mode, else its id. */
  private modeName(chat: ChatContext, id: string): string { return chat.modes.find((m) => m.value === id)?.name || id; }

  /** Never throws. `open()` is re-asked after each wait so a closed or restarted chat publishes nothing stale. */
  async describe(sessionId: string, cwd: string, appServers: string[], open: () => boolean): Promise<void> {
    const chat = this.chats.get(sessionId);
    if (!chat) return;
    const run = chat.run;
    const current = () => open() && this.chats.get(sessionId)?.run === run;
    chat.again = (names) => { void this.addSkills(sessionId, cwd, names, current); };
    try {
      // Plugins first: the scan reads their skills and rules.
      const plugins = await this.deps.listPlugins(cwd).catch((error: unknown) => {
        // The panel omits plugins rather than say "none".
        this.log?.('antigravity plugin list could not be read', { sessionId, error: failureKind(error) });
        return null;
      });
      if (!current()) return;
      const disk = await this.deps.scan(cwd, this.deps.home ?? os.homedir(), plugins ?? []);
      if (!current()) return;
      Object.assign(chat, { plugins, disk, appServers });
      // This scan is newer than every offered name, so rescanning for these would find nothing.
      for (const c of chat.live.commands ?? []) chat.askedFor.add(c.name);
      this.republish(sessionId);
    } catch (error) {
      this.log?.('antigravity chat context could not be described', { sessionId, error: failureKind(error) });
    }
  }

  private republish(sessionId: string): void {
    const chat = this.chats.get(sessionId);
    if (!chat?.disk) return; // a record with no files would claim "no rules" before the scan
    const context = buildAgyContext(chat.disk, chat.plugins, chat.live, chat.appServers);
    const key = JSON.stringify(context);
    if (key === chat.key) return;
    chat.key = key;
    this.publish(sessionId, context);
  }

  /** True from first describe until the chat is closed. */
  knows(sessionId: string): boolean { return this.chats.has(sessionId); }

  /** undefined = not an Antigravity chat known here; null = no such row. */
  file(sessionId: string, kind: 'project' | 'user' | 'skill', id: string | undefined): string | null | undefined {
    const chat = this.chats.get(sessionId);
    if (!chat) return undefined;
    return chat.disk ? agyContextFile(chat.disk, kind, id) : null;
  }
}
