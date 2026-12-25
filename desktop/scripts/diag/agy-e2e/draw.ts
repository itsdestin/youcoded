// What the app would draw: the pushes a screen received, put through the app's own chat state. Bundled by run.mjs (rolldown), so the
// real reducer and the real event mapping are used, not a copy of their rules.
import { chatReducer } from '../../../src/renderer/state/chat-reducer';
import { eventToAction } from '../../../src/renderer/state/transcript-event-actions';
import { hookEventToAction } from '../../../src/renderer/state/hook-dispatcher';
import { handleAgySideUpdate } from '../../../src/renderer/state/agy-side-feed';
import type { ChatState } from '../../../src/renderer/state/chat-types';

export interface Push { type: string; payload: any }

/** Feed one chat's pushes, in the order they arrived; answers the chat state the screen would hold. */
export function foldPushes(sessionId: string, pushes: Push[]) {
  let state = chatReducer(new Map() as ChatState, { type: 'SESSION_INIT', sessionId } as never);
  const apply = (a: unknown) => { if (a) state = chatReducer(state, a as never); };
  for (const { type, payload } of pushes) {
    if (payload?.sessionId !== sessionId) continue;
    if (type === 'transcript:event') for (const a of eventToAction(payload, { live: true })) apply(a);
    else if (type === 'hook:event') apply(hookEventToAction(payload));
    else if (type === 'agy:side-update') handleAgySideUpdate(payload, apply);
  }
  return state.get(sessionId)!;
}

const short = (v: unknown, n = 400) => { const s = typeof v === 'string' ? v : JSON.stringify(v); return s && s.length > n ? `${s.slice(0, n)}…[${s.length}]` : s; };
const card = (t: any): string => [
  `[${t.status}] ${t.toolName} ${short(t.input)}`, t.response !== undefined ? `  -> ${short(t.response)}` : '', t.error ? `  error: ${short(t.error)}` : '',
  ...(t.subagentSegments ?? []).map((s: any) => `    sub: ${s.type === 'text' ? short(s.content, 200) : `[${s.status}] ${s.toolName} ${short(s.input, 200)} -> ${short(s.response ?? '', 200)}`}`),
].filter(Boolean).join('\n');

/** The same, as text a person can read top to bottom. */
export function describeChat(s: any): string {
  const out: string[] = [];
  for (const entry of s.timeline) {
    if (entry.kind === 'user') out.push(`USER: ${short(entry.message.content, 1000)}`);
    else if (entry.kind === 'assistant-turn') {
      const turn = s.assistantTurns.get(entry.turnId);
      out.push(`ASSISTANT (stop: ${turn?.stopReason ?? '-'}, model: ${turn?.model ?? '-'})`);
      for (const seg of turn?.segments ?? []) {
        if (seg.type === 'tool-group') for (const id of s.toolGroups.get(seg.groupId)?.toolIds ?? []) out.push(`  ${card(s.toolCalls.get(id) ?? { status: '?', toolName: id })}`);
        else out.push(`  ${seg.type}: ${short(seg.content, 3000)}`);
      }
    } else out.push(`${String(entry.kind).toUpperCase()}: ${short(entry, 500)}`);
  }
  out.push(`STATE: thinking=${s.isThinking} attention=${s.attentionState} open=${[...s.toolCalls.values()].filter((t: any) => t.status === 'running' || t.status === 'awaiting-approval').map((t: any) => t.toolName).join(',') || 'none'}`);
  return out.join('\n');
}
