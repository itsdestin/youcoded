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
import { DESTRUCTIVE_DENY_LIST, type PermissionRule } from '../../shared/permission-types';
import type { GrantScope } from '../../shared/bash-grant-shapes';
import type { FloorStop, HookEvent } from '../../shared/types';
import type { AgyPermissionAsk } from './host';
import type { AgyAppTools } from './app-tools';

/**
 * ONE switch for client-side "Always allow" for Antigravity chats (NOT yet approved by Destin; flagged in the slice report).
 * ON: a remembered rule auto-answers a later ask (by ACP tool kind + the command / file path), and the card offers
 * "Always allow". OFF: every ask goes to a card and no card offers "Always allow".
 * WHY client-side: agy offers only Allow / Deny (no "always" option in its own ACP), so a remembered grant can only live here.
 */
const AGY_REMEMBERED_ALLOW_ENABLED = false;

/**
 * WHY a bucket of their own: the permission store files rules by folder slug, shared with native chats. An Antigravity "Always allow"
 * must not auto-approve in a native chat of the same folder (different agent, different tools), so its rules are keyed by
 * `antigravity:<folder>`. The stored label (what Settings prints for the entry) reads as that scope.
 */
const agyRuleScope = (cwd: string): string => `antigravity:${cwd}`;

/** The marker the card sends back as `updatedPermissions[0]` when the person chose Always allow (CC-style suggestion). */
const AGY_ALWAYS_ALLOW_SUGGESTION = 'agy:always-allow';

/** Tools whose permission subject is unambiguous (the command line or the file path). Anything else is never remembered. */
const REMEMBERABLE = new Set(['Bash', 'Edit', 'Write']);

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
  /** Default: AGY_REMEMBERED_ALLOW_ENABLED, read per ask. */
  enabled?: () => boolean;
  log?: (message: string, data?: Record<string, unknown>) => void;
}

interface OpenAsk { sessionId: string; ask: AgyPermissionAsk; cwd: string; floorStop?: FloorStop; external: boolean; denyListed: boolean }

/** The first floor below every rule (the same checks native runs): removal of protected folders, secret files, saved
 *  permissions/hooks, admin commands. A floor ask is NEVER auto-answered and NEVER remembered. */
function floorFor(toolName: string, input: Record<string, unknown>, cwd: string): { floorStop?: FloorStop; external: boolean } {
  const home = os.homedir();
  if (toolName === 'Bash' && typeof input.command === 'string') {
    const command = input.command;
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

  private enabled(): boolean { return (this.deps.enabled ?? (() => AGY_REMEMBERED_ALLOW_ENABLED))(); }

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
    const cwd = this.deps.cwdOf(sessionId) ?? os.homedir();
    // WHY first: our own tools have their own rules (a link never asks, a comment outside the project always does), the same ones
    // Claude Code chats get. Silent on allow: no card was published, so there is nothing to clear.
    const own = this.deps.appTools?.judge(sessionId, ask);
    if (own?.action === 'allow') { this.deps.answer(sessionId, ask.requestId, { optionId: this.optionFor(ask, 'allow') }); return; }
    const checked = ask.checkAs ?? ask;
    const floor = floorFor(checked.toolName, checked.toolInput, cwd);
    const floorStop = floor.floorStop;
    const external = floor.external || own?.external === true;
    const subject = subjectOf(ask.toolName, ask.toolInput);
    // WHY computed from the real result: a floor stop or a deny-list match is exactly what native's card calls denyListed (it draws the
    // safety-stop wording). The deny-list is judged with NO remembered rules so a saved grant cannot hide the warning.
    const denyListed = !!floorStop || (subject !== undefined && decidePermission(ask.toolName, subject, { presetRules: [], modeRules: [], denyList: DESTRUCTIVE_DENY_LIST, rememberedRules: [] }, { cwd }).denyListed);
    const open: OpenAsk = { sessionId, ask, cwd, floorStop, external, denyListed };
    this.open.set(ask.requestId, open);
    const rememberable = this.enabled() && REMEMBERABLE.has(ask.toolName) && subject !== undefined && !floorStop && !external;
    if (rememberable) {
      let rules: PermissionRule[] = [];
      try { rules = await this.deps.rulesFor(agyRuleScope(cwd)); } catch (error) { this.deps.log?.('agy remembered rules unreadable; asking', { error: String(error) }); }
      // WHY the same engine and layers as native (no mode rules, the deny-list, then remembered rules on top): a remembered grant
      // beats the deny-list exactly as it does there, and no match is an ask. Floors were judged above and never reach this.
      const verdict = decidePermission(ask.toolName, subject, { presetRules: [], modeRules: [], denyList: DESTRUCTIVE_DENY_LIST, rememberedRules: rules }, { cwd });
      if (verdict.action === 'allow' && this.open.has(ask.requestId)) {
        // WHY silent: no card was ever published for it, so there is nothing for the renderer to clear.
        this.close(ask.requestId, { optionId: this.optionFor(ask, 'allow') }, null);
        return;
      }
    }
    if (!this.open.has(ask.requestId)) return; // the chat ended while the rules were being read
    this.deps.hook(this.requestEvent(open, rememberable));
  }

  private requestEvent(open: OpenAsk, offerAlways: boolean): HookEvent {
    return {
      sessionId: open.sessionId, type: 'PermissionRequest', timestamp: Date.now(),
      payload: {
        _requestId: open.ask.requestId, tool_name: open.ask.toolName, tool_input: open.ask.shownInput, // never `toolInput`: it carries agy's raw arguments a second time
        denyListed: open.denyListed, external: open.external,
        ...(open.ask.specialist ? { specialist: open.ask.specialist } : {}), // the card then nests under the sub-agent that asks
        ...(open.floorStop ? { floorStop: open.floorStop } : {}),
        // WHY the CC-style suggestion: ToolCard offers "Always allow" for a CC ask that carries one, with no renderer change.
        ...(offerAlways ? { permission_suggestions: [AGY_ALWAYS_ALLOW_SUGGESTION] } : {}),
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

  /** Save the rule(s) for an Always allow. Never for a floor, an outside-folder ask, or a tool with no exact subject. */
  private rememberFrom(open: OpenAsk, scope: unknown): void {
    const { toolName, toolInput } = open.ask;
    const subject = subjectOf(toolName, toolInput);
    if (!this.enabled() || !REMEMBERABLE.has(toolName) || subject === undefined || open.floorStop || open.external) return;
    const width: GrantScope = scope === 'wide' || scope === 'folder' ? scope : 'exact';
    for (const rule of rememberedRulesFor(toolName, subject, width, open.cwd)) {
      void this.deps.remember(agyRuleScope(open.cwd), rule).catch((error) => this.deps.log?.('agy remember failed', { error: String(error) }));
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

  /** Cards still waiting, for a screen that opens later. */
  pendingEventsFor(sessionId: string): HookEvent[] {
    return [...this.open.values()].filter((o) => o.sessionId === sessionId)
      .map((o) => this.requestEvent(o, this.enabled() && REMEMBERABLE.has(o.ask.toolName) && !o.floorStop && !o.external && subjectOf(o.ask.toolName, o.ask.toolInput) !== undefined));
  }
}
