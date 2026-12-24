import type { AskRequest, AskDecision, PermissionBroker } from '../permission-broker';
import { rememberedRulesFor, shellGrants, type HarnessSessionOpts } from '../harness-session';
import type { PermissionRule } from '../../../shared/permission-types';
import { adminRuleFor } from '../../../shared/admin-approval';
import { getShell } from '../tools/bash';

// doom_loop never supports "Always allow", even for a root session, so a routed
// copy must not gain it.
export const BUDGET_ASK_TOOL_NAMES = new Set(['doom_loop']);

// A specialist has no user, so its asks go to the PARENT's permission card with the
// specialist's identity attached, and wait with no time limit, like the main
// assistant's own asks.
// Two kinds are denied instantly instead:
//  - AskUserQuestion: no user to ask through a specialist.
//  - external-directory forced asks: approving one would let the specialist leave
//    its sandbox, a much bigger decision.
// Neither denial may say "the user declined": nobody was asked.

export interface ChildAskRouterDeps {
  /** Structural, so a test can inject a fake. */
  broker: Pick<PermissionBroker, 'ask'>;
  parentId: string;
  childId: string;
  agentType: string;
  title: string;
  /** The Task call that spawned this specialist, so the renderer nests the ask under
  *  its card. */
  parentToolCallId: string;
  /** Read live: a parent may switch modes while a specialist is running. */
  permissionMode?: () => AskRequest['permissionMode'];
  /** Persists a routed ask's "Always allow" against the PARENT's id and cwd. */
  remember?: (rule: PermissionRule) => void;
}

export function childAskRouter(deps: ChildAskRouterDeps): NonNullable<HarnessSessionOpts['askUser']> {
  return async (req: AskRequest): Promise<AskDecision> => {
    if (req.toolName === 'AskUserQuestion') {
      return {
        behavior: 'deny',
        message: 'AskUserQuestion is not available to this specialist — there is no user it can ask directly. Continue with your best judgment, or note the open question in your final report.',
      };
    }
    if (req.external) {
      return {
        behavior: 'deny',
        message: `${req.toolName} on a path outside this specialist's work directory cannot be approved — specialists cannot ask the user to approve leaving their assigned work directory. Stay within it, or note the constraint in your report.`,
      };
    }
    // No timeout: resolves only when the card is answered or the ask canceled.
    const decision = await deps.broker.ask({
      ...req,
      // PowerShell only: a helper's card takes the website choice away there, as the main one does.
      ...(getShell().label === 'PowerShell' ? { chainsHonoured: false } : {}),
      sessionId: deps.parentId,
      raisedBy: deps.childId,
      // The parent's live mode explains a Full Auto safety stop on the card.
      ...(deps.permissionMode ? { permissionMode: deps.permissionMode() } : {}),
      specialist: { childId: deps.childId, agentType: deps.agentType, title: deps.title, parentToolCallId: deps.parentToolCallId },
    });
    // A child is never wire()'d, so HarnessSession's 'remember-rule' has no listener:
    // persist here, ALWAYS scoped to this agentType (an unscoped grant would widen the
    // user's own permissions). doom_loop reaches here and is never remembered.
    // Use rememberedRuleFor, so the chosen grant width and its never-rememberable
    // cases (e.g. bare `git push`) apply. A `floorStop` card offered no grant.
    if (decision.behavior === 'allow' && req.toolName === 'Bash' && (!req.floorStop || req.floorStop === 'admin') && decision.adminApprovalScope && req.subject !== undefined) {
      const rule = adminRuleFor(decision.adminApprovalScope, req.subject);
      if (rule) deps.remember?.({ ...rule, specialist: deps.agentType });
    }
    if (decision.behavior === 'allow' && decision.always && !decision.adminApprovalScope && !req.floorStop && !BUDGET_ASK_TOOL_NAMES.has(req.toolName)) {
      for (const rule of rememberedRulesFor(req.toolName, req.subject, decision.grantScope, undefined, shellGrants(getShell().label))) deps.remember?.({ ...rule, specialist: deps.agentType });
    }
    return decision;
  };
}
