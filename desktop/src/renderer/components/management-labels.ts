import type { ToolCallState } from '../../shared/types';
import { asString } from '../utils/tool-input';
import { workflowPlanOf } from '../../shared/workflow-plan';
import { PEER_DELIVERY_WORDS, type PeerDeliveryState } from '../../shared/peer-delivery';

/**
 * Card wording for calls that MANAGE a helper or background task, so they don't
 * read as hiring a new one. Names what each acts on (useBackgroundTarget.ts),
 * never a bare tool name or id.
 */

function truncate(s: string, max: number): string {
  return s.length > max ? s.slice(0, max) + '…' : s;
}

/**
 * A SendMessage to another Claude session, not this chat's helper. Claude Code's
 * result says so ("→ … another Claude session"); a "uds:" address is always one.
 * A name alone cannot decide: helpers can be named too.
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
        // Your title if the session is open here, else Claude Code's code; never a socket address.
        const name = peer?.title ? `"${truncate(peer.title, 50)}"`
          : /^uds:/.test(to) ? 'another session' : `the session "${truncate(to.replace(/\s*\[[0-9a-f]+\]$/, ''), 50)}"`;
        // Once delivery is reported it replaces the note.
        const detail = peer?.delivery && !active && tool.status !== 'failed' ? `· ${PEER_DELIVERY_WORDS[peer.delivery]}`
          : note ? `· ${truncate(note.replace(/\n/g, ' '), 80)}` : '';
        return {
          label: active ? `Messaging ${name}` : tool.status === 'failed' ? `Couldn't message ${name}` : `Sent a message to ${name}`,
          detail,
        };
      }
      const who = targetLabel ? `"${truncate(targetLabel, 50)}"` : 'a specialist';
      // Messaging a FINISHED helper restarts it.
      const resumed = (tool.response ?? '').includes('"resumedAgentId"');
      const label = active ? `Messaging ${who}`
        : resumed ? `Resumed ${who}`
        : `Sent a note to ${who}`;
      return { label, detail: note ? `· ${truncate(note.replace(/\n/g, ' '), 80)}` : '' };
    }

    case 'ListAgents':
      return { label: active ? 'Looking up your other sessions' : 'Looked up your other sessions', detail: '' };

    case 'TaskOutput':
    case 'TaskStop':
    case 'BashOutput':
    case 'KillShell': {
      const id = asString(input.task_id) || asString(input.taskId) || asString(input.shell_id);
      // TaskStop's result names what it stopped.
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
      // `name`, or the script's meta block.
      const script = asString(input.script);
      // A script without `export const meta` may still name itself.
      const name = asString(input.name) || workflowPlanOf(script).name || /name:\s*['"]([^'"]+)['"]/.exec(script)?.[1] || '';
      // Not started while awaiting approval.
      if (tool.status === 'awaiting-approval') return { label: 'Wants to run a workflow', detail: name ? `· ${name}` : '' };
      return { label: active ? 'Running a workflow' : 'Ran a workflow', detail: name ? `· ${name}` : '' };
    }
    default:
      return { label: toolName, detail: '' };
  }
}
