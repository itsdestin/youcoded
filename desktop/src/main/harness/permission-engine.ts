// The one pure decision function. Precedence, lowest to highest: presetRules, modeRules, denyList,
// rememberedRules; the LAST match wins, so a user's remembered decision overrides even the deny-list.
// Tool-layer guards (secret paths, external_directory) run below all configuration in defineTool().
// `denyListed` is the winning rule's origin; this is safe only while remembered rules are all allows:
// revisit if ask/deny rules are ever persisted.
import { ruleMatches, type MatchContext } from '../../shared/subject-glob';
import { withinLimit, type Allowance } from '../../shared/work-limit';
import { downloadHostVerdict } from '../../shared/download-host';
import { permissionToolName } from '../../shared/edit-grants';
import type { PermissionDecision, PermissionRule } from '../../shared/permission-types';

/** Everything plan mode lets through: tools that only look. An ALLOWLIST, so a new tool, every
 *  connected service (mcp__*) and every media or browser action starts refused. A server's own
 *  "read only" label is not believed (mcp-tools.ts). */
const PLAN_READ_TOOLS = new Set([
  'Read', 'Glob', 'Grep', 'TodoWrite', 'WebFetch', 'WebSearch', 'Skill', 'ModelSearch', 'BashOutput',
  'SendUserFile', 'SendUserLink', 'NotifyUser', 'ReadFileComments',
  'BrowserSnapshot', 'BrowserScreenshot', 'BrowserWait', 'BrowserZoom',
  'mcp__youcoded-pages__ListPages', 'mcp__youcoded-pages__ReadPageData',
]);

/** Plan mode's refusal, or null when the call may be judged by the ordinary rules. It sits ABOVE
 *  every rule layer: no remembered "Always allow", preset or mode can outrank it. */
function planRefusal(tool: string, subject: string | undefined): PermissionDecision | null {
  if (PLAN_READ_TOOLS.has(tool)) return null;
  // A hire's subject starts with its charter (tools/task.ts). No subject = listing, steering or
  // resuming a helper, which is itself held to this same check.
  if (tool === 'Task' && (subject === undefined || subject.startsWith('read-only:'))) return null;
  return {
    action: 'deny',
    denyListed: false,
    message: tool === 'Task'
      ? 'Plan mode is on, so only read-only specialists can be hired until the user approves a plan.'
      : `Plan mode is on, so ${tool} was refused: nothing can be changed or run until the user approves a plan. Keep to reading and searching, and describe the change in your plan instead.`,
  };
}

export interface PermissionLayers {
  /** The chat is in plan mode. */
  planning?: boolean;
  presetRules: PermissionRule[];
  modeRules: PermissionRule[];
  denyList: PermissionRule[];
  rememberedRules: PermissionRule[];
}

/** `work`: what the checks of this same command have used so far. Nothing left = the person is asked, with the warning (work-limit.ts). */
export const decidePermission = (tool: string, subject: string | undefined, layers: PermissionLayers, context?: MatchContext, work?: Allowance): PermissionDecision =>
  // Plan first, and outside the work limit: running out of checking time must not turn a refusal into an ask.
  (layers.planning ? planRefusal(tool, subject) : null) ?? withinLimit(() => decideByRules(tool, subject, layers, context), () => ({ action: 'ask', denyListed: true }), work);

function decideByRules(
  tool: string,
  subject: string | undefined,
  layers: PermissionLayers,
  // Session facts ruleMatches needs (PowerShell also runs code inside arguments).
  context: MatchContext = {},
): PermissionDecision {
  // `deny: true` tags only the deny-list layer, so denyListed reflects the winning rule's origin.
  const ordered = [
    ...layers.presetRules.map((r) => ({ r, deny: false })),
    ...layers.modeRules.map((r) => ({ r, deny: false })),
    ...layers.denyList.map((r) => ({ r, deny: true })),
    ...layers.rememberedRules.map((r) => ({ r, deny: false })),
  ];
  let winner: { r: PermissionRule; deny: boolean } | null = null;
  // MakeDocument answers to Write's rules in every layer.
  const ruleTool = permissionToolName(tool);
  for (const entry of ordered) {
    if (entry.r.tool !== '*' && entry.r.tool !== ruleTool) continue;
    // ruleMatches owns a WHOLE rule's meaning, including the safety rules that stop a wildcard grant
    // swallowing a second command or destructive flag. Never call subjectMatches from a decision path.
    if (!ruleMatches(entry.r, subject ?? '', context)) continue;
    winner = entry; // last match wins
  }
  if (!winner) return { action: 'ask', denyListed: false }; // safe default — never silent-allow
  // A link-following download allowed BY a winning download-host rule must run guarded (same website
  // at every hop).
  if (winner.r.match === 'download-host' && winner.r.action === 'allow' && tool === 'Bash') {
    const v = downloadHostVerdict(subject ?? '');
    if (v && v.ok && v.followsRedirects) return { action: 'allow', denyListed: winner.deny, downloadGuard: { host: v.host } };
  }
  return { action: winner.r.action, denyListed: winner.deny };
}

/** A chain is allowed only when EVERY part is allowed on its own (grant, look-only list, mode).
 * Allow-or-null only: otherwise the whole line's ask and deny-list warning stand, and a destructive
 * part still asks unless that exact part has a word-for-word grant. `free` = plain `cd` below the
 * project. Each part brings its own context (look-only file checks depend on where it runs). */
export function decideChainParts(
  parts: Array<{ text: string; context: MatchContext; free?: boolean }>,
  layers: PermissionLayers,
  work?: Allowance,
): PermissionDecision | null {
  let judged = 0;
  for (const part of parts) {
    if (part.free) continue;
    judged++;
    if (decidePermission('Bash', part.text, layers, { ...part.context, chainPart: true }, work).action !== 'allow') return null;
  }
  // Only-free chains grant nothing to remember.
  return judged > 0 ? { action: 'allow', denyListed: false } : null;
}
