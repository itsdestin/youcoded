import type { ToolCallState } from '../../shared/types';
import { asString } from '../utils/tool-input';
import { workflowPlanOf } from '../../shared/workflow-plan';
import { PEER_DELIVERY_WORDS, type PeerDeliveryState } from '../../shared/peer-delivery';

/**
 * Card wording for calls that MANAGE a helper or a background task rather than doing work
 * themselves (Destin, 2026-10-22: "checking the status of subagents or sending additional notes
 * often still reports as 'hiring specialist', which makes it seem like were adding a new subagent
 * when we arent"). Claude Code's SendMessage, TaskOutput, TaskStop, Monitor, ScheduleWakeup and
 * Workflow, and the native BashOutput / KillShell. Each names what it acts on — the helper's or
 * command's own description (hooks/useBackgroundTarget.ts) — never a bare tool name or id.
 * Split out of ToolCard.tsx's friendlyToolDisplay, which calls it, to keep that file in budget.
 */

function truncate(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) + '…' : s;
}

/**
 * A SendMessage to one of Claude's OTHER sessions rather than to a helper of this chat (Destin, 2026-12-04: such
 * cards read "Sent a note to a helper"). Claude Code's own result says which it was: "→ youcoded-dev-5f (another
 * Claude session on this machine; in that session's inbox …)" — 14 of 14 session sends across this computer's
 * transcripts (2.1.3xx), never on a helper's; a "uds:" address is always a session. A bare name alone cannot
 * decide it: a helper can be given a name too. Shared with the collapsed group's sentence (tool-group-summary).
 */
export function isSessionMessage(tool: Pick<ToolCallState, 'toolName' | 'input' | 'response'>): boolean {
  if (tool.toolName !== 'SendMessage') return false;
  const to = asString(tool.input?.to) || asString(tool.input?.recipient);
  const resp = tool.response ?? '';
  return !!to && (/^uds:/.test(to) || resp.includes("session's inbox") || resp.includes('another Claude session'));
}

export function managementDisplay(
  tool: Pick<ToolCallState, 'toolName' | 'input' | 'status' | 'response' | 'ccBackground'>,
  active: boolean,
  targetLabel: string | undefined,
  /** For a message to another session: your title for it, and what became of the message (hooks/usePeerMessage.ts). */
  peer?: { title?: string; delivery?: PeerDeliveryState },
): { label: string; detail: string } {
  const { toolName, input } = tool;
  switch (toolName) {
    case 'SendMessage': {
      const note = asString(input.summary) || asString(input.message);
      const to = asString(input.to) || asString(input.recipient);
      const toSession = !targetLabel && isSessionMessage(tool);
      if (toSession) {
        // Your title when the session is open in YouCoded (deck A-7); else Claude Code's code. A bare socket address
        // means nothing to a person, so an untitled one is just "another session".
        const name = peer?.title ? `"${truncate(peer.title, 50)}"`
          : /^uds:/.test(to) ? 'another session' : `the session "${truncate(to.replace(/\s*\[[0-9a-f]+\]$/, ''), 50)}"`;
        // What became of it (deck A-8, C-8) replaces the note once Claude Code reports back: it is the news.
        const detail = peer?.delivery && !active && tool.status !== 'failed' ? `· ${PEER_DELIVERY_WORDS[peer.delivery]}`
          : note ? `· ${truncate(note.replace(/\n/g, ' '), 80)}` : '';
        return {
          label: active ? `Messaging ${name}` : tool.status === 'failed' ? `Couldn't message ${name}` : `Sent a message to ${name}`,
          detail,
        };
      }
      const who = targetLabel ? `"${truncate(targetLabel, 50)}"` : 'a helper';
      // A message to a FINISHED helper starts it again: Claude Code says so in the result.
      const resumed = (tool.response ?? '').includes('"resumedAgentId"');
      const label = active ? `Messaging ${who}`
        : resumed ? `Resumed ${who}`
        : `Sent a note to ${who}`;
      return { label, detail: note ? `· ${truncate(note.replace(/\n/g, ' '), 80)}` : '' };
    }

    case 'ListAgents':
      // Claude looking up its other sessions (and its own helpers) before messaging one (2026-12-04: the card
      // showed the bare tool name).
      return { label: active ? 'Looking up your other sessions' : 'Looked up your other sessions', detail: '' };

    case 'TaskOutput':
    case 'TaskStop':
    case 'BashOutput':
    case 'KillShell': {
      const id = asString(input.task_id) || asString(input.taskId) || asString(input.shell_id);
      // TaskStop's result names what it stopped: "Successfully stopped task: <id> (<description>)".
      const fromResult = /stopped task: \S+ \(([^)]+)\)/.exec(tool.response ?? '')?.[1];
      const name = targetLabel || fromResult;
      const what = name ? `"${truncate(name, 50)}"` : 'a background task';
      // BashOutput with no shell id lists every background command.
      if (toolName === 'BashOutput' && !id) {
        return { label: active ? 'Checking on background commands' : 'Checked on background commands', detail: '' };
      }
      if (toolName === 'TaskStop' || toolName === 'KillShell') {
        const label = active ? `Stopping ${what}` : tool.status === 'failed' ? `Couldn't stop ${what}` : `Stopped ${what}`;
        return { label, detail: '' };
      }
      return { label: active ? `Checking on ${what}` : `Checked on ${what}`, detail: '' };
    }

    case 'Monitor': {
      // A watcher: it keeps reporting until it ends or is stopped (ccBackground).
      const desc = asString(input.description);
      const label = active ? 'Watching'
        : tool.ccBackground?.status === 'stopped' ? 'Stopped watching'
        : 'Finished watching';
      return { label, detail: desc ? `· "${truncate(desc, 60)}"` : '' };
    }

    case 'ScheduleWakeup': {
      if (input.stop === true) return { label: 'Cancelled its check-back', detail: '' };
      const secs = Number(input.delaySeconds) || 0;
      const when = secs >= 90 ? `${Math.round(secs / 60)} min` : `${secs} s`;
      const reason = asString(input.reason);
      return { label: `Checking back in ${when}`, detail: reason ? `· ${truncate(reason, 70)}` : '' };
    }

    case 'Workflow': {
      // The workflow's own name: `name`, or the one its script's meta block gives (the card's own reader, one parse per script).
      const script = asString(input.script);
      // Fallback: a script with no `export const meta` block still names itself somewhere (the label's earlier reading).
      const name = asString(input.name) || workflowPlanOf(script).name || /name:\s*['"]([^'"]+)['"]/.exec(script)?.[1] || '';
      // While it waits for your OK it has not started (deck cc-workflows-messaging W-2 approval card).
      if (tool.status === 'awaiting-approval') return { label: 'Wants to run a workflow', detail: name ? `· ${name}` : '' };
      return { label: active ? 'Running a workflow' : 'Ran a workflow', detail: name ? `· ${name}` : '' };
    }
    default:
      return { label: toolName, detail: '' };
  }
}
