// Rebuild ModelMessages from persisted transcript events (resume). Grouping must mirror the live
// driver's pushes exactly; tests/harness-history-rebuild.test.ts's deep-equal is the arbiter.
// Consecutive assistant text plus following tool-uses make one assistant message, their results one
// tool message. readRegistry, todos and shell cwd are runtime state, not rebuilt.
import * as path from 'path';
import { looseData, type TranscriptEvent } from '../../shared/types';
import type { ModelMessage, TextPart, ToolCallPart, ToolResultPart } from 'ai';
import { markAppGenerated } from './compaction';
import { validatedDeltaReferences } from './session-store';
import { compactionSourceDigest } from './compaction-record';
// Pure helpers only; the image reader stays injected.
import { imageNote, downscaledNote, deliverableImageMediaType, UNDELIVERABLE_IMAGE_EXTENSIONS, type ImageReadResult } from './image-support';

// Missing persistence proves neither cancellation nor failure: never invite a blind retry.
const CRASH_UNPAIRED_TEXT = 'Recovery: no saved result; completion unknown. This call may have run; inspect current state before retrying.';

// Injected to keep the module pure. Production passes the SESSION's image limits, so a reopen
// refuses what the live driver refused.
export type RebuildImageReader = (absPath: string) => ImageReadResult;

/** Restore only from a checkpoint whose cut the persisted events can prove; legacy coalesced parts
 * prove only their anchor. */
/** Plain-text thinking only (signed thinking cannot come from the public transcript);
 * `plain-fill` adds the space DeepSeek/Kimi want on a tool-calling turn. Absent = thinking dropped. */
export interface RebuildThinking { reasoning: 'plain' | 'plain-fill' }

