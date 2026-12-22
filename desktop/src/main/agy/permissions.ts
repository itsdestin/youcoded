// Turns agy's permission ask into the same `hook:event` PermissionRequest the native broker publishes, and the card's answer back
// into an ACP option.
import os from 'node:os';
import { judgeCommand } from '../harness/tools/command-judgement';
import { protectedConfigStop } from '../harness/tools/protected-config-bash';
import { checkPathGuard } from '../harness/tools/guards';
import { decidePermission } from '../harness/permission-engine';
import { rememberedRulesFor } from '../harness/harness-session';
import { agyRuleScope, fromSubAgent, grantTargetOf, singledOut, strictShell, type GrantTarget } from './grants';
import type { Allowance } from '../../shared/work-limit';
import { DESTRUCTIVE_DENY_LIST, type PermissionRule } from '../../shared/permission-types';
import { AGY_NO_SITE_CHOICE, agyGrantOptions } from '../../shared/agy-grant-options';
import type { GrantScope } from '../../shared/bash-grant-shapes';
import type { FloorStop, HookEvent } from '../../shared/types';
import type { AgyPermissionAsk } from './host';
import type { AgyAppTools } from './app-tools';
import { failureKind } from './helpers';

/** Comes back as `updatedPermissions[0]` when Always allow was chosen. */
const AGY_ALWAYS_ALLOW_SUGGESTION = 'agy:always-allow';

export type AgyAnswer = { optionId: string } | 'cancelled';

export interface AgyPermissionDeps {
  /** False when the ask is already closed. */
  answer(sessionId: string, requestId: string, answer: AgyAnswer): boolean;
  hook(event: HookEvent): void;
  cwdOf(sessionId: string): string | undefined;
  /** Read afresh on every ask, so a revoke takes effect at once. */
  rulesFor(cwd: string): Promise<PermissionRule[]>;
  remember(cwd: string, rule: PermissionRule): Promise<void>;
  /** Judges YouCoded's own tools by Claude Code chats' rules. */
  appTools?: Pick<AgyAppTools, 'judge' | 'answered' | 'expired'>;
  log?: (message: string, data?: Record<string, unknown>) => void;
}

interface OpenAsk { sessionId: string; /** The card is on screen. False while a saved answer may still settle it unseen. */ shown: boolean; ask: AgyPermissionAsk; cwd: string; floorStop?: FloorStop; external: boolean; denyListed: boolean; /** What "Always allow" on this card would cover; null = not offered. */ grant: GrantTarget | null }

/** Native's floor checks, below every rule. A floor ask is never auto-answered or remembered. */
function floorFor(toolName: string, input: Record<string, unknown>, cwd: string): { readonly floorStop?: FloorStop; external: boolean; work?: Allowance } {
  if (toolName === 'Bash' && typeof input.command === 'string') {
    const judged = judgeCommand(input.command, { cwd, home: os.homedir() });
    return { get floorStop() { return judged.admin ? 'admin' : judged.floor; }, external: false, work: judged.work };
  }
  if (toolName === 'Edit' || toolName === 'Write' || toolName === 'Read') {
    // No path named = nothing can be checked, so treated as outside the folder.
    if (typeof input.file_path !== 'string' || input.file_path === '') return { external: true };
    const guard = checkPathGuard(input.file_path, cwd);
    if (guard.kind === 'deny') return { floorStop: 'secret-path', external: false };
    const config = protectedConfigStop(toolName, input.file_path, cwd, false);
    if (config) return { floorStop: config, external: false };
    return { external: guard.kind === 'external' };
  }
  return { external: false };
}

/** Undefined when none can be stated exactly. */
function subjectOf(toolName: string, input: Record<string, unknown>): string | undefined {
  // '' names nothing: a rule on it would cover an unknown target.
  if (toolName === 'Bash') return typeof input.command === 'string' && input.command.trim() !== '' ? input.command : undefined;
  if (toolName === 'Edit' || toolName === 'Write') return typeof input.file_path === 'string' && input.file_path !== '' ? input.file_path : undefined;
  return undefined;
}

