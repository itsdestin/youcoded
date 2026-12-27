import type { ModelMessage } from 'ai';
import { finalizeRemainingCalls } from './tool-group-finalization';

/** After the text: a delivered picture, or a note naming one the model did not get. */
export type UserPart = { type: 'file'; mediaType: string; data: Buffer } | { type: 'text'; text: string };
/** Per attachment: a path, the original plus a refusal reason, or a prepared copy plus the original's size. */
export type ModelAttachment = string | { path: string; prepareFailed: string } | { path: string; original: { path: string; width: number; height: number } };
type OriginalSize = { width: number; height: number };

/** `user-message` event data for a send. `modelAttachments` and `originalSizes` are persisted only when a
 * prepared copy stood in (reopen writes the same "downscaled" note without re-reading the original);
 * a failed preparation persists the original so reopen re-gates it. */
export function userMessageData(text: string, attachments: string[], modelAttachments?: ModelAttachment[], sendId?: string):
  { sendId?: string; text: string; attachments?: string[]; modelAttachments?: string[]; originalSizes?: Array<OriginalSize | null> } {
  // WHY on the line: a screen that typed this into the chat knows its own words by it, never by guessing from equal text
  const named = sendId ? { sendId } : {};
  if (!attachments.length) return { text, ...named };
  const persisted = modelAttachments?.map((m) => typeof m === 'string' ? m : m.path);
  const sizes = modelAttachments?.map((m): OriginalSize | null => typeof m !== 'string' && 'original' in m ? { width: m.original.width, height: m.original.height } : null);
  return { text, attachments, ...named,
    ...(persisted && persisted.some((p, i) => p !== attachments[i]) ? { modelAttachments: persisted } : {}),
    ...(sizes?.some(Boolean) ? { originalSizes: sizes } : {}) };
}

export interface BusyMessage {
  id: string;
  text: string;
  attachments: string[];
  /** The typing screen's id for the send. */
  sendId?: string;
  // A queued message must still reach the model as its prepared copy.
  modelAttachments?: ModelAttachment[];
  restore?: () => void;
}

// Claim and acceptance are one synchronous boundary: an exception returns the head to the host.
export function claimBusyMessage(
  take: (() => BusyMessage | undefined) | undefined,
  accept: (item: BusyMessage) => void,
  beforeAccept?: () => void,
): boolean {
  const item = take?.();
  if (!item) return false;
  try {
    beforeAccept?.();
    accept(item);
  } catch (err) {
    item.restore?.();
    throw err;
  }
  return true;
}

// The emitted event is the authority for live and rebuilt history; no synthetic marker for human input.
export function appendUserHistory(
  text: string, modelPaths: ModelAttachment[], emit: () => string, appGenerated: boolean,
  imageParts: (paths: ModelAttachment[]) => UserPart[],
  markAppGenerated: (message: ModelMessage) => ModelMessage,
  append: (message: ModelMessage, origins: string[]) => void, record: (uuid: string) => void,
): void {
  const parts = imageParts(modelPaths);
  const uuid = emit();
  // Parts may be notes naming a refused attachment.
  const message = (parts.length
    ? { role: 'user', content: [{ type: 'text', text }, ...parts] } as ModelMessage
    : { role: 'user', content: text } as ModelMessage);
  append(appGenerated ? markAppGenerated(message) : message, [uuid]);
  record(uuid);
}

// Pair every unstarted call before adding new human input.
export function supersedeToolGroup<TCall extends { toolCallId: string; toolName: string }, TPart>(
  calls: readonly TCall[], from: number, completed: TPart[], completedOrigins: string[],
  emit: (data: { toolUseId: string; toolName: string; toolResult: string; isError: true }) => string,
  part: (call: TCall, text: string) => TPart,
  record: (uuid: string) => void, commit: (parts: TPart[], origins: string[]) => void,
  injectCompleted: (calls: TCall[]) => void,
  reason = 'Not run: new user input arrived before this action started.',
  afterCompleted?: () => void,
): void {
  const remaining = finalizeRemainingCalls(calls, from,
    () => reason,
    (call, text) => emit({ toolUseId: call.toolCallId, toolName: call.toolName, toolResult: text, isError: true }), part);
  remaining.origins.forEach(record);
  commit([...completed, ...remaining.parts], [...completedOrigins, ...remaining.origins]);
  injectCompleted(calls.slice(0, from));
  afterCompleted?.();
}
