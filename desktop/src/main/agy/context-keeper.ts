// One "What the assistant was given" record per Antigravity chat, kept up to date and published on the same push the other engines
// use (native:session-context), so the session record hands it to a phone or a window opened later (session-record.ts liveFill).
//
// WHY its own keeper rather than a one-off publish like Claude Code's: part of what agy was given arrives AFTER the chat opens and can
// change while it runs (the model, effort and mode on every switch; the window and the offered commands once agy sends them). The
// disk half is scanned once per start or resume — it is what the chat STARTED with, as for Claude Code — and the live half is merged
// in whenever agy reports something new. A record is published only when what the panel would show actually changed.
import os from 'node:os';
import type { SessionContext } from '../../shared/types';
import type { AgyConfigState } from '../../shared/agy-model-types';
import type { AcpCommand, AcpSessionSetup } from './acp-types';
import { agyContextFile, buildAgyContext, type AgyDisk, type AgyLive, type AgyPluginInfo } from './agy-context';
import { failureKind } from './helpers';

export interface AgyContextDeps {
  /** The disk scan, run off the main thread (session-discovery worker). */
  scan(cwd: string, home: string, plugins: AgyPluginInfo[]): Promise<AgyDisk>;
  /** agy's own plugin list (`agy plugin list --json`) as seen from the chat's folder; null = it could not be had.
   *  WHY the folder: agy also finds plugins in the project's own `.agents/plugins/` (plugins.md), which a list run elsewhere misses. */
  listPlugins(cwd: string): Promise<AgyPluginInfo[] | null>;
  /** The home folder agy runs with (tests: a temp one). Default: this user's. */
  home?: string;
}

/** The side updates this keeper reads; the manager passes every one and the rest are ignored. */
type SideLike = { kind: string } & Partial<{ commands: AcpCommand[]; size: number; currentModeId: string } & AgyConfigState>;

interface ChatContext {
  live: AgyLive; modes: Array<{ value: string; name: string }>; disk?: AgyDisk; plugins: AgyPluginInfo[] | null; appServers: string[]; key: string; run: number;
  /** How to look for newly offered names (set by describe): a skill added mid-chat. */
  again?: (names: string[]) => void;
  /** Offered names a rescan was already run for, so one unmatched built-in command never causes a second scan. */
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

  /** A start or resume begins: what an earlier process reported no longer counts. WHY the last scan is kept: the record already on
   *  screen names its files, and its rows must keep opening them (never "not found", never another engine's file) until the new
   *  scan replaces it — also when the start or resume fails. */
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

  /** Every side update of the chat: the ones that change what it was given are kept, the rest ignored. */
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

  /** agy offers a name no scanned folder holds: scan once more, in case it was added after the chat started. Once per name. */
  private rescanForNew(chat: ChatContext): void {
    if (!chat.disk || !chat.again || !chat.live.commands) return;
    const known = new Set(chat.disk.skills.map((s) => s.name));
    const fresh = chat.live.commands.map((c) => c.name).filter((n) => !known.has(n) && !chat.askedFor.has(n));
    if (fresh.length === 0) return;
    for (const n of fresh) chat.askedFor.add(n);
    chat.again(fresh);
  }

  /**
   * Find the skills behind names agy offered after the chat started, and ADD them to the record. WHY only add: the record says what the
   * chat STARTED with, so its rules files, hooks, add-ons, plugins and earlier skills stay as the start scan found them, even if a file
   * changed since. WHY the plugin list only when still needed: the start's list is reused first; only a name it cannot place (perhaps a
   * plugin installed mid-chat) asks agy once more, and even then only that plugin's skill is added.
   */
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

  /** agy's own name for a mode ("Default", "Plan"), else its id. */
  private modeName(chat: ChatContext, id: string): string { return chat.modes.find((m) => m.value === id)?.name || id; }

  /**
   * Scan what the chat started with and publish the record. Never throws: a chat without this panel still works. `open()` is asked
   * again after each wait, so a chat closed (or restarted) meanwhile publishes nothing stale.
   */
  async describe(sessionId: string, cwd: string, appServers: string[], open: () => boolean): Promise<void> {
    const chat = this.chats.get(sessionId);
    if (!chat) return;
    const run = chat.run;
    const current = () => open() && this.chats.get(sessionId)?.run === run;
    chat.again = (names) => { void this.addSkills(sessionId, cwd, names, current); };
    try {
      // WHY the plugin list first: the scan reads each enabled plugin's skills and rules from the folders agy names for them.
      const plugins = await this.deps.listPlugins(cwd).catch((error: unknown) => {
        // The panel then leaves plugins out rather than say "none"; logged so a changed agy shows up in the field log.
        this.log?.('antigravity plugin list could not be read', { sessionId, error: failureKind(error) });
        return null;
      });
      if (!current()) return;
      const disk = await this.deps.scan(cwd, this.deps.home ?? os.homedir(), plugins ?? []);
      if (!current()) return;
      Object.assign(chat, { plugins, disk, appServers });
      // WHY marked, not rescanned: this scan is newer than every name offered so far, so a name it did not find (agy's own command,
      // or a place the scan does not look) would not be found by another one either.
      for (const c of chat.live.commands ?? []) chat.askedFor.add(c.name);
      this.republish(sessionId);
    } catch (error) {
      this.log?.('antigravity chat context could not be described', { sessionId, error: failureKind(error) });
    }
  }

  private republish(sessionId: string): void {
    const chat = this.chats.get(sessionId);
    if (!chat?.disk) return; // WHY nothing before the scan: a record with no files would say "no rules" about a chat that has some
    const context = buildAgyContext(chat.disk, chat.plugins, chat.live, chat.appServers);
    const key = JSON.stringify(context);
    if (key === chat.key) return;
    chat.key = key;
    this.publish(sessionId, context);
  }

  /** Whether this keeper has ever described the chat (kept after its process ends, until the chat is closed). */
  knows(sessionId: string): boolean { return this.chats.has(sessionId); }

  /** The file behind a row of this chat's panel: undefined = not an Antigravity chat this keeper knows, null = no such row. */
  file(sessionId: string, kind: 'project' | 'user' | 'skill', id: string | undefined): string | null | undefined {
    const chat = this.chats.get(sessionId);
    if (!chat) return undefined;
    return chat.disk ? agyContextFile(chat.disk, kind, id) : null;
  }
}
