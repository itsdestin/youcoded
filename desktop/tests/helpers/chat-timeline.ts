// Shared set-up for the chat-timeline tests: a real reducer, one session, and builders for the
// actions a real session produces (what the user sends, what the transcript records, permission asks).
import { chatReducer } from '../../src/renderer/state/chat-reducer';
import type { ChatState, ChatAction } from '../../src/renderer/state/chat-types';

export const S = 's1';

const act = (type: string, o: Record<string, unknown> = {}) => ({ type, sessionId: S, ...o }) as unknown as ChatAction;

export const start = (): ChatState => chatReducer(new Map(), { type: 'SESSION_INIT', sessionId: S });
/** Feed actions one by one into a state, exactly as the app dispatches them. */
export const feed = (state: ChatState, ...actions: ChatAction[]): ChatState => actions.reduce((st, a) => chatReducer(st, a), state);
export const from = (...actions: ChatAction[]): ChatState => feed(start(), ...actions);
export const act_ = act;

// --- what the user does on this device
export const send = (content: string, timestamp = 1, o: Record<string, unknown> = {}) => act('USER_PROMPT', { content, timestamp, ...o });
// --- what the transcript records
export const heard = (uuid: string, text: string, timestamp = 1, o: Record<string, unknown> = {}) => act('TRANSCRIPT_USER_MESSAGE', { uuid, text, timestamp, ...o });
export const say = (uuid: string, text: string, timestamp = 1, o: Record<string, unknown> = {}) => act('TRANSCRIPT_ASSISTANT_TEXT', { uuid, text, timestamp, ...o });
export const think = (uuid: string, text: string, timestamp = 1, o: Record<string, unknown> = {}) => act('TRANSCRIPT_ASSISTANT_REASONING', { uuid, text, timestamp, ...o });
export const toolUse = (toolUseId: string, toolName = 'Bash', toolInput: unknown = { command: 'ls' }, o: Record<string, unknown> = {}) =>
  act('TRANSCRIPT_TOOL_USE', { uuid: `use-${toolUseId}`, timestamp: 1, toolUseId, toolName, toolInput, ...o });
export const result = (toolUseId: string, res = 'ok', isError = false, o: Record<string, unknown> = {}) =>
  act('TRANSCRIPT_TOOL_RESULT', { uuid: `res-${toolUseId}`, timestamp: 1, toolUseId, result: res, isError, ...o });
export const done = (uuid = 'end', timestamp = 1, o: Record<string, unknown> = {}) =>
  act('TRANSCRIPT_TURN_COMPLETE', { uuid, timestamp, stopReason: 'end_turn', model: null, anthropicRequestId: null, usage: null, ...o });
export const beat = (o: Record<string, unknown> = {}) => act('TRANSCRIPT_THINKING_HEARTBEAT', o);
// --- permission asks
export const ask = (requestId: string, toolName: string, input: unknown, o: Record<string, unknown> = {}) => act('PERMISSION_REQUEST', { requestId, toolName, input, ...o });
export const answered = (requestId: string) => act('PERMISSION_RESPONDED', { requestId });
export const expired = (requestId: string, reason?: string) => act('PERMISSION_EXPIRED', { requestId, ...(reason ? { reason } : {}) });
/** A child's event, stamped the way the harness stamps it: parented to the Task card that launched it. */
export const child = (parent: string, o: Record<string, unknown> = {}) => ({ parentAgentToolUseId: parent, agentId: 'child-1', ...o });

// --- reading the state
export const ss = (st: ChatState) => st.get(S)!;
export const tool = (st: ChatState, id: string) => ss(st).toolCalls.get(id)!;
export const users = (st: ChatState) => ss(st).timeline.filter((e) => e.kind === 'user') as any[];
export const userTexts = (st: ChatState) => users(st).map((e) => e.message.content);
export const kinds = (st: ChatState) => ss(st).timeline.map((e) => e.kind);
export const turns = (st: ChatState) => [...ss(st).assistantTurns.values()];
export const segments = (st: ChatState) => turns(st).flatMap((t) => t.segments);
export const texts = (st: ChatState) => segments(st).flatMap((g) => (g.type === 'text' ? [g.content] : []));
/** Rendered slots for a tool id (a doubled id is a doubled card on screen). */
export const slots = (st: ChatState, id: string) => [...ss(st).toolGroups.values()].flatMap((g) => g.toolIds).filter((x) => x === id).length;
export const markers = (st: ChatState) => ss(st).timeline.flatMap((e) => (e.kind === 'system-marker' ? [e.marker] : []));
