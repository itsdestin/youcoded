// NotifyUser — the assistant puts its own words on this conversation's light (shared/notify-user.ts, card #232). Stateless like
// SendUserLink: it checks its input and answers. The session record reads the call itself and decides the light (session-record.ts
// noteNotify), and the chat draws it (NotifyCard.tsx).
import { z } from 'zod';
import { defineTool } from './registry';
import type { NativeTool } from './types';
import {
  NOTIFY_ANSWER_DESCRIPTION, NOTIFY_LABEL_DESCRIPTION, NOTIFY_MESSAGE_DESCRIPTION, NOTIFY_USER_DESCRIPTION, NOTIFY_USER_TOOL, notifyReply,
} from '../../../shared/notify-user';

export const NotifyUserTool = defineTool({
  name: NOTIFY_USER_TOOL,
  description: NOTIFY_USER_DESCRIPTION,
  inputSchema: z.object({
    label: z.string().trim().min(1).describe(NOTIFY_LABEL_DESCRIPTION),
    message: z.string().optional().describe(NOTIFY_MESSAGE_DESCRIPTION),
    needs_answer: z.boolean().optional().describe(NOTIFY_ANSWER_DESCRIPTION),
  }).strict(),
  // Reads and writes nothing, and names no path.
  permissionSubject: () => undefined,
  async execute(args) { return { text: notifyReply(args.label) }; },
});

/** Attach it only for the main assistant on a model that does not run on this computer (deck e2-R-1, e2-R-4). Run on every step like the
 *  Browser's: a model switch can go either way. */
export function syncNotifyTool(toolByName: Map<string, NativeTool>, wanted: boolean): void {
  if (!wanted) toolByName.delete(NOTIFY_USER_TOOL);
  else if (!toolByName.has(NOTIFY_USER_TOOL)) toolByName.set(NOTIFY_USER_TOOL, NotifyUserTool);
}
