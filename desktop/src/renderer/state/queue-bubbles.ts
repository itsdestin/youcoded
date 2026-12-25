import type { TimelineEntry } from './chat-types';
import type { QueuedItem } from '../../shared/session-live-types';
import { lastTurnId } from './local-user-message';

/**
 * Brings this screen's instant queue bubbles in line with the host's queue: a send the strip
 * now lists loses its bubble; a bound send is confirmed by identity, or dropped as a duplicate
 * if the line already arrived. Same array when nothing changes.
 */
export function reconcileQueueBubbles(timeline: TimelineEntry[], queue: readonly { sendId?: string }[], bound: readonly { sendId: string; uuid: string }[] | undefined): { timeline: TimelineEntry[]; movedToStrip: boolean } {
  if (!timeline.some((e) => e.kind === 'user' && e.pending === true && e.sendTransport === 'queue')) return { timeline, movedToStrip: false };
  let movedToStrip = false;
  const listed = new Set(queue.map((q) => q.sendId).filter((id): id is string => !!id));
  const uuidOf = new Map((bound ?? []).map((b) => [b.sendId, b.uuid]));
  let out: TimelineEntry[] | null = null;
  for (let i = 0; i < timeline.length; i++) {
    const e = timeline[i];
    if (e.kind !== 'user' || e.pending !== true || e.sendTransport !== 'queue' || !e.sendId) { out?.push(e); continue; }
    const uuid = uuidOf.get(e.sendId);
    const toStrip = listed.has(e.sendId);
    if (toStrip || (!!uuid && timeline.some((x) => x.kind === 'user' && x.uuid === uuid))) { movedToStrip ||= toStrip; out ??= timeline.slice(0, i); continue; }
    if (uuid && e.boundUuid !== uuid) { out ??= timeline.slice(0, i); out.push({ ...e, boundUuid: uuid }); continue; }
    out?.push(e);
  }
  return { timeline: out ?? timeline, movedToStrip };
}

/**
 * Strip rows that left because Claude Code has the message (`sending`) become bubbles at once,
 * or the message vanishes until the record arrives. Cancelled or edited rows draw nothing.
 */
export function sendingBubblesFromStrip(timeline: TimelineEntry[], before: readonly QueuedItem[], after: readonly QueuedItem[],
  sending: readonly string[] | undefined, bound: readonly { sendId: string; uuid: string }[] | undefined, at: number | undefined, newId: () => string): { timeline: TimelineEntry[]; added: boolean } {
  if (!sending?.length || !before.length || at === undefined) return { timeline, added: false };
  const still = new Set(after.map(q => q.sendId).filter(Boolean)), going = new Set(sending);
  const uuidOf = new Map((bound ?? []).map(b => [b.sendId, b.uuid]));
  let out: TimelineEntry[] | null = null;
  for (const row of before) {
    const sendId = row.sendId;
    // A slash command gets no bubble: it may get no echo and would sit pinned.
    if (!sendId || still.has(sendId) || !going.has(sendId) || row.content.trimStart().startsWith('/')) continue;
    const list: TimelineEntry[] = out ?? timeline;
    // Never twice.
    const uuid = uuidOf.get(sendId);
    if (list.some(e => e.kind === 'user' && (e.sendId === sendId || (!!uuid && e.uuid === uuid)))) continue;
    const files = row.attachments?.length ? row.attachments : undefined;
    out = [...list, { kind: 'user', message: { id: newId(), role: 'user', content: row.content, timestamp: at, ...(files ? { attachments: files } : {}) },
      // sendAccepted: a missing echo never offers "Send again" (a duplicate). A failed delivery
      // lists the row again and reconcileQueueBubbles takes the bubble back.
      pending: true, sendId, sendTransport: 'queue', sendAccepted: true, sentAfterTurn: lastTurnId(list), ...(uuid ? { boundUuid: uuid } : {}) }];
  }
  return { timeline: out ?? timeline, added: !!out };
}

/** The pending queue bubble the host bound to this transcript line, or -1. */
export function boundPendingIndex(timeline: TimelineEntry[], uuid: string | undefined): number {
  return uuid ? timeline.findIndex((e) => e.kind === 'user' && e.pending === true && e.boundUuid === uuid) : -1;
}

// WHY paths are taken off first: built-in and Antigravity lines record text that already begins with them (all, some, or
// in another order); only Claude Code's queue takes them out. A path added again is drawn as a second file.
function withFilesInFront(files: readonly string[], text: string): string {
  const left = [...files].sort((a, b) => b.length - a.length); // longest first: one path may begin another
  let rest = text;
  for (;;) {
    const i = left.findIndex((p) => rest === p || rest.startsWith(`${p} `));
    if (i < 0) break;
    rest = rest.slice(left.splice(i, 1)[0].length + 1);
  }
  return [...files, rest].filter(Boolean).join(' ');
}

/** A recorded user message as a timeline message; a queue send's "Attached:" files draw as chips. */
export function recordedUserMessage(id: string, action: { text: string; timestamp: number; attachedFiles?: string[] }) {
  const files = action.attachedFiles?.length ? action.attachedFiles : undefined;
  return { id, role: 'user' as const, content: files ? withFilesInFront(files, action.text) : action.text, timestamp: action.timestamp, ...(files ? { attachments: files } : {}) };
}
