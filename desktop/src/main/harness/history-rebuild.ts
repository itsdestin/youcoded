// Rebuild ModelMessages from persisted transcript events. This is
// the RESUME path's history reconstruction — it turns the on-disk transcript
// (as SessionStore.readEvents returns it, i.e. streaming deltas already
// coalesced to one assistant-text/assistant-thinking event per partId) back
// into the ModelMessage[] the driver would have accumulated live.
//
// Grouping MUST mirror the driver's live pushes EXACTLY (harness-session.ts:
// send()/assistantMessage()/toolResultPart()) — the deep-equal test in
// tests/harness-history-rebuild.test.ts is the ARBITER of every grouping choice:
//   - consecutive assistant-text events (coalesced into ONE text part) + the
//     tool-use events that follow them form ONE assistant message
//     ({role:'assistant', content:[text?, ...calls]}),
//   - the tool-results that follow form ONE tool message,
//   - a user-message flushes everything before it.
// A tool-result arriving flushes the open assistant message (this is what keeps
// step 2's text from merging into step 1's assistant message); an assistant-text
// or tool-use arriving flushes any open tool-results.
//
// Deliberately NOT reconstructed: readRegistry (read-before-edit fingerprints), the
// todo list, and the tracked shell cwd — those are per-session RUNTIME state,
// never persisted, and seedHistory() clears them on resume (the reset-on-resume
// ruling, spec §2.5). A resumed session's Bash therefore starts at the root again.
// assistant-thinking / compact-summary / session-error never entered model
// history live either, so they're skipped here too.
import * as path from 'path';
import { looseData, type TranscriptEvent } from '../../shared/types';
import type { ModelMessage, TextPart, ToolCallPart, ToolResultPart } from 'ai';
import { markAppGenerated } from './compaction';
import { validatedDeltaReferences } from './session-store';
import { compactionSourceDigest } from './compaction-record';
// Pure string helpers and a type only — the READER itself stays injected.
import { imageNote, downscaledNote, deliverableImageMediaType, UNDELIVERABLE_IMAGE_EXTENSIONS, type ImageReadResult } from './image-support';

// WHY: missing persistence proves neither cancellation nor execution failure.
// A tool may have changed disk before its result was lost; never invite blind retry.
const CRASH_UNPAIRED_TEXT = 'Recovery: no saved result; completion unknown. This call may have run; inspect current state before retrying.';

/** Re-reads a persisted image path at rebuild time. Injected (not imported) so
 *  the module stays pure and tests need no filesystem. Production passes a
 *  closure over image-support.readImageFromDisk with the SESSION's limits, so a
 *  reopen refuses exactly what the live driver refused. #290 follow-up fix 2. */
export type RebuildImageReader = (absPath: string) => ImageReadResult;

/** Restore only from a checkpoint whose cut can be proven against the persisted
 * events. New coalesced parts carry validated UUID/range witnesses; legacy parts
 * without them can prove only their anchor, never an inferred later delta. */
/** Thinking rebuilt from the saved chat (plan §1d rule 7). Plain-text thinking only: signed thinking cannot
 *  come back from the public transcript, and `plain-fill` adds the single space DeepSeek/Kimi want on a
 *  tool-calling turn that had none (rule 5). Absent = today's rebuild, which drops all thinking. */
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
    // WHY the loose view (M5): the anchor is a disk event whose type is only
    // compared to the (also untrusted) record at runtime, so it is not narrowed.
    const anchorData = looseData(anchor);
    if (anchor.type !== value.type || !anchor.uuid ||
        (anchorData.partId == null ? value.partId !== undefined :
          value.partId !== String(anchorData.partId))) return -1;
    const coalesced = (anchor.type === 'assistant-text' || anchor.type === 'assistant-thinking') && anchorData.partId != null;
    const length = coalesced ? String(anchorData.text ?? '').length : JSON.stringify(anchor.data ?? {}).length;
    // A cut can only start/end at a whole persisted part boundary. The exact
    // delta reference is checked against disk witnesses, not a guessed offset.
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
    // WHY: pairing repairs in the retained suffix do not invalidate this
    // already-proven summary/cut. Rejecting it resurrects the entire retired
    // history and can overflow context. Keep repaired origins null: future
    // capture/compaction must still prove its own cut, not cite invented events.
    const summary = markAppGenerated({ role: 'user', content: `[Earlier conversation summary]\n${marker.data.summary}` } as ModelMessage);
    return { messages: [summary, ...rebuilt.messages], origins: [[marker.uuid], ...rebuilt.origins],
      eventUuids: [marker.uuid, ...suffix.map(e => e.uuid).filter((uuid): uuid is string => typeof uuid === 'string' && !!uuid)],
      generation: record.generation };
  }
  return null;
}

