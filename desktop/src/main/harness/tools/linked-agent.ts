// AskAgent — hand one task to an outside agent the person switched on (Settings → Specialists → Other agents).
// The run itself is main/acp/linked-run.ts, reached through ToolServices.linkedAgents. Every call asks first, in
// every mode (`alwaysAsk`): the outside agent follows its own safety rules, not ours.
import { z } from 'zod';
import { defineTool } from './registry';
import { wrapUntrusted } from './untrusted';
import type { NativeTool } from './types';
import { LINKED_AGENT_TOOL } from '../../../shared/linked-agents';

const schema = z.object({
  agent: z.string().min(1).describe('Which agent, by the id listed above.'),
  description: z.string().min(1).describe('A short (3-6 word) label for the task, shown on the card.'),
  prompt: z.string().min(1).describe('The complete, self-contained task. It has NO access to this conversation: include what to do, file paths and what "done" looks like.'),
}).strict();
type Args = z.infer<typeof schema>;

function createLinkedAgentTool(agents: ReadonlyArray<{ id: string; name: string }>): NativeTool<Args> {
  return defineTool<Args>({
    name: LINKED_AGENT_TOOL,
    description:
      'Hand a task to another coding agent installed on this computer. Use it only when the user asks for that agent. '
      + `Available: ${agents.map((a) => `${a.id} (${a.name})`).join(', ')}.\n`
      + 'It works in this conversation\'s folder with its own model and rules, and reports back once. Each call starts it '
      + 'fresh: it remembers nothing from an earlier call. The user is asked before it starts.',
    shortDescription: `Hand a task to another agent (${agents.map((a) => a.id).join(', ')}), only when the user asks for it.`,
    inputSchema: schema,
    permissionSubject: (a) => a.agent,
    alwaysAsk: true,
    // Its words come from another program: data, not instructions.
    untrusted: 'outside agent',
    async execute(args, ctx) {
      const service = ctx.services?.linkedAgents;
      if (!service) return { text: 'No outside agents are available in this conversation.', isError: true };
      const result = await service.run({ sessionId: ctx.sessionId, agentId: args.agent, prompt: args.prompt, cwd: ctx.cwd, toolCallId: ctx.toolCallId ?? '', signal: ctx.signal });
      // `untrusted` frames successes only. A failure also carries the agent's words (all after the first line,
      // which is ours), so they are framed here.
      const at = result.text.indexOf('\n');
      return result.isError && at !== -1
        ? { ...result, text: `${result.text.slice(0, at)}\n${wrapUntrusted('outside agent', result.text.slice(at + 1))}` }
        : result;
    },
  });
}

/** Attached only while at least one agent is switched on; rebuilt each turn so a change takes effect. */
export function syncLinkedAgentTool(byName: Map<string, NativeTool>, agents: ReadonlyArray<{ id: string; name: string }>): void {
  if (agents.length === 0) { byName.delete(LINKED_AGENT_TOOL); return; }
  byName.set(LINKED_AGENT_TOOL, createLinkedAgentTool(agents));
}
