// ExitPlanMode: how the assistant hands over a plan in plan mode. Claude Code's name and `plan`
// field, so the existing plan bubble and card render it. INTERACTIVE: the driver routes it to
// askUser() and execute() never runs.
import { z } from 'zod';
import type { AskDecision } from '../permission-broker';
import type { NativeTool, ToolResultPayload } from './types';

export const EXIT_PLAN_TOOL = 'ExitPlanMode';

const inputSchema = z.object({ plan: z.string().min(1) }).strict();

export const ExitPlanModeTool: NativeTool<z.infer<typeof inputSchema>> = {
  name: EXIT_PLAN_TOOL,
  // This text is how the model learns it is planning; the refusals themselves are the permission engine's.
  description:
    'Plan mode is ON: you can read and search, but changing files and running commands are refused. Look around first, then call this with your plan (markdown: what you will change and how you will check it). The user reads it and either approves it, after which you carry it out, or tells you what to change.',
  shortDescription: 'Plan mode is on: read and search only, then call this with your plan for the user to approve.',
  inputSchema,
  interactive: true,
  permissionSubject: () => undefined,
  async execute(): Promise<ToolResultPayload> {
    return { text: 'ExitPlanMode must be routed through the interactive ask rail; this is a configuration error.', isError: true };
  },
};

/** Offered only while the chat is planning. */
export function syncPlanTool(byName: Map<string, NativeTool>, planning: boolean): void {
  if (planning) byName.set(EXIT_PLAN_TOOL, ExitPlanModeTool);
  else byName.delete(EXIT_PLAN_TOOL);
}

export const PLAN_ALREADY_OFF = 'Plan mode is already off. Carry out the plan.';

/** What the person did with the plan card, as the tool result. `endTurn`: they want to keep talking. */
export function planOutcome(d: AskDecision, approve: () => void): { payload: ToolResultPayload; endTurn?: boolean } {
  if (d.behavior === 'allow') {
    approve();
    return { payload: { text: 'The user approved your plan and plan mode is off. Carry it out now.' } };
  }
  const raw = d.updatedInput?.feedback;
  // Untrusted shape (renderer and remote): anything but words means "keep discussing".
  if (typeof raw === 'string' && raw.trim()) {
    return { payload: { text: `The user did not approve the plan yet. Plan mode stays on. Their reply:\n\n${raw.trim()}` } };
  }
  return { payload: { text: 'The user wants to keep discussing before anything changes. Plan mode stays on; wait for their next message.' }, endTurn: true };
}
