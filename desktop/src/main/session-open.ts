// The ONE way a screen is filled: `session:open`, answered from the computer's record (session-record.ts).
//
//   resume 'events'  the screen holds this session up to `have`: `after` is exactly the events it missed.
//   resume 'page'    first open, changed epoch or a gap: `before` (the record's recent past), `page` (from disk),
//                    `after` (what only memory holds).
//
// The screen applies before, page, after through the live-push handlers; the reducer's uuid check drops overlaps.
//
// ORDER: `headSeq` is read BEFORE the page, and pushes for this screen are held until the answer is sent
// (audience-fill.ts), so there is no gap and no double. Electron-free.
import type { SessionRecords } from './session-record';
import type { HookEvent, SpecialistRunView, ShellRunView, TranscriptEvent, TranscriptPageResult } from '../shared/types';
import type { Push, OpenRequest, OpenReply, PtyOnlyReply } from '../shared/session-open-types';

export type { Push, OpenRequest, OpenReply } from '../shared/session-open-types';

/** What only a native session's host knows (null for any other session). */
export interface NativeLive {
  askEvents(): HookEvent[];
  specialistRuns(): SpecialistRunView[];
  /** Async: a just-resumed conversation's saved commands are read from disk first. */
  shellRuns(): ShellRunView[] | Promise<ShellRunView[]>;
  usageProgress(): TranscriptEvent | null;
  sessionContext(): unknown | null;
  /** True only when the host can affirm nothing is in flight (never guessed). */
  idle(): boolean;
  /** The messages waiting behind the running turn: a fresh screen starts from the host's list, an empty one included. */
  queue(): Array<{ queueId: string; content: string; timestamp: number; attachments?: string[] }>;
  /** The session's permission mode, so a screen that connects later shows the real one (the push is not replayed). */
  permissionMode(): string | null;
}

export interface OpenDeps {
  records: SessionRecords;
  /** Is this a session the computer runs? An id it does not know gets "gone", never a made-up empty record. */
  knows(sessionId: string): boolean;
  /** The newest page of history, read to the END of the file (a screen that opens missed the live stream). */
  page(req: { sessionId: string; claudeSessionId?: string; projectSlug?: string }): Promise<TranscriptPageResult>;
  native(sessionId: string): NativeLive | null;
  /** Saved background commands of a native conversation this host is NOT running. */
  persistedShellRuns?(sessionId: string): Promise<ShellRunView[]>;
}

const idOf = (e: unknown): string | undefined => {
  const p = (e as { payload?: { _requestId?: unknown } } | null)?.payload;
  return typeof p?._requestId === 'string' ? p._requestId : undefined;
};

/** Drop an ask the same replay also closes: it was raised and answered while the screen was away, so drawing its card
 *  only to clear it would flash a question nobody can answer. The closure itself stays (a no-op on a card that is not there). */
function withoutAsksClosedLater(events: Push[]): Push[] {
  const closedAt = new Map<string, number>();
  events.forEach((p, i) => {
    if (p.type !== 'hook:event') return;
    const e = p.payload as { type?: string; payload?: { _reason?: string } };
    // A Claude Code ask whose hook closed is KEPT on screen (its own menu may still wait): not a closure.
    const closes = e?.type === 'PermissionResolved' || (e?.type === 'PermissionExpired' && e.payload?._reason !== 'hook-closed');
    const id = idOf(p.payload);
    if (closes && id) closedAt.set(id, i);
  });
  return events.filter((p, i) => {
    if (p.type !== 'hook:event' || (p.payload as { type?: string })?.type !== 'PermissionRequest') return true;
    const id = idOf(p.payload);
    return !(id && (closedAt.get(id) ?? -1) > i);
  });
}

/** The terminal alone. The cut is synchronous so the frames subscribed to right after this answer continue exactly from it. */
export function openPtyOnly(deps: Pick<OpenDeps, 'knows' | 'records'>, req: OpenRequest): PtyOnlyReply {
  const sessionId = req?.sessionId;
  if (typeof sessionId !== 'string' || !sessionId) return { ok: false, error: 'No conversation was named.' };
  if (!deps.knows(sessionId) || !deps.records.open(sessionId)) return { ok: false, error: 'That conversation is not open on this computer.', gone: true };
  const pty = deps.records.ptyFrom(sessionId, req.pty ?? {}) ?? undefined;
  return { ok: true, ptyOnly: true, epoch: pty?.epoch ?? '', ...(pty ? { pty } : {}) };
}

