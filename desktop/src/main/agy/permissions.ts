// Antigravity permission cards: turns the host's ACP permission ask into the SAME `hook:event` PermissionRequest shape the
// native broker publishes (so hook-dispatcher / ToolCard draw it unchanged), and turns the card's answer back into an ACP option.
// Standalone and injected (no IPC, no Electron): AgyManager owns one and wires it to the real publishers.
import os from 'node:os';
import { adminCommandVerdict } from '../harness/tools/admin-command';
import { destructiveRmVerdict } from '../harness/tools/rm-target';
import { secretPathVerdict } from '../harness/tools/bash-secret-paths';
import { protectedConfigStop } from '../harness/tools/protected-config-bash';
import { checkPathGuard } from '../harness/tools/guards';
import { decidePermission } from '../harness/permission-engine';
import { rememberedRulesFor } from '../harness/harness-session';
import { agyRuleScope, fromSubAgent, grantTargetOf, singledOut, strictShell, type GrantTarget } from './grants';
import { DESTRUCTIVE_DENY_LIST, type PermissionRule } from '../../shared/permission-types';
import { agyGrantOptions } from '../../shared/agy-grant-options';
import type { GrantScope } from '../../shared/bash-grant-shapes';
import type { FloorStop, HookEvent } from '../../shared/types';
import type { AgyPermissionAsk } from './host';
import type { AgyAppTools } from './app-tools';

/** The marker the card sends back as `updatedPermissions[0]` when the person chose Always allow (CC-style suggestion). */
const AGY_ALWAYS_ALLOW_SUGGESTION = 'agy:always-allow';

export type AgyAnswer = { optionId: string } | 'cancelled';

export interface AgyPermissionDeps {
  /** Send the answer to the host. Returns false when the ask is already closed. */
  answer(sessionId: string, requestId: string, answer: AgyAnswer): boolean;
  hook(event: HookEvent): void;
  cwdOf(sessionId: string): string | undefined;
  /** Rules saved for this folder (disk), read afresh on EVERY ask so a revoke in Settings takes effect at once. */
  rulesFor(cwd: string): Promise<PermissionRule[]>;
  remember(cwd: string, rule: PermissionRule): Promise<void>;
  /** Judges asks for YouCoded's own tools by the rules Claude Code chats use. Absent = every one is an ordinary card. */
  appTools?: Pick<AgyAppTools, 'judge' | 'answered' | 'expired'>;
  log?: (message: string, data?: Record<string, unknown>) => void;
}

interface OpenAsk { sessionId: string; /** The card is on screen. False while a saved answer may still settle it unseen. */ shown: boolean; ask: AgyPermissionAsk; cwd: string; floorStop?: FloorStop; external: boolean; denyListed: boolean; /** What "Always allow" on this card would cover; null = not offered. */ grant: GrantTarget | null }

/** A longer command is not given to native's checks: some of them take seconds on one. */
export const MAX_FLOOR_READ = 10_000;
/**
 * Can native's checks read this command in a moment? WHY asked: they run in the app's main process before any card is drawn, and they turn
 * wildcards into regular expressions (bash-secret-paths.ts) and read every `$(` again from inside: 24 stars, or thousands of `$(`, stop the
 * whole app. WHY stars are counted between spaces: a file name they compare with has no space, so stars on both sides of one cannot add up,
 * unless the space is inside a set (`[ a]`).
 */
