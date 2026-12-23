// Permission composition for a specialist child: the PARENT's decide() plus caps
// (the definition's tool allowlist, its charter) and the launch envelope. A child
// can never do something the parent could not. Pure function, no I/O.
import type { PermissionDecision } from '../../../shared/permission-types';
import type { Allowance } from '../../../shared/work-limit';

/** Tools that can CHANGE something, for the read-only charter check. Hardcoded
*  (NativeTool has no "writes" flag). Bash is write-capable by nature: no argument
*  inspection can prove a command read-only. MCP tools are not covered because
*  children get no MCP servers; if they ever do, this set stops being sufficient
*  and the charter check must consult each server's annotations. The comment
*  mutation tools write into a file's own bytes, so they are listed even though no
*  specialist is granted them. ReadFileComments mutates nothing. */
const WRITE_TOOLS = new Set(['Write', 'Edit', 'Bash', 'ReplyToComment', 'ResolveComment', 'ReopenComment', 'AddComment', 'MoveComment']);

export interface ChildPermissionInputs {
  /** The parent session's full decide() stack (preset rules, live permission mode,
  *  destructive deny-list, remembered rules), built against the PARENT's session and cwd. */
  parentDecide: (tool: string, subject: string | undefined, where?: { shellCwd?: string; envChanged?: boolean; work?: Allowance; input?: unknown }) => Promise<PermissionDecision>;
  charter: 'read-only' | 'read-write';
  allowedTools: string[];
  /** True when the user approved this specialist's launch: the consent moment, so
  *  in-scope work is not asked again. Without it, the parent's 'ask' is routed to
  *  the parent's card by childAskRouter. */
  envelopeGranted: boolean;
}

/**
* Compose the child's decide(), strictest first:
*   1. tool not in the definition's allowlist → deny, naming what IS available
*   2. write tool under a read-only charter  → deny
*   3. parent says deny                      → pass through unchanged
*   4. parent says allow                     → allow
*   5. parent ask + deny-listed              → pass the ask through, ALWAYS
*      (no envelope can override)
*   6. parent ask for a website              → pass the ask through
*   7. parent ask + envelope granted         → allow
*   8. parent ask + no envelope              → pass the ask through
*
* 1 and 2 short-circuit before parentDecide, which reads the rule store from disk.
* TOOL-LAYER GUARDS ARE NOT REPLICATED HERE: credential-path denies and the
* external-directory verdict live in checkPathGuard, below all configuration.
*/
export function buildChildDecide(i: ChildPermissionInputs): ChildPermissionInputs['parentDecide'] {
  const allowed = new Set(i.allowedTools);
  return async (tool: string, subject: string | undefined, where?: { shellCwd?: string; envChanged?: boolean; work?: Allowance; input?: unknown }): Promise<PermissionDecision> => {
    // 1. Outside the toolset. The refusal lists what the specialist does have.
    if (!allowed.has(tool)) {
      return {
        action: 'deny',
        denyListed: false,
        message: `The ${tool} tool is not available to this specialist. Available tools: ${i.allowedTools.join(', ')}. Do the work with those, or report back that it cannot be done without ${tool}.`,
      };
    }
    // 2. Charter cap: a write tool listed under a read-only charter must not work.
    if (i.charter === 'read-only' && WRITE_TOOLS.has(tool)) {
      return {
        action: 'deny',
        denyListed: false,
        message: `The ${tool} tool cannot run: this specialist has a read-only charter and may not modify anything. Report what you found instead of changing it.`,
      };
    }
    const parent = await i.parentDecide(tool, subject, where);
    // 3. A parent deny is final, passed through so its own message is what is read.
    if (parent.action === 'deny') return parent;
    // 4. Parent allow → allow.
    if (parent.action === 'allow') return parent;
    // SECURITY: the destructive deny-list ALWAYS cuts through the envelope. Approving
    // a launch is not consent for `rm -rf` / `git push` / `sudo`. The ask goes to the
    // parent's user. A remembered "Always allow" already produced 'allow' above.
    if (parent.action === 'ask' && parent.denyListed) {
      return parent;
    }
    // A website question is NOT covered by launch approval (it named no site), so it
    // passes to the parent's card. Only WebFetch's ask is a website question.
    if (parent.action === 'ask' && tool === 'WebFetch') return parent;
    // Inside a granted envelope an ask becomes allow. denyListed asks never reach
    // here. Without an envelope the ask passes through; this never escalates.
    return i.envelopeGranted ? { action: 'allow', denyListed: false } : parent;
  };
}