export class AgyPermissions {
  private readonly open = new Map<string, OpenAsk>();
  constructor(private readonly deps: AgyPermissionDeps) {}

  /** By ACP kind, the recorded ids as fallback. */
  private optionFor(ask: AgyPermissionAsk, want: 'allow' | 'deny'): string {
    const kind = want === 'allow' ? 'allow_once' : 'reject_once';
    return ask.options.find((o) => o.kind === kind)?.optionId ?? want;
  }

  async onAsk(sessionId: string, ask: AgyPermissionAsk): Promise<void> {
    try {
      await this.judge(sessionId, ask);
    } catch (error) {
      // The caller does not await: a throw would leave agy waiting on a card never drawn.
      this.deps.log?.('agy permission ask failed; answered cancelled', { error: failureKind(error) });
      // close() may throw from its expiry event too, after already answering agy.
      try {
        if (!this.close(ask.requestId, 'cancelled', 'PermissionExpired')) this.deps.answer(sessionId, ask.requestId, 'cancelled');
      } catch (again) {
        this.deps.log?.('agy permission expiry could not be published', { error: failureKind(again) });
      }
    }
  }

  private async judge(sessionId: string, ask: AgyPermissionAsk): Promise<void> {
    const known = this.deps.cwdOf(sessionId);
    const cwd = known ?? os.homedir();
    // Our own tools have their own rules; an allow publishes no card.
    const own = this.deps.appTools?.judge(sessionId, ask);
    if (own?.action === 'allow') { this.deps.answer(sessionId, ask.requestId, { optionId: this.optionFor(ask, 'allow') }); return; }
    const checked = ask.checkAs ?? ask;
    const stop = floorFor(checked.toolName, checked.toolInput, cwd);
    const { work } = stop;
    const external = stop.external || own?.external === true;
    const subject = subjectOf(ask.toolName, ask.toolInput);
    const context = { cwd, powershell: strictShell() };
    // denyListed draws the safety-stop wording; judged without remembered rules so a grant cannot hide the warning.
    const inList = (subject !== undefined && decidePermission(ask.toolName, subject, { presetRules: [], modeRules: [], denyList: DESTRUCTIVE_DENY_LIST, rememberedRules: [] }, context, work).denyListed);
    const floorStop = stop.floorStop; // asked after the list, which may have used up the work (command-judgement.ts)
    const denyListed = !!floorStop || inList;
    // A saved answer never stands in for our own tools' rules.
    const grant = own || floorStop || external || singledOut(ask.meta) ? null : this.grantFor(ask, known);
    const open: OpenAsk = { sessionId, shown: false, ask, cwd, floorStop, external, denyListed, grant: fromSubAgent(ask.call) ? null : grant };
    this.open.set(ask.requestId, open);
    if (grant) {
      let rules: PermissionRule[] = [];
      try { rules = await this.deps.rulesFor(agyRuleScope(cwd)); } catch (error) { this.deps.log?.('agy remembered rules unreadable; asking', { error: failureKind(error) }); }
      // Same engine and layers as native: a remembered grant beats the deny-list.
      const verdict = decidePermission(grant.toolName, grant.subject, { presetRules: [], modeRules: [], denyList: DESTRUCTIVE_DENY_LIST, rememberedRules: rules }, context, work);
      if (stop.floorStop !== floorStop) Object.assign(open, { floorStop: stop.floorStop, denyListed: true, grant: null }); // the saved rules used it up
      // downloadGuard holds only while the app itself runs the download; agy runs this one.
      if (verdict.action === 'allow' && !verdict.downloadGuard && this.open.has(ask.requestId)) {
        // No card was published.
        this.close(ask.requestId, { optionId: this.optionFor(ask, 'allow') }, null);
        return;
      }
    }
    if (!this.open.has(ask.requestId)) return; // the chat ended while the rules were being read
    open.shown = true;
    this.deps.hook(this.requestEvent(open));
  }