export function floorsCanRead(command: string): boolean {
  const stars = (text: string) => text.split('*').length - 1;
  return command.length <= MAX_FLOOR_READ && command.split(/\$\(|`/).length <= 40
    && (command.includes('[') ? [command] : command.split(/\s+/)).every((run) => stars(run) <= 5);
}

/** The command as the "always asks" list reads it: each blank run as one. WHY: that list looks at every blank from every other (subject-glob.ts). It can only match more this way. */
export const forDenyList = (command: string): string => command.replace(/\s+/g, (run) => (/[\n\r]/.test(run) ? '\n' : ' '));

/** The first floor below every rule (the same checks native runs): removal of protected folders, secret files, saved
 *  permissions/hooks, admin commands. A floor ask is NEVER auto-answered and NEVER remembered. */
function floorFor(toolName: string, input: Record<string, unknown>, cwd: string): { floorStop?: FloorStop; external: boolean; /** Not checked, so never remembered. */ unread?: true } {
  const home = os.homedir();
  if (toolName === 'Bash' && typeof input.command === 'string') {
    const command = input.command;
    if (!floorsCanRead(command)) return { external: false, unread: true };
    if (adminCommandVerdict(command)) return { floorStop: 'admin', external: false };
    const rm = destructiveRmVerdict(command, { cwd, home });
    if (rm) return { floorStop: rm.kind, external: false };
    const secret = secretPathVerdict(command, { cwd, home });
    if (secret) return { floorStop: secret.kind, external: false };
    return { floorStop: protectedConfigStop('Bash', command, cwd, true), external: false };
  }
  if (toolName === 'Edit' || toolName === 'Write' || toolName === 'Read') {
    // WHY unknown target = outside the folder: agy named no path, so nothing can be checked against the folder or the secret guard.
    // Treated as external (no Always allow, a plain card), never as "inside and fine".
    if (typeof input.file_path !== 'string' || input.file_path === '') return { external: true };
    const guard = checkPathGuard(input.file_path, cwd);
    if (guard.kind === 'deny') return { floorStop: 'secret-path', external: false };
    const config = protectedConfigStop(toolName, input.file_path, cwd, false);
    if (config) return { floorStop: config, external: false };
    return { external: guard.kind === 'external' };
  }
  return { external: false };
}

/** The permission-engine subject for a tool call, or undefined when the tool has none we can state exactly. */
function subjectOf(toolName: string, input: Record<string, unknown>): string | undefined {
  // WHY '' is no subject: an empty command or path names nothing, so a rule saved or matched on it would cover an unknown target.
  if (toolName === 'Bash') return typeof input.command === 'string' && input.command.trim() !== '' ? input.command : undefined;
  if (toolName === 'Edit' || toolName === 'Write') return typeof input.file_path === 'string' && input.file_path !== '' ? input.file_path : undefined;
  return undefined;
}

export class AgyPermissions {
  private readonly open = new Map<string, OpenAsk>();
  constructor(private readonly deps: AgyPermissionDeps) {}

  /** The option to select for a plain Allow / Deny. By ACP kind first; the recorded ids ('allow' / 'deny') as the fallback. */
  private optionFor(ask: AgyPermissionAsk, want: 'allow' | 'deny'): string {
    const kind = want === 'allow' ? 'allow_once' : 'reject_once';
    return ask.options.find((o) => o.kind === kind)?.optionId ?? want;
  }

  /** A permission ask from the host: auto-answer from a remembered rule, else publish a card. */
  async onAsk(sessionId: string, ask: AgyPermissionAsk): Promise<void> {
    try {
      await this.judge(sessionId, ask);
    } catch (error) {
      // WHY answer cancelled: the caller fires this and forgets it, so a throw (a verdict check, a publisher) left agy waiting on a card
      // that was never drawn, forever. `cancelled` is the one reply that is always valid and allows nothing.
      this.deps.log?.('agy permission ask failed; answered cancelled', { error: String(error instanceof Error ? error.message : error).slice(0, 200) });
      // WHY a second guard: the same broken publisher can throw again from close()'s expiry event; close() has already removed the ask
      // and answered agy by then, so the failure only needs logging - an escape here would be an unhandled rejection (the caller is `void`).
      try {
        if (!this.close(ask.requestId, 'cancelled', 'PermissionExpired')) this.deps.answer(sessionId, ask.requestId, 'cancelled');
      } catch (again) {
        this.deps.log?.('agy permission expiry could not be published', { error: String(again instanceof Error ? again.message : again).slice(0, 200) });
      }
    }
  }

  private async judge(sessionId: string, ask: AgyPermissionAsk): Promise<void> {
    const known = this.deps.cwdOf(sessionId);
    const cwd = known ?? os.homedir();
    // WHY first: our own tools have their own rules (a link never asks, a comment outside the project always does), the same ones
    // Claude Code chats get. Silent on allow: no card was published, so there is nothing to clear.
    const own = this.deps.appTools?.judge(sessionId, ask);
    if (own?.action === 'allow') { this.deps.answer(sessionId, ask.requestId, { optionId: this.optionFor(ask, 'allow') }); return; }
    const checked = ask.checkAs ?? ask;
    const { floorStop, unread, ...floor } = floorFor(checked.toolName, checked.toolInput, cwd);
    const external = floor.external || own?.external === true;
    const subject = subjectOf(ask.toolName, ask.toolInput);
    const context = { cwd, powershell: strictShell() };
    // WHY computed from the real result: a floor stop or a deny-list match is exactly what native's card calls denyListed (it draws the
    // safety-stop wording). The deny-list is judged with NO remembered rules so a saved grant cannot hide the warning.
    const denyListed = !!floorStop || (subject !== undefined && decidePermission(ask.toolName, ask.toolName === 'Bash' ? forDenyList(subject) : subject, { presetRules: [], modeRules: [], denyList: DESTRUCTIVE_DENY_LIST, rememberedRules: [] }, context).denyListed);
    // WHY never when `own`: YouCoded's own tools keep their own rules, and a saved answer must not stand in for them.
    const grant = own || floorStop || external || unread || singledOut(ask.meta) ? null : this.grantFor(ask, known);
    const open: OpenAsk = { sessionId, shown: false, ask, cwd, floorStop, external, denyListed, grant: fromSubAgent(ask.call) ? null : grant };
    this.open.set(ask.requestId, open);
    if (grant) {
      let rules: PermissionRule[] = [];
      try { rules = await this.deps.rulesFor(agyRuleScope(cwd)); } catch (error) { this.deps.log?.('agy remembered rules unreadable; asking', { error: String(error) }); }
      // WHY the same engine and layers as native (no mode rules, the deny-list, then remembered rules on top): a remembered grant
      // beats the deny-list exactly as it does there, and no match is an ask. Floors were judged above and never reach this.
      const verdict = decidePermission(grant.toolName, grant.subject, { presetRules: [], modeRules: [], denyList: DESTRUCTIVE_DENY_LIST, rememberedRules: rules }, context);
      // WHY downloadGuard asks: that rule holds only while the app itself runs the download and checks every redirect; agy runs this one.
      if (verdict.action === 'allow' && !verdict.downloadGuard && this.open.has(ask.requestId)) {
        // WHY silent: no card was ever published for it, so there is nothing for the renderer to clear.
        this.close(ask.requestId, { optionId: this.optionFor(ask, 'allow') }, null);
        return;
      }
    }
    if (!this.open.has(ask.requestId)) return; // the chat ended while the rules were being read
    open.shown = true;
    this.deps.hook(this.requestEvent(open));
  }

  /** What an "Always allow" on this ask would cover, or null when it must not be offered. */
  private grantFor(ask: AgyPermissionAsk, cwd: string | undefined): GrantTarget | null {
    const target = grantTargetOf(ask.call, cwd);
    if (!target || target.toolName !== ask.toolName) return null;
    // WHY the same subject the floors and the card read: a grant about anything else would not be what the person saw.
    if (target.subject !== undefined && target.subject !== subjectOf(ask.toolName, ask.toolInput)) return null;
    // Empty = the native rules say this command can never be remembered (a bare `git push`).
    return this.rulesOf(target, 'exact', cwd).length > 0 ? target : null;
  }

  /** The rules one of the card's choices stands for. WHY commands go through agyGrantOptions: only a choice the card drew may be saved. */
  private rulesOf({ toolName, subject }: GrantTarget, width: GrantScope, cwd: string | undefined): PermissionRule[] {
    if (toolName !== 'Bash' || subject === undefined) return rememberedRulesFor(toolName, subject, width, cwd);
    const options = agyGrantOptions(subject);
    const picked = options.find((o) => o.scope === width) ?? options[0]; // a width that was not offered falls back to the narrowest
    return picked ? [picked.rule] : [];
  }

  private requestEvent(open: OpenAsk): HookEvent {
    return {
      sessionId: open.sessionId, type: 'PermissionRequest', timestamp: Date.now(),
      payload: {
        _requestId: open.ask.requestId, tool_name: open.ask.toolName, tool_input: open.ask.shownInput, // never `toolInput`: it carries agy's raw arguments a second time
        denyListed: open.denyListed, external: open.external,
        ...(open.ask.specialist ? { specialist: open.ask.specialist } : {}), // the card then nests under the sub-agent that asks
        ...(open.floorStop ? { floorStop: open.floorStop } : {}),
        // WHY the CC-style suggestion: ToolCard offers "Always allow" for a CC ask that carries one, with no renderer change.
        ...(open.grant ? { permission_suggestions: [AGY_ALWAYS_ALLOW_SUGGESTION] } : {}),
      },
    };
  }

  /** The card's answer (permission:respond). False for an id that is not an open Antigravity ask. */
  respond(requestId: string, decision: Record<string, unknown>): boolean {
    const open = this.open.get(requestId);
    if (!open) return false;
    const inner = (decision.decision as Record<string, unknown> | undefined) ?? decision;
    const behavior = inner.behavior;
    this.deps.appTools?.answered(requestId, decision);
    // WHY anything else is `cancelled`: an unknown answer must allow nothing; cancelled is the one reply that is always valid.
    if (behavior !== 'allow' && behavior !== 'deny') return this.close(requestId, 'cancelled', 'PermissionResolved');
    if (behavior === 'allow' && Array.isArray(decision.updatedPermissions) && decision.updatedPermissions.includes(AGY_ALWAYS_ALLOW_SUGGESTION)) {
      this.rememberFrom(open, decision.grantScope);
    }
    return this.close(requestId, { optionId: this.optionFor(open.ask, behavior) }, 'PermissionResolved');
  }

  /** Save the rule(s) for an Always allow. `scope` is only which of the card's choices was picked; the rule is built here. */
  private rememberFrom({ grant, cwd }: OpenAsk, scope: unknown): void {
    if (!grant) return;
    const width: GrantScope = scope === 'wide' || scope === 'folder' ? scope : 'exact';
    for (const rule of this.rulesOf(grant, width, cwd)) {
      // WHY 'glob' on a whole-tool rule: the store reads a rule without a `match` back as "exactly this text", and a rule with no text then
      // matches nothing. (A native chat keeps its own copy in memory, so it only forgets such an answer once the app is restarted.)
      void this.deps.remember(agyRuleScope(cwd), rule.pattern === undefined ? { ...rule, match: 'glob' } : rule).catch((error) => this.deps.log?.('agy remember failed', { error: String(error) }));
    }
  }

  private close(requestId: string, answer: AgyAnswer, type: 'PermissionResolved' | 'PermissionExpired' | null): boolean {
    const open = this.open.get(requestId);
    if (!open) return false;
    this.open.delete(requestId);
    if (type === 'PermissionExpired') this.deps.appTools?.expired(requestId);
    const delivered = this.deps.answer(open.sessionId, requestId, answer);
    // WHY emitted for every removal: the card and a phone's replay buffer purge on this (same as the native broker).
    if (type) this.deps.hook({ sessionId: open.sessionId, type, payload: { _requestId: requestId }, timestamp: Date.now() });
    return delivered;
  }

  /** Chat ended or its process died: every open card for it is expired (the host already answered agy `cancelled`). */
  cancelSession(sessionId: string): void {
    for (const [id, open] of [...this.open]) if (open.sessionId === sessionId) this.close(id, 'cancelled', 'PermissionExpired');
  }

  /** Is a card of this chat on screen, waiting for the person? */
  cardShown(sessionId: string): boolean { return [...this.open.values()].some((o) => o.sessionId === sessionId && o.shown); }

  /** Cards still waiting, for a screen that opens later. */
  pendingEventsFor(sessionId: string): HookEvent[] {
    return [...this.open.values()].filter((o) => o.sessionId === sessionId)
      .map((o) => this.requestEvent(o));
  }
}