export function restorePortableHistory(events: TranscriptEvent[], readImage?: RebuildImageReader,
                                       onReject?: (reason: 'invalid-record') => void, thinking?: RebuildThinking): {
  messages: ModelMessage[]; origins: Array<string[] | null>; eventUuids: string[]; generation: number;
} | null {
  const clear = events.reduce((last, e, i) => e.type === 'context-clear' ? i : last, -1);
  const active = events.slice(clear + 1);
  const positions = new Map(active.map((e, i) => [e.uuid, i]));
  const validRef = (value: any, full: boolean): number => {
    if (!value || typeof value !== 'object' || typeof value.eventUuid !== 'string' ||
        typeof value.anchorUuid !== 'string' || typeof value.type !== 'string' ||
        !Number.isSafeInteger(value.start) || !Number.isSafeInteger(value.end)) return -1;
    const index = positions.get(value.anchorUuid);
    if (index === undefined) return -1;
    const anchor = active[index];
    // Disk event, untrusted.
    const anchorData = looseData(anchor);
    if (anchor.type !== value.type || !anchor.uuid ||
        (anchorData.partId == null ? value.partId !== undefined :
          value.partId !== String(anchorData.partId))) return -1;
    const coalesced = (anchor.type === 'assistant-text' || anchor.type === 'assistant-thinking') && anchorData.partId != null;
    const length = coalesced ? String(anchorData.text ?? '').length : JSON.stringify(anchor.data ?? {}).length;
    // A cut may only start or end at a whole persisted part, checked against disk witnesses.
    if (value.start < 0 || value.end !== length || value.start >= value.end ||
        (full && value.start !== 0)) return -1;
    if (coalesced) {
      const witnesses = validatedDeltaReferences(anchor);
      if (witnesses) {
        if (!witnesses.some(delta => delta.eventUuid === value.eventUuid &&
          delta.start === value.start && delta.end === value.end)) return -1;
      } else if (anchor.data?.deltaReferences !== undefined || value.eventUuid !== anchor.uuid ||
                 value.start !== 0) return -1;
    } else if (value.eventUuid !== anchor.uuid || value.start !== 0) return -1;
    return index;
  };
  for (let i = active.length - 1; i >= 0; i--) {
    const marker = active[i];
    if (marker.type !== 'compact-summary') continue;
    const record: any = marker.data?.compactionRecord;
    if (!record) continue; // legacy summary-only records had no portable cut
    const reject = () => onReject?.('invalid-record');
    if (record.v !== 1 || !Number.isSafeInteger(record.generation) || record.generation < 1 ||
        !Number.isSafeInteger(record.sourceRevision) || record.sourceRevision < 1 ||
        typeof marker.data?.summary !== 'string' || !marker.data.summary.trim() ||
        !marker.uuid || !marker.sessionId ||
        typeof record.sourceDigest !== 'string' || !/^[a-f0-9]{64}$/.test(record.sourceDigest) ||
        compactionSourceDigest(events.slice(0, clear + 1 + i), marker.data.summary, record) !== record.sourceDigest) {
      reject(); continue;
    }
    const from = validRef(record.resumeFrom, true);
    const through = validRef(record.coveredThrough, false);
    if (from <= through || through < 0 || from >= i ||
        active[from].sessionId !== marker.sessionId || active[through].sessionId !== marker.sessionId ||
        active.slice(i + 1).some(e => e.sessionId !== marker.sessionId) ||
        active.slice(through + 1, from).some(e =>
          ['user-message', 'assistant-text', 'tool-use', 'tool-result', 'skill-invoked'].includes(e.type)) ||
        active.slice(from, i).some(e => e.sessionId !== marker.sessionId)) {
      reject(); continue;
    }
    const suffix = [...active.slice(from, i), ...active.slice(i + 1)]
      .filter(e => e.type !== 'compact-summary');
    const rebuilt = rebuildHistoryWithOrigins(suffix, readImage, thinking);
    // Pairing repairs in the retained suffix keep this cut valid (rejecting it would resurrect the
    // retired history and overflow context). Repaired origins stay null.
    const summary = markAppGenerated({ role: 'user', content: `[Earlier conversation summary]\n${marker.data.summary}` } as ModelMessage);
    return { messages: [summary, ...rebuilt.messages], origins: [[marker.uuid], ...rebuilt.origins],
      eventUuids: [marker.uuid, ...suffix.map(e => e.uuid).filter((uuid): uuid is string => typeof uuid === 'string' && !!uuid)],
      generation: record.generation };
  }
  return null;
}

// A retry tombstone retires only the current step: walk back to the last turn or tool-result
// boundary, never past a same-partId replacement that follows it.
function withoutDiscardedRetryParts(events: TranscriptEvent[]): TranscriptEvent[] {
  const removed = new Set<number>();
  let stepStart = 0;
  for (let i = 0; i < events.length; i++) {
    const event = events[i];
    if (event.type === 'assistant-thinking' && event.data?.dropPart) {
      const ids = new Set(event.data.dropPart.partIds);
      for (let j = stepStart; j < i; j++) {
        const prior = events[j];
        if ((prior.type === 'assistant-text' || prior.type === 'assistant-thinking') &&
            prior.data?.partId != null && ids.has(String(prior.data.partId))) removed.add(j);
      }
    }
    if (event.type === 'user-message' || event.type === 'tool-result' ||
        event.type === 'turn-complete' || event.type === 'user-interrupt' ||
        event.type === 'context-clear') stepStart = i + 1;
  }
  return events.filter((_, index) => !removed.has(index));
}

// Exactly the picture paths rebuildHistory reads, so the resume preload holds no extra originals.
export function rebuildImagePaths(events: TranscriptEvent[]): string[] {
  const stream = withoutDiscardedRetryParts(events);
  const out: string[] = [];
  for (const e of stream) {
    const d = (e as { data?: any }).data;
    const list = e.type === 'user-message' ? (Array.isArray(d?.modelAttachments) ? d.modelAttachments : d?.attachments)
      : e.type === 'tool-result' ? d?.images : null;
    if (Array.isArray(list)) for (const p of list) if (typeof p === 'string') out.push(p);
  }
  return out;
}