export async function openSession(deps: OpenDeps, req: OpenRequest, opts: { remote?: boolean } = {}): Promise<OpenReply> {
  const sessionId = req?.sessionId;
  if (typeof sessionId !== 'string' || !sessionId) return { ok: false, error: 'No conversation was named.' };
  if (!deps.knows(sessionId) || !deps.records.open(sessionId)) return { ok: false, error: 'That conversation is not open on this computer.', gone: true };
  const { records } = deps;
  const native = deps.native(sessionId);

  // 1. SAMPLE: the rule and the head are read in one synchronous step, before anything is awaited.
  const decision = records.resume(sessionId, req.fresh ? null : req.have)!;
  const facts = records.facts(sessionId)!;
  const base = { epoch: decision.epoch, headSeq: decision.headSeq, facts: { working: facts.working } };
  // The phone drops live terminal frames until this answer arrives, so cut only AFTER the page read,
  // with nothing awaited between the cut and the return.
  const cutPty = () => (req.pty ? records.ptyFrom(sessionId, req.pty) ?? undefined : undefined);

  // Waiting asks: from the host for a native session, else the record. A password ask is never replayed to a phone
  // (its heartbeat reaches a watching one).
  const askEvents = (): Push[] => {
    const evs = native ? native.askEvents() : (records.asksForFill(sessionId) as HookEvent[]);
    return evs.filter((e) => !(opts.remote && e.type === 'PasswordRequest')).map((e) => ({ type: 'hook:event', payload: e }));
  };
  const pendingIds = (): string[] => askEvents().map((p) => idOf(p.payload)).filter((x): x is string => !!x);

  if (decision.resume === 'events') {
    const missed: Push[] = decision.events.map((e) => ({ type: e.type, payload: e.payload }));
    const after = withoutAsksClosedLater(missed);
    // The consent rule: every card still awaiting that is not named here was answered while the screen was away.
    after.push({ type: 'hook:replay-complete', payload: { sessionId, pendingRequestIds: pendingIds() } });
    const pty = cutPty();
    return { ok: true, ...base, resume: 'events', before: [], page: null, after, ...(pty ? { pty } : {}) };
  }

  // 2. A fresh page: the recent past is captured before the disk read, so it is exactly what `headSeq` counts.
  const before = records.fillTail(sessionId);
  const asks = askEvents();
  const page = await deps.page({ sessionId, claudeSessionId: req.claudeSessionId, projectSlug: req.projectSlug });

  // Or a resumed conversation reads as empty in the summary (gray, not blue).
  if (page?.events?.length) records.noteHistory(sessionId);
  const after: Push[] = [...asks];
  if (native) {
    for (const run of native.specialistRuns()) after.push({ type: 'specialists:event', payload: { kind: 'run', sessionId, run } });
    for (const run of await native.shellRuns()) after.push({ type: 'native:shell-event', payload: { sessionId, run } });
    // Progress never entered the transcript, so only the host can restore it (sent after history, before the marker).
    const progress = native.usageProgress();
    if (progress) after.push({ type: 'transcript:event', payload: progress });
    const context = native.sessionContext();
    if (context) after.push({ type: 'native:session-context', payload: { sessionId, context } });
    after.push({ type: 'session:live', payload: { sessionId, kind: 'queue', queue: native.queue() } });
    const mode = native.permissionMode();
    if (mode) after.push({ type: 'native:permission-mode', payload: { sessionId, mode } });
  } else if (deps.persistedShellRuns) {
    for (const run of await deps.persistedShellRuns(sessionId)) after.push({ type: 'native:shell-event', payload: { sessionId, run } });
  }
  after.push(...records.liveFill(sessionId));
  // The idle marker reaps tool cards the history left 'running'. Only a native host can affirm idleness; a Claude Code
  // session reports false rather than risk failing a tool that really is running.
  after.push({
    type: 'transcript:event',
    payload: { type: 'replay-complete', sessionId, uuid: `replay-complete-${sessionId}`, timestamp: Date.now(), data: { sessionIdle: !!native && native.idle() } },
  });
  after.push({ type: 'hook:replay-complete', payload: { sessionId, pendingRequestIds: asks.map((p) => idOf(p.payload)).filter((x): x is string => !!x) } });
  const pty = cutPty();   // after the page read: see cutPty
  return { ok: true, ...base, resume: 'page', before, page, after, ...(pty ? { pty } : {}) };
}