/** A retry tombstone names only parts of its current model step. Walk backward
 * to the last turn/tool-result boundary, never erase a replacement with the
 * same partId emitted after the tombstone. Legacy logs have no tombstone. */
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

/** Exactly the picture paths rebuildHistory would read for these events — the same events (retries it drops are dropped,
 *  and the rebuild also reads those before a context clear, which it then discards) and the same fields (a user message's model copies when it has them, else its
 *  attachments; a tool result's images) — so the resume path's preload (image-support preloadImages) reads no file the
 *  rebuild would not, and holds no extra originals in memory. */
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
  // WHY only thinking AFTER the last model switch: thinking written by another model must not be read as
  // this one's own (plan §1d rule 2). The resumed session runs the model of the last switch.
  const lastSwitch = stream.reduce((last, e, i) => e.type === 'model-switch' ? i : last, -1);
  let pendingThinking = ''; let pendingThinkingUuids: string[] = [];
  const origins: Array<string[] | null> = [];
  let assistantParts: Array<TextPart | ToolCallPart | { type: 'reasoning'; text: string }> = [];
  let assistantOriginUuids: string[] = [];
  let toolResults: ToolResultPart[] = [];
  let toolOriginUuids: string[] = [];
  const flushAssistant = () => {
    // Mirror the live push's emptiness rule (harness-session.ts `stepHasText`):
    // a message of whitespace-only text and no tool calls never entered history
    // live — a whitespace step is skipped, as is a whitespace interrupted
    // partial — so its persisted deltas must not rebuild into one either.
    // (Combined branch: a skipped blank message pushes no origin either, so
    // messages and origins stay index-aligned for compaction's portable cut.)
    const blank = assistantParts.every((p) => p.type === 'text' && p.text.trim().length === 0);
    if (assistantParts.length && !blank) {
      // Thinking goes in front of the step's text and calls, and only when something real follows it
      // (the same rule the live keeper applies to a cut-off step).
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
        // Mirror beginTurn's live push exactly (imagePartsFor): text, then the
        // pictures that are readable AND within the session's limits, then a
        // basename note per picture that is not — so a reopen can never smuggle
        // an over-limit picture back into the request, and the model is told
        // about each one it lacks. The MODEL's paths win (modelAttachments: a
        // prepared copy where one was made). No reader (pure/legacy call) means
        // today's exact plain-string shape.
        const paths = Array.isArray(e.data?.modelAttachments) ? (e.data.modelAttachments as string[])
          : Array.isArray(e.data?.attachments) ? (e.data.attachments as string[]) : [];
        // WHY originalSizes (persisted by userMessageData): a prepared copy gets the
        // same "[image downscaled: …]" note it got live, from the stored original
        // size and the derivative's bytes the reader returns — no extra file read.
        const originals = Array.isArray(e.data?.attachments) ? (e.data.attachments as string[]) : [];
        const sizes = Array.isArray(e.data?.originalSizes) ? (e.data.originalSizes as unknown[]) : [];
        const files: Array<{ type: 'file'; mediaType: string; data: Buffer }> = [];
        const notes: Array<{ type: 'text'; text: string }> = [];
        if (readImage) for (const [i, p] of paths.entries()) {
          // Pictures only (same rule as imagePartsFor): a PDF/text attachment is skipped silently, as today.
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
        // A pending tool-result block closes before new assistant text opens.
        flushResults();
        // Coalesce CONSECUTIVE text parts. The driver concatenates all of a
        // step's streamed text into ONE text part (assistantMessage), but the
        // store persists one assistant-text event per partId — so a step that
        // streamed two text blocks arrives here as two events. Merging them back
        // into a single part restores the exact shape the driver pushed live
        // (the deep-equal contract). A tool-use/tool-result between two text
        // events breaks the "consecutive" run, matching the live grouping.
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
        // Close the assistant(tool-call) message this result answers — this
        // flush is what prevents the NEXT step's text from merging into it.
        flushAssistant();
        toolOriginUuids.push(e.uuid);
        const base = String(e.data?.toolResult ?? '');
        const imagePaths = Array.isArray(e.data?.images) ? (e.data.images as string[]) : [];
        if (!imagePaths.length || !readImage) {
          toolResults.push({ type: 'tool-result', toolCallId: String(e.data?.toolUseId ?? ''), toolName: String(e.data?.toolName ?? ''), output: { type: 'text', value: base } });
          break;
        }
        // Tool-delivered images (e.g. Read on a picture) are re-read from disk
        // at rebuild time — events carry paths, not binary. A vanished
        // or undeliverable file becomes a NAMED note in the text, never a
        // silent dangling reference: the model must not go on believing it
        // holds a picture that isn't there (the failure class this milestone
        // exists to eliminate). A changed file is re-read as-is: current
        // pixels beat none. Multiple images degrade independently, so a
        // partially-available result still delivers whatever IS readable.
        let text = base;
        const files: Array<{ type: 'file'; mediaType: string; data: { type: 'data'; data: Buffer }; filename: string }> = [];
        // The live driver's model-facing names (a prepared derivative's ORIGINAL basename).
        const labels = Array.isArray(e.data?.imageLabels) ? (e.data.imageLabels as string[]) : [];
        for (const p of imagePaths) {
          // Fix 3 (2026-08-11 review): identical derivation to resolveToolImages
          // in harness-session.ts — the persisted label, else the file's own
          // basename, never the tool's name. If these two ever disagree, a
          // resumed session labels images differently from a live one.
          // Importing `path` here (pure string manipulation) doesn't compromise
          // this module's purity rule — that rule is specifically about the
          // IMAGE READER staying injected, not about avoiding stdlib utilities.
          const label = labels[imagePaths.indexOf(p)] ?? path.basename(p);
          const img = readImage(p);
          if (img.ok) files.push({ type: 'file', mediaType: img.mediaType, data: { type: 'data', data: img.data }, filename: label });
          // WHY the shared note: an over-limit picture (now over the session's
          // limits, e.g. after a model switch) must be refused on reopen with the
          // exact text the live driver writes — never sent back to the provider.
          else if (img.reason === 'oversized') text += `\n${imageNote({ kind: 'oversized', label, width: img.width ?? 0, height: img.height ?? 0 })}`;
          // The label, never `p`: a prepared derivative's path is the hashed cache file.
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
      // /clear's CONTEXT BARRIER (M3 item 2). Everything before it is dropped
      // from the REBUILT model history — the on-disk events are untouched and
      // still replay into the visible timeline, which is the whole point of the
      // barrier design: the conversation stays readable, the model's memory does
      // not. Discarding the in-progress accumulators too (rather than flushing
      // them) is deliberate: a half-built assistant message from before the
      // barrier must not survive into the post-barrier history, and dropping an
      // unpaired tool-call here is safe because nothing after the barrier can
      // reference it.
      // A user-invoked skill enters model history as its INSTRUCTIONS, exactly as
      // it did live. Rendering is a separate concern (a compact card); without
      // this a resumed session would replay a turn whose opening move has no cause.
      case 'skill-invoked':
        // WHY: skill instructions are user-role barriers too; pending calls and
        // results must close before them, never pair across the instructions.
        flushAssistant(); flushResults();
        if (e.data.body) {
          out.push(markAppGenerated({ role: 'user', content: e.data.args ? `${e.data.body}\n\n${e.data.args}` : e.data.body }));
          origins.push([e.uuid]);
        }
        break;
      case 'context-clear':
        out.length = 0;
        origins.length = 0;
        assistantParts = []; assistantOriginUuids = [];
        toolResults = []; toolOriginUuids = [];
        break;
      default:
        // assistant-thinking, compact-summary, session-error, and any unknown
        // future type never enter model history in Plan A.
        break;
    }
  }
  flushAssistant(); flushResults();
  const repaired = backfillUnpairedToolCalls(out);
  if (collectedOrigins) {
    // WHY: crash backfills create tool-result messages with no event, or replace
    // a partially covered tool message. Mark those as unbacked, never invent a
    // replay reference for them; unchanged messages retain object identity.
    const byMessage = new Map(out.map((message, index) => [message, origins[index]]));
    collectedOrigins.push(...repaired.map(message => byMessage.get(message) ?? null));
  }
  return repaired;
}

/**
 * Guarantee the provider invariant: in the rebuilt history, every assistant
 * tool-call part is IMMEDIATELY followed by a tool message covering its
 * toolCallId. A persisted transcript can violate this two ways, both from a
 * process death mid-execution (a wide window while Bash/Edit runs):
 *   - TRUNCATED TAIL: the stream ends on an unpaired tool-use (result never
 *     persisted). Left alone, the final assistant message ends on a dangling
 *     tool-call and the first resumed send() 400s from real providers.
 *   - MID-STREAM ORPHAN: after a crash the session was resumed and MORE events
 *     appended, so an unpaired tool-use sits in the MIDDLE (assistant tool-call
 *     directly followed by a user-message) — the store is never healed.
 * Failed writes can also persist outputs without calls, or duplicate outputs.
 * Drop those model-facing outputs rather than inventing missing tool inputs.
 * Synthesize a completion-unknown recovery result for each unpaired call;
 * source transcript events remain untouched in both directions.
 */
/** Whether any assistant tool-call is NOT immediately followed by a tool
 *  message answering it — the shape every provider rejects. The same test
 *  backfillUnpairedToolCalls repairs, exposed so a history that did not come
 *  through rebuildHistory (the private accepted-history checkpoint) can be
 *  refused instead of resumed into a permanent 400. */
export function hasUnpairedToolCalls(messages: ModelMessage[]): boolean {
  // The repair returns the identical message objects when nothing was missing.
  const repaired = backfillUnpairedToolCalls(messages);
  return repaired.length !== messages.length || repaired.some((m, i) => m !== messages[i]);
}

function backfillUnpairedToolCalls(messages: ModelMessage[]): ModelMessage[] {
  const out: ModelMessage[] = [];
  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i];
    // WHY: failed disk writes can lose the call while retaining its output.
    // Only the immediately preceding assistant group may authorize results;
    // never fabricate missing inputs or change the persisted transcript.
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
        // WHY: parallel groups can contain both good and orphan/duplicate
        // outputs. Consume each expected ID once and keep valid parts intact.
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
      // WHY: unchanged messages retain identity (and their backed origins).
      // A filtered or backfilled message is new, so its origin becomes null.
      out.push(valid.length === next.content.length && !synthetic.length
        ? next : { role: 'tool', content: [...valid, ...synthetic] });
      i++;
    } else {
      // No tool message follows (truncated tail, or the tool-call sits right
      // before a user-message) — insert a fresh tool message to pair it.
      out.push({ role: 'tool', content: synthetic });
    }
  }
  return out;
}