export function rebuildHistoryWithOrigins(events: TranscriptEvent[], readImage?: RebuildImageReader, thinking?: RebuildThinking): {
  messages: ModelMessage[]; origins: Array<string[] | null>;
} {
  const origins: Array<string[] | null> = [];
  const messages = rebuildHistory(events, readImage, origins, thinking);
  return { messages, origins };
}

export function rebuildHistory(events: TranscriptEvent[], readImage?: RebuildImageReader,
                               collectedOrigins?: Array<string[] | null>, thinking?: RebuildThinking): ModelMessage[] {
  const out: ModelMessage[] = [];
  const stream = withoutDiscardedRetryParts(events);
  // Only thinking after the last model switch: another model's thinking must not read as this one's.
  const lastSwitch = stream.reduce((last, e, i) => e.type === 'model-switch' ? i : last, -1);
  let pendingThinking = ''; let pendingThinkingUuids: string[] = [];
  const origins: Array<string[] | null> = [];
  let assistantParts: Array<TextPart | ToolCallPart | { type: 'reasoning'; text: string }> = [];
  let assistantOriginUuids: string[] = [];
  let toolResults: ToolResultPart[] = [];
  let toolOriginUuids: string[] = [];
  const flushAssistant = () => {
    // As live: a whitespace-only message with no calls never entered history. It pushes no origin
    // either, so messages and origins stay aligned.
    const blank = assistantParts.every((p) => p.type === 'text' && p.text.trim().length === 0);
    if (assistantParts.length && !blank) {
      // Thinking is kept only when something real follows it.
      if (thinking && pendingThinking.trim()) {
        assistantParts = [{ type: 'reasoning', text: pendingThinking }, ...assistantParts];
        assistantOriginUuids = [...pendingThinkingUuids, ...assistantOriginUuids];
      } else if (thinking?.reasoning === 'plain-fill' && assistantParts.some(p => p.type === 'tool-call')) {
        assistantParts = [{ type: 'reasoning', text: ' ' }, ...assistantParts];
      }
      out.push({ role: 'assistant', content: assistantParts as any });
      origins.push(assistantOriginUuids.length ? assistantOriginUuids : null);
    }
    pendingThinking = ''; pendingThinkingUuids = [];
    assistantParts = []; assistantOriginUuids = [];
  };
  const flushResults = () => {
    if (toolResults.length) {
      out.push({ role: 'tool', content: toolResults });
      origins.push(toolOriginUuids.length ? toolOriginUuids : null);
      toolResults = []; toolOriginUuids = [];
    }
  };
  for (const [index, e] of stream.entries()) {
    switch (e.type) {
      case 'user-message': {
        flushAssistant(); flushResults();
        const text = String(e.data?.text ?? '');
        // As live: text, readable within-limit pictures, then a note per missing one. The model's
        // prepared copies win. No reader means a plain string.
        const paths = Array.isArray(e.data?.modelAttachments) ? (e.data.modelAttachments as string[])
          : Array.isArray(e.data?.attachments) ? (e.data.attachments as string[]) : [];
        // originalSizes gives a prepared copy the same "downscaled" note as live.
        const originals = Array.isArray(e.data?.attachments) ? (e.data.attachments as string[]) : [];
        const sizes = Array.isArray(e.data?.originalSizes) ? (e.data.originalSizes as unknown[]) : [];
        const files: Array<{ type: 'file'; mediaType: string; data: Buffer }> = [];
        const notes: Array<{ type: 'text'; text: string }> = [];
        if (readImage) for (const [i, p] of paths.entries()) {
          // PDF/text attachments are skipped silently.
          if (!deliverableImageMediaType(p) && !UNDELIVERABLE_IMAGE_EXTENSIONS.has(path.extname(p).toLowerCase())) continue;
          const img = readImage(p);
          const size = sizes[i] as { width?: unknown; height?: unknown } | null | undefined;
          const note = img.ok && p !== originals[i] && typeof originals[i] === 'string' && size
            && Number.isSafeInteger(size.width) && Number.isSafeInteger(size.height)
            ? downscaledNote({ path: originals[i], width: size.width as number, height: size.height as number }, img) : null;
          if (note) notes.push({ type: 'text', text: note });
          if (img.ok) files.push({ type: 'file', mediaType: img.mediaType, data: img.data });
          else if (img.reason === 'oversized') notes.push({ type: 'text', text: imageNote({ kind: 'oversized', label: path.basename(p), width: img.width ?? 0, height: img.height ?? 0 }) });
          else notes.push({ type: 'text', text: imageNote({ kind: 'unavailable', label: path.basename(p), reason: img.reason }) });
        }
        const message = files.length || notes.length
          ? ({ role: 'user', content: [{ type: 'text', text }, ...files, ...notes] } as ModelMessage)
          : { role: 'user', content: text } as ModelMessage;
        out.push(e.data?.injected ? markAppGenerated(message) : message);
        origins.push([e.uuid]);
        break;
      }
      case 'assistant-text': {
        // Close pending tool results before new text.
        flushResults();
        // Consecutive text events (one per partId) merge into the one part the driver pushed.
        const text = String(e.data?.text ?? '');
        const last = assistantParts[assistantParts.length - 1];
        if (last && last.type === 'text') last.text += text;
        else assistantParts.push({ type: 'text', text });
        assistantOriginUuids.push(e.uuid);
        break;
      }
      case 'assistant-thinking': {
        const text = e.data?.text;
        if (thinking && index > lastSwitch && typeof text === 'string' && text.length > 0 && !e.data?.dropPart) {
          flushResults();
          pendingThinking += text;
          pendingThinkingUuids.push(e.uuid);
        }
        break;
      }
      case 'tool-use':
        flushResults();
        assistantParts.push({ type: 'tool-call', toolCallId: String(e.data?.toolUseId ?? ''), toolName: String(e.data?.toolName ?? ''), input: e.data?.toolInput ?? {} });
        assistantOriginUuids.push(e.uuid);
        break;
      case 'tool-result': {
        // Flush so the next step's text cannot merge into this call's message.
        flushAssistant();
        toolOriginUuids.push(e.uuid);
        const base = String(e.data?.toolResult ?? '');
        const imagePaths = Array.isArray(e.data?.images) ? (e.data.images as string[]) : [];
        if (!imagePaths.length || !readImage) {
          toolResults.push({ type: 'tool-result', toolCallId: String(e.data?.toolUseId ?? ''), toolName: String(e.data?.toolName ?? ''), output: { type: 'text', value: base } });
          break;
        }
        // Images are re-read from disk; a missing or undeliverable one becomes a named note so the
        // model never believes it holds it.
        let text = base;
        const files: Array<{ type: 'file'; mediaType: string; data: { type: 'data'; data: Buffer }; filename: string }> = [];
        // The live driver's names for prepared derivatives.
        const labels = Array.isArray(e.data?.imageLabels) ? (e.data.imageLabels as string[]) : [];
        for (const p of imagePaths) {
          // Same derivation as resolveToolImages in harness-session.ts.
          const label = labels[imagePaths.indexOf(p)] ?? path.basename(p);
          const img = readImage(p);
          if (img.ok) files.push({ type: 'file', mediaType: img.mediaType, data: { type: 'data', data: img.data }, filename: label });
          // Same note the live driver writes.
          else if (img.reason === 'oversized') text += `\n${imageNote({ kind: 'oversized', label, width: img.width ?? 0, height: img.height ?? 0 })}`;
          // `label`, not `p`: a derivative's path is the hashed cache file.
          else text += `\n[image no longer available: ${label}]`;
        }
        toolResults.push({
          type: 'tool-result', toolCallId: String(e.data?.toolUseId ?? ''), toolName: String(e.data?.toolName ?? ''),
          output: files.length ? ({ type: 'content', value: [{ type: 'text', text }, ...files] } as any) : { type: 'text', value: text },
        });
        break;
      }
      case 'turn-complete':
      case 'user-interrupt':
        flushAssistant(); flushResults();
        break;
      // A user-invoked skill enters history as its instructions, as live.
      case 'skill-invoked':
        // A user-role barrier: calls and results must not pair across it.
        flushAssistant(); flushResults();
        if (e.data.body) {
          out.push(markAppGenerated({ role: 'user', content: e.data.args ? `${e.data.body}\n\n${e.data.args}` : e.data.body }));
          origins.push([e.uuid]);
        }
        break;
      // /clear's barrier: drop model history (disk events stay visible); accumulators are discarded.
      case 'context-clear':
        out.length = 0;
        origins.length = 0;
        assistantParts = []; assistantOriginUuids = [];
        toolResults = []; toolOriginUuids = [];
        break;
      default:
        // Other types never enter model history.
        break;
    }
  }
  flushAssistant(); flushResults();
  const repaired = backfillUnpairedToolCalls(out);
  if (collectedOrigins) {
    // Crash backfills have no event: leave them unbacked, never invent a reference.
    const byMessage = new Map(out.map((message, index) => [message, origins[index]]));
    collectedOrigins.push(...repaired.map(message => byMessage.get(message) ?? null));
  }
  return repaired;
}