  /** Null when "Always allow" must not be offered. */
  private grantFor(ask: AgyPermissionAsk, cwd: string | undefined): GrantTarget | null {
    const target = grantTargetOf(ask.call, cwd);
    if (!target || target.toolName !== ask.toolName) return null;
    // The grant must be about the subject the card showed.
    if (target.subject !== undefined && target.subject !== subjectOf(ask.toolName, ask.toolInput)) return null;
    // No rules = native says this can never be remembered.
    return this.rulesOf(target, 'exact', cwd).length > 0 ? target : null;
  }

  /** Only a choice the card drew may be saved. */
  private rulesOf({ toolName, subject }: GrantTarget, width: GrantScope, cwd: string | undefined): PermissionRule[] {
    if (toolName !== 'Bash' || subject === undefined) return rememberedRulesFor(toolName, subject, width, cwd);
    const options = agyGrantOptions(subject, !strictShell());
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
        // ToolCard offers "Always allow" for an ask carrying a suggestion.
        ...(open.grant ? { permission_suggestions: [AGY_ALWAYS_ALLOW_SUGGESTION, ...(strictShell() ? [AGY_NO_SITE_CHOICE] : [])] } : {}),
      },
    };
  }

  /** False for an id that is not an open agy ask. */
  respond(requestId: string, decision: Record<string, unknown>): boolean {
    const open = this.open.get(requestId);
    if (!open) return false;
    const inner = (decision.decision as Record<string, unknown> | undefined) ?? decision;
    const behavior = inner.behavior;
    this.deps.appTools?.answered(requestId, decision);
    // An unknown answer must allow nothing.
    if (behavior !== 'allow' && behavior !== 'deny') return this.close(requestId, 'cancelled', 'PermissionResolved');
    if (behavior === 'allow' && Array.isArray(decision.updatedPermissions) && decision.updatedPermissions.includes(AGY_ALWAYS_ALLOW_SUGGESTION)) {
      this.rememberFrom(open, decision.grantScope);
    }
    return this.close(requestId, { optionId: this.optionFor(open.ask, behavior) }, 'PermissionResolved');
  }

  /** `scope` only picks a choice; the rule is built here. */
  private rememberFrom({ grant, cwd }: OpenAsk, scope: unknown): void {
    if (!grant) return;
    const width: GrantScope = scope === 'wide' || scope === 'folder' ? scope : 'exact';
    for (const rule of this.rulesOf(grant, width, cwd)) {
      // The store reads a rule without `match` as exact text, so a whole-tool rule needs 'glob' or it matches nothing after restart.
      void this.deps.remember(agyRuleScope(cwd), rule.pattern === undefined ? { ...rule, match: 'glob' } : rule).catch((error) => this.deps.log?.('agy remember failed', { error: failureKind(error) }));
    }
  }

  private close(requestId: string, answer: AgyAnswer, type: 'PermissionResolved' | 'PermissionExpired' | null): boolean {
    const open = this.open.get(requestId);
    if (!open) return false;
    this.open.delete(requestId);
    if (type === 'PermissionExpired') this.deps.appTools?.expired(requestId);
    const delivered = this.deps.answer(open.sessionId, requestId, answer);
    // Cards and a phone's replay buffer purge on this.
    if (type) this.deps.hook({ sessionId: open.sessionId, type, payload: { _requestId: requestId }, timestamp: Date.now() });
    return delivered;
  }

  /** The host already answered agy `cancelled`. */
  expire(requestId: string): void { this.close(requestId, 'cancelled', 'PermissionExpired'); }

  /** The host already answered agy `cancelled`. */
  cancelSession(sessionId: string): void {
    for (const [id, open] of [...this.open]) if (open.sessionId === sessionId) this.close(id, 'cancelled', 'PermissionExpired');
  }

  cardShown(sessionId: string): boolean { return [...this.open.values()].some((o) => o.sessionId === sessionId && o.shown); }
}
