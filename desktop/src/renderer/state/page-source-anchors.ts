import type { TranscriptEvent } from '../../shared/types';
import type { AssistantTurnSegment, SessionChatState } from './chat-types';

type TextEvent = Extract<TranscriptEvent, { type: 'assistant-text' | 'assistant-thinking' }> & { data: { text: string } };
const isSourceText = (event: TranscriptEvent): event is TextEvent =>
  (event.type === 'assistant-text' || event.type === 'assistant-thinking') && typeof event.data.text === 'string' && !event.data.parentAgentToolUseId;
type Reference = { eventUuid: string; start: number; end: number };

function references(event: TextEvent): Reference[] {
  const refs = event.data.deltaReferences;
  if (refs === undefined) return [{ eventUuid: event.uuid, start: 0, end: event.data.text.length }];
  if (!Array.isArray(refs)) return [];
  let end = 0;
  const seen = new Set<string>();
  // Disk witnesses are untrusted: only a complete, contiguous uuid/offset proof reconciles
  // coalesced text with live deltas (partId alone repeats).
  for (const ref of refs) {
    if (!ref || typeof ref.eventUuid !== 'string' || !ref.eventUuid || seen.has(ref.eventUuid) || ref.start !== end
      || !Number.isSafeInteger(ref.end) || ref.end < end || ref.end > event.data.text.length) return [];
    seen.add(ref.eventUuid);
    end = ref.end;
  }
  return refs[0]?.eventUuid === event.uuid && end === event.data.text.length ? refs : [];
}

/** What the replay could not see: the piece ids folded into a part that was kept whole. */
export type FoldedSources = { lastOf: Map<string, string>; ids: string[] };

/** Stamps a replayed page (a private scratch session, so in place) with the ids of the pieces it folded. */
export function sealFoldedSources(replayed: SessionChatState, folded: FoldedSources): void {
  for (const turn of replayed.assistantTurns.values()) {
    for (const segment of turn.segments) {
      if ((segment.type !== 'text' && segment.type !== 'reasoning') || !segment.lastSourceUuid) continue;
      segment.lastSourceUuid = folded.lastOf.get(segment.lastSourceUuid) ?? segment.lastSourceUuid;
    }
  }
  for (const id of folded.ids) replayed.seenUuids.add(id);
}

/** Recovers exact source parts from a page. */
export function reconcilePageSources(session: SessionChatState, events: TranscriptEvent[]): {
  session: SessionChatState; events: TranscriptEvent[]; folded: FoldedSources;
} {
  const texts = events.filter(isSourceText);
  const witnesses = texts.map(references);
  const witnessOf = new Map<TranscriptEvent, Reference[]>(texts.map((event, i) => [event, witnesses[i]]));
  const endpoints = new Map<string, { index: number; ref: Reference }>();
  witnesses.forEach((refs, index) => refs.forEach(ref => endpoints.set(ref.eventUuid, { index, ref })));
  let turns = session.assistantTurns;
  for (const [id, turn] of session.assistantTurns) {
    let changed = false;
    const segments: AssistantTurnSegment[] = turn.segments.flatMap(segment => {
      if ((segment.type !== 'text' && segment.type !== 'reasoning') || !segment.sourceUuid || !segment.lastSourceUuid) return [segment];
      const first = endpoints.get(segment.sourceUuid);
      const last = endpoints.get(segment.lastSourceUuid);
      if (!first || !last || first.index > last.index) return [segment];
      const sources = texts.slice(first.index, last.index + 1);
      // Reasoning and answer parts can share ids but are separate streams.
      if (sources.some(source => source.type !== (segment.type === 'text' ? 'assistant-text' : 'assistant-thinking'))) return [segment];
      if (sources.length === 1 && first.ref.start === 0 && sources[0].data.text === segment.content) {
        // The host also coalesces under the first uuid: exact content plus witness proves the other
        // delta uuids are already shown.
        const refs = witnesses[first.index];
        refs.forEach(ref => session.seenUuids.add(ref.eventUuid));
        const lastUuid = refs.at(-1)!.eventUuid;
        if (segment.lastSourceUuid === lastUuid) return [segment];
        changed = true;
        return [{ ...segment, lastSourceUuid: lastUuid }];
      }
      const expected = sources.map((source, i) => witnesses[first.index + i]
        .filter(ref => session.seenUuids.has(ref.eventUuid)
          && (i !== 0 || ref.start >= first.ref.start)
          && (i !== sources.length - 1 || ref.end <= last.ref.end))
        .map(ref => source.data.text.slice(ref.start, ref.end)).join('')).join('');
      if (expected !== segment.content) return [segment];
      changed = true;
      return sources.map((source, i) => {
        const refs = witnesses[first.index + i];
        refs.forEach(ref => session.seenUuids.add(ref.eventUuid));
        return { ...segment, content: source.data.text,
          messageId: i === 0 ? segment.messageId : `${segment.messageId}:source:${source.uuid}`,
          partId: source.data.partId, sourceUuid: source.uuid, sourceTimestamp: source.timestamp,
          lastSourceUuid: refs.at(-1)!.eventUuid, lastSourceTimestamp: source.timestamp };
      });
    });
    if (changed) {
      if (turns === session.assistantTurns) turns = new Map(turns);
      turns.set(id, { ...turn, segments });
    }
  }
  // Cut a part back into its streamed pieces only where the screen already shows one of them: replaying every
  // piece of an old chat (tens of thousands a page) froze the screen. A part kept whole still records every piece
  // id afterwards (`folded`), so later live fragments do not append a second copy.
  const folded: FoldedSources = { lastOf: new Map(), ids: [] };
  const expanded = events.flatMap<TranscriptEvent>((event): TranscriptEvent[] => {
    if (!isSourceText(event)) return [event];
    const refs = witnessOf.get(event)!;
    if (!refs.length) return [event];
    const cut = (uuid: string, start: number, end: number): TranscriptEvent => ({ ...event, uuid,
      data: { ...event.data, text: event.data.text.slice(start, end), deltaReferences: undefined } });
    // Blank opening pieces are replayed one by one: the reducer drops one that has no paragraph to join.
    const from = refs.some(ref => session.seenUuids.has(ref.eventUuid)) ? -1
      : refs.findIndex(ref => event.data.text.slice(ref.start, ref.end).trim() !== '');
    if (from < 0) return refs.map(ref => cut(ref.eventUuid, ref.start, ref.end));
    const head = refs[from];
    // An empty thinking piece is a heartbeat to the reducer, never part of a paragraph, so it is not recorded.
    const rest = refs.slice(from + 1).filter(ref => ref.end > ref.start || event.type === 'assistant-text');
    if (rest.length) folded.lastOf.set(head.eventUuid, rest.at(-1)!.eventUuid);
    for (const ref of rest) folded.ids.push(ref.eventUuid);
    return [...refs.slice(0, from).map(ref => cut(ref.eventUuid, ref.start, ref.end)),
      cut(head.eventUuid, head.start, event.data.text.length)];
  });
  return { session: turns === session.assistantTurns ? session : { ...session, assistantTurns: turns }, events: expanded, folded };
}