/**
 * Every assistant tool-call must be immediately followed by a result (providers 400 otherwise). A
 * crash can leave a dangling or mid-stream orphan call, and failed writes orphan or duplicate
 * results: drop those, and synthesize a completion-unknown result per unpaired call. The
 * transcript itself is never changed.
 */
// The same test backfillUnpairedToolCalls repairs, so a private checkpoint can be refused.
export function hasUnpairedToolCalls(messages: ModelMessage[]): boolean {
  // The repair returns identical objects when nothing was missing.
  const repaired = backfillUnpairedToolCalls(messages);
  return repaired.length !== messages.length || repaired.some((m, i) => m !== messages[i]);
}

function backfillUnpairedToolCalls(messages: ModelMessage[]): ModelMessage[] {
  const out: ModelMessage[] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    // Only the immediately preceding assistant group may authorize results.
    if (msg.role === 'tool') continue;
    out.push(msg);
    if (msg.role !== 'assistant' || !Array.isArray(msg.content)) continue;
    const calls = (msg.content as Array<{ type: string }>).filter((p): p is ToolCallPart => p.type === 'tool-call');
    if (calls.length === 0) continue;

    const next = messages[i + 1];
    const nextIsTool = !!next && next.role === 'tool' && Array.isArray(next.content);
    const expected = new Set(calls.map(c => c.toolCallId));
    const covered = new Set<string>();
    const valid: ToolResultPart[] = [];
    if (nextIsTool) {
      for (const p of next.content as ToolResultPart[]) {
        // Consume each expected id once and keep valid parts.
        if (p.type !== 'tool-result' || !expected.has(p.toolCallId) || covered.has(p.toolCallId)) continue;
        covered.add(p.toolCallId);
        valid.push(p);
      }
    }
    const missing = calls.filter((c) => !covered.has(c.toolCallId));

    const synthetic: ToolResultPart[] = missing.map((c) => ({
      type: 'tool-result', toolCallId: c.toolCallId, toolName: c.toolName,
      output: { type: 'text', value: CRASH_UNPAIRED_TEXT },
    }));
    if (nextIsTool) {
      // Unchanged messages keep identity (and origin); altered ones become unbacked.
      out.push(valid.length === next.content.length && !synthetic.length
        ? next : { role: 'tool', content: [...valid, ...synthetic] });
      i++;
    } else {
      // No tool message follows: insert one.
      out.push({ role: 'tool', content: synthetic });
    }
  }
  return out;
}
