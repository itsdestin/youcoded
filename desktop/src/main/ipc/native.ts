// The assistant's own session channels (native:*), served to the computer's windows and to a phone. With no
// runtime yet they answer "not live".
import fs from 'fs';
import os from 'os';
import path from 'path';
import { IPC } from '../../shared/backend-contract';
import { isContextMode } from '../../shared/context-preferences';
import { findProjectInstructionsPath, locateContextFile, readWholeContextFile } from '../claude-code-context';
import { isPhoneDeniedFile, KEPT_ON_COMPUTER } from '../phone-read-deny';
import { noteModelUsed } from '../conversations/service';
import { createHash } from 'crypto';
import { defineChannel, type MainChannelCtx, type MainChannelDef } from './channel-def';
import { remoteChats } from '../mesh-remote-chats';
import { watchedCall, watchFailureText } from './watched';
import { meshMoveHold, movingWords } from './session';
import { promptBlocks } from '../agy/attachments';
import { noteMilestone } from '../analytics-service';
import { deliverableImageMediaType } from '../harness/image-support';
import type { ModelAttachment } from '../harness/busy-message-boundary';
import type { RemoteNativeRuntime } from '../create-runtime';

/** The most a phone is sent of one instruction file (the computer's panel has no cap; instruction files are small). */
const PHONE_CONTEXT_MAX_BYTES = 1024 * 1024;
const NOT_LIVE_SEND = { status: 'failed', reason: 'not-live' } as const;

// Per-session chain: send() is synchronous, so pictures are shrunk here first, and a later message must not
// overtake one still being prepared.
const sendChains = new Map<string, Promise<unknown>>();
/** Make `turn` the thing the chat's next send waits for. */
function chainSend<T>(sessionId: string, turn: Promise<T>): Promise<T> {
  const tail = turn.catch(() => undefined); // benign: only the queue's own copy; the sender gets the failure from `turn`
  sendChains.set(sessionId, tail);
  // Forget a settled chain that nothing newer replaced, so idle sessions hold no entry.
  void tail.then(() => { if (sendChains.get(sessionId) === tail) sendChains.delete(sessionId); });
  return turn;
}

/** The paths the MODEL sees, index-aligned with `files` (the user's own paths stay what the chat shows). */
async function modelPathsFor(runtime: RemoteNativeRuntime, sessionId: string, files: string[]): Promise<ModelAttachment[]> {
  const preparer = runtime.imagePreparer;
  if (!preparer) return files;
  const limits = runtime.nativeHost.imageLimitsFor(sessionId);
  return Promise.all(files.map(async (f): Promise<ModelAttachment> => {
    if (!deliverableImageMediaType(f)) return f;
    try {
      const r = await preparer.prepare(f, limits);
      // The original's size goes along so the model is told the picture was shrunk.
      if (r.kind === 'prepared') return { path: r.path, original: { path: f, width: r.width, height: r.height } };
      // Keep the reason: "preparation failed" is not "over a size limit".
      if (r.kind === 'refused') return { path: f, prepareFailed: r.reason };
      return f;
    } catch { return f; }   // the gate still refuses an unprepared oversized file, with a note
  }));
}

/** Finding a skill's file runs a synchronous skill scan, so cache the path briefly. It is still judged on
 *  every read. */
const SKILL_PATH_TTL_MS = 5000;
const skillPaths = new Map<string, { at: number; found: { path: string } | { error: string } }>();
function locateSkillCached(sessions: Parameters<typeof locateContextFile>[0], sessionId: string, id: string | undefined): { path: string } | { error: string } {
  const key = `${sessions.getSession(sessionId)?.cwd ?? ''}\u0000${id ?? ''}`;
  const hit = skillPaths.get(key);
  if (hit && Date.now() - hit.at < SKILL_PATH_TTL_MS) return hit.found;
  const found = locateContextFile(sessions, sessionId, 'skill', id);
  if (skillPaths.size >= 100) skillPaths.clear();
  skillPaths.set(key, { at: Date.now(), found });
  return found;
}

/** True when a skill file's REAL path is inside a folder skills live in; a phone is refused otherwise. */
async function insideSkillsRoot(realFile: string, cwd: string | undefined): Promise<boolean> {
  const home = os.homedir();
  const roots = [path.join(home, '.claude', 'skills'), path.join(home, '.claude', 'plugins'), ...(cwd ? [path.join(cwd, '.claude', 'skills')] : [])];
  for (const r of roots) {
    const rr = await fs.promises.realpath(r).catch(() => null);
    if (rr && (realFile === rr || realFile.startsWith(rr + path.sep))) return true;
  }
  return false;
}

/**
 * One row of an Antigravity chat's panel. `file` comes from the chat's own record, never the request. A phone
 * still gets the deny list, regular-file and size checks.
 */
async function readAgyContextFile(file: string | null, phone: boolean): Promise<{ path: string; text: string; full: string; truncated: false } | { error: string }> {
  if (!file) return { error: 'not-found' };
  if (phone && await isPhoneDeniedFile(file)) return { error: KEPT_ON_COMPUTER };
  try {
    const real = await fs.promises.realpath(file);
    const st = await fs.promises.stat(real);
    if (!st.isFile()) return { error: 'unreadable' };
    if (phone && st.size > PHONE_CONTEXT_MAX_BYTES) return { error: 'too-large' };
    const text = await fs.promises.readFile(real, 'utf8');
    return { path: file, text, full: text, truncated: false };
  } catch { return { error: 'unreadable' }; }
}

/** Under YOUCODED_NATIVE=0 main refuses only the context-preference channels; refusing more would change what
 *  an existing session can do. */
function requireNativeEnabled(ctx: MainChannelCtx): NonNullable<MainChannelCtx['runtime']> {
  if (!ctx.runtime || process.env.YOUCODED_NATIVE === '0') throw new Error('Native context preferences are not supported');
  return ctx.runtime;
}

/** So the resume selector shows a swapped model without waiting for the next turn. */
async function recordModelUsed(ctx: MainChannelCtx, sessionId: string): Promise<void> {
  const ref = await ctx.runtime?.resolvePortableModel(sessionId);
  if (ref) noteModelUsed(sessionId, ref);
}

/**
 * Destin, watching deck W-13, 2026-12-07: full parity. For a chat this window only WATCHES, hand the control to the device running it (a named call, mesh-remote-chats.ts) and return what that call
 * answers; for any other chat return undefined so the caller does what it always did. A fire-and-forget caller gets a true/undefined "it went to the other device" and a refusal is pushed to the window as data.
 */
function watchedOr(sessionId: unknown, what: Parameters<NonNullable<ReturnType<typeof remoteChats>>['nativeControl']>[1], payload: Record<string, unknown>): any {
  const watching = remoteChats();
  if (typeof sessionId !== 'string' || !watching?.owns(sessionId)) return undefined;
  return watching.nativeControl(sessionId, what, payload).then((r) => (r.ok ? (r.result ?? true) : (what === 'kill-shell' ? { ok: false as const, reason: r.reason ?? 'not-reachable' } : false)));
}

/** Sends another device made, by chat + send id, with a digest of the words and files: a repeat of the same send is recognised, the same id with other words is refused. In memory, bounded (the host's record is in memory too). */
const peerSends = new Map<string, string>();
const sendDigest = (text: unknown, files: string[]): string => createHash('sha256').update(String(text ?? '')).update('\0').update(JSON.stringify(files)).digest('hex');

/**
 * One message to an Antigravity chat, answered in native:send's own vocabulary.
 *  delivered -> 'sent' (a mid-turn steer is also 'sent': agy folds it in, nothing queues on our side);
 *  not-sent  -> 'failed' (nothing was written, so the screen keeps the draft);
 *  uncertain -> THROWS: the prompt may have been seen, and an answered 'failed' would claim "not sent". A rejected invoke is the
 *  screen's existing "couldn't tell" path (no result -> send-unconfirmed notice, text kept, never resent on its own).
 */
async function sendToAgy(runtime: NonNullable<MainChannelCtx['runtime']>, sessionId: string, text: string, files: string[], sendId: string | undefined) {
  // The chain covers only preparation: agy may take minutes to answer, and the next message must not wait.
  const previous = sendChains.get(sessionId);
  const handOver = async () => {
    await previous;
    const prepared = await promptBlocks(files, runtime.imagePreparer);
    // Wrapped, not awaited: the caller waits for agy's answer, the chain does not.
    return prepared.ok ? { answer: runtime.agy.send(sessionId, text, prepared.blocks) } : prepared;
  };
  // A plain message with nothing ahead goes out at once.
  const handed = files.length || previous ? await chainSend(sessionId, handOver()) : { answer: runtime.agy.send(sessionId, text, []) };
  if (!('answer' in handed)) return { status: 'failed' as const, reason: handed.reason, file: handed.file };
  const result = await handed.answer;
  if (result.status === 'uncertain') throw new Error(result.reason);
  // Separate reasons: "no longer running" is untrue while agy is compacting or refused one message.
  if (result.status === 'not-sent') return { status: 'failed' as const, reason: result.compacting ? 'compacting' as const : result.signedOut ? 'signed-out' as const : result.cardWaiting ? 'card-waiting' as const : result.refused ? 'refused' as const : 'not-live' as const };
  if (sendId !== undefined) runtime.records.noteSend(sessionId, sendId);
  noteMilestone('first_message');
  return { status: 'sent' as const };
}

export const nativeChannels: MainChannelDef[] = [
  // Answers {status:'sent'|'queued'|'failed'} for truthful bubbles; send() never throws.
  defineChannel({
    name: IPC.NATIVE_SEND, kind: 'handle', peerAllowed: true, scope: 'session',
    handler: async ({ sessionId, text, attachments, sendId }, ctx) => {
      // Only text paths reach the host.
      const files = (Array.isArray(attachments) ? attachments : []).filter((a): a is string => typeof a === 'string');
      // Destin, watching deck W-13, 2026-12-07: full parity. A chat this window only WATCHES: the message (with its attachments, already uploaded to the device running it) goes there as a named call. Never to a local runtime, which has no such session.
      const watching = remoteChats();
      if (watching?.owns(sessionId)) return watching.nativeSend(sessionId, String(text ?? ''), files, typeof sendId === 'string' && sendId ? sendId : `w${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`);
      // A chat being moved to another device takes no NEW message (mesh/move-chat.ts hold): the words stay in the box, and the sentence names the device. WHY before anything else local: it is the same hold Claude Code chats get, for every way a message arrives (a window, a phone, a paired device).
      const moving = meshMoveHold(sessionId); if (moving !== null) return moving ? { status: 'failed' as const, reason: 'moving' as const, to: moving } : { status: 'failed' as const, reason: 'changed' as const };
      if (!ctx.runtime) return NOT_LIVE_SEND;
      const runtime = ctx.runtime;
      if (runtime.agy.has(sessionId)) return sendToAgy(runtime, sessionId, text, files, sendId);
      // Judged at receipt: a draft received while blocked must not be accepted later, after image preparation.
      const admission = runtime.nativeHost.inputAdmission(sessionId);
      if (!admission) return { status: 'failed' as const, reason: runtime.nativeHost.startupStateFor(sessionId) ? 'initializing' as const : 'not-live' as const };
      const previous = sendChains.get(sessionId) ?? Promise.resolve();
      const turn = previous.then(async () => {
        // A repeat of a message another device already sent (it asked again after a slow answer): the same id AND the same words is NOT delivered twice; `queued` draws nothing on the sender, the host's own transcript shows it once.
        // The same id with DIFFERENT words is refused loudly (never answered "queued", which would swallow the new words).
        if (ctx.peer && typeof sendId === 'string') {
          const seen = peerSends.get(`${sessionId}\0${sendId}`);
          if (seen !== undefined) return seen === sendDigest(text, files) ? { status: 'queued' as const, queueId: sendId } : { status: 'failed' as const, reason: 'send-id-reused' as const };
        }
        // Pictures are prepared (shrunk to a cached copy when over the model's limits) BEFORE the synchronous send.
        const modelFiles = await modelPathsFor(runtime, sessionId, files);
        if (!runtime.nativeHost.inputAdmissionCurrent(sessionId, admission)) return { status: 'failed' as const, reason: 'changed' as const };
        const result = runtime.nativeHost.send(sessionId, text, files, modelFiles);
        // The host took it (sent now, or queued behind the running turn): note the id so a phone that lost the answer can learn so (R5-4b).
        // A 'failed' answer is NOT noted: the host did not accept it, which is exactly what "not received" means.
        if (sendId !== undefined && result && result.status !== 'failed') {
          runtime.records.noteSend(sessionId, sendId);
          if (ctx.peer) { peerSends.set(`${sessionId}\0${sendId}`, sendDigest(text, files)); if (peerSends.size > 500) peerSends.delete(peerSends.keys().next().value as string); }
        }
        // The setup staircase's last step (deck U-2); an in-memory check after the first send.
        if (result && result.status !== 'failed') noteMilestone('first_message');
        return result;
      });
      return chainSend(sessionId, turn);
    },
  }),
  defineChannel({ name: IPC.NATIVE_QUEUE_REMOVE, kind: 'handle', peerAllowed: true, scope: 'session', handler: ({ sessionId, queueId }, ctx) => watchedOr(sessionId, 'queue-remove', { queueId }) ?? (ctx.runtime ? ctx.runtime.nativeHost.removeQueued(sessionId, queueId) : false) }),
  defineChannel({ name: IPC.NATIVE_QUEUE_SEND_NOW, kind: 'handle', peerAllowed: true, scope: 'session', handler: ({ sessionId, queueId }, ctx) => watchedOr(sessionId, 'queue-send-now', { queueId }) ?? (meshMoveHold(sessionId) !== null ? false : ctx.runtime ? ctx.runtime.nativeHost.sendQueuedNow(sessionId, queueId) : false) }),
  // Fire-and-forget: the host never throws for an unknown id.
  defineChannel({ name: IPC.NATIVE_INTERRUPT, kind: 'on', peerAllowed: true, scope: 'session', handler: ({ sessionId }, ctx) => {
    if (watchedOr(sessionId, 'stop', {})) return;
    if (ctx.runtime?.agy.has(sessionId)) { ctx.runtime.agy.stop(sessionId); return; }
    ctx.runtime?.nativeHost.interrupt(sessionId);
  } }),
  defineChannel({ name: IPC.NATIVE_RETRY, kind: 'on', peerAllowed: true, scope: 'session', handler: ({ sessionId }, ctx) => { if (watchedOr(sessionId, 'retry', {}) || meshMoveHold(sessionId) !== null) return; ctx.runtime?.nativeHost.retryStalledStep(sessionId); } }),
  // Try again / Keep going on an ended turn; the host refuses it unless the session is idle.
  defineChannel({ name: IPC.NATIVE_CONTINUE_TURN, kind: 'on', peerAllowed: true, scope: 'session', handler: ({ sessionId }, ctx) => { if (watchedOr(sessionId, 'continue', {}) || meshMoveHold(sessionId) !== null) return; ctx.runtime?.nativeHost.continueTurn(sessionId); } }),
  defineChannel({ name: IPC.NATIVE_STARTUP_ACTION, kind: 'handle', handler: ({ sessionId, attemptId, action }, ctx) => {
    const host = ctx.runtime?.nativeHost;
    const ok = host?.startupAction(sessionId, attemptId, action) ?? false;
    return { ok, ...(host?.startupStateFor(sessionId) ? { state: host.startupStateFor(sessionId) } : {}) };
  } }),
  // Never throws across the bridge: a failure is a coded reason.
  defineChannel({
    name: IPC.NATIVE_COMPACT, kind: 'handle', peerAllowed: true, scope: 'session',
    handler: async ({ sessionId, focus }, ctx) => {
      // Destin, watching deck W-13, 2026-12-07: full parity. On a chat another device runs, the running device compacts it.
      const w = watchedCall(sessionId, 'native:compact', focus === undefined ? {} : { focus }, (r) => ({ ok: false as const, reason: 'error', detail: watchFailureText(r) })); if (w) return w as any;
      { const moving = meshMoveHold(sessionId); if (moving !== null) return { ok: false as const, reason: 'error', detail: movingWords(moving) } as any; }
      if (ctx.runtime?.agy.has(sessionId)) return ctx.runtime.agy.compact(sessionId, focus);
      try { return ctx.runtime ? await ctx.runtime.nativeHost.compact(sessionId, focus) : { ok: false as const, reason: 'not-live' }; }
      catch (err: any) { return { ok: false as const, reason: 'error', detail: err?.message ?? String(err) }; }
    },
  }),
  // /clear and /skill-name, deliberately open to a phone.
  defineChannel({
    name: IPC.NATIVE_CLEAR, kind: 'handle', peerAllowed: true, scope: 'session',
    handler: ({ sessionId }, ctx) => {
      const w = watchedCall(sessionId, 'native:clear', {}, (r) => ({ ok: false as const, reason: 'error', detail: watchFailureText(r) })); if (w) return w as any;
      { const moving = meshMoveHold(sessionId); if (moving !== null) return { ok: false as const, reason: 'error', detail: movingWords(moving) } as any; }
      if (ctx.runtime?.agy.has(sessionId)) return ctx.runtime.agy.clear(sessionId);
      try { return ctx.runtime!.nativeHost.clear(sessionId); }
      catch (err: any) { return { ok: false as const, reason: 'error', detail: err?.message ?? String(err) }; }
    },
  }),
  defineChannel({
    name: IPC.NATIVE_INVOKE_SKILL, kind: 'handle', peerAllowed: true, scope: 'session',
    handler: async ({ sessionId, skill, args }, ctx) => {
      const w = watchedCall(sessionId, 'native:invoke-skill', { skill, ...(args === undefined ? {} : { args }) }, (r) => ({ ok: false as const, reason: 'error', detail: watchFailureText(r) })); if (w) return w as any;
      { const moving = meshMoveHold(sessionId); if (moving !== null) return { ok: false as const, reason: 'error', detail: movingWords(moving) } as any; }
      try { return await ctx.runtime!.nativeHost.invokeSkill(sessionId, skill, args); }
      catch (err: any) { return { ok: false as const, reason: 'error', detail: err?.message ?? String(err) }; }
    },
  }),

  // The picker's switch; the model-used write happens only once it really switched.
  defineChannel({
    name: IPC.NATIVE_SWITCH_MODEL, kind: 'handle', peerAllowed: true, scope: 'session',
    handler: async ({ sessionId, binding, summarize }, ctx) => {
      // Destin, watching deck W-13, 2026-12-07: full parity. The running device checks the model against ITS OWN list and does the switch; a refusal comes back as the picker's own "failed" answer (it never closes as if it changed).
      const w = watchedCall(sessionId, 'native:switch-model', { binding, ...(summarize === undefined ? {} : { summarize }) }, (r) => ({ status: 'failed' as const, reason: 'error' as const, detail: watchFailureText(r) })); if (w) return w as any;
      try {
        if (!ctx.runtime) return { status: 'failed' as const, reason: 'not-live' as const };
        // Antigravity: `{ modelId:'', effort }` sets only the thinking level; a modelId sets only the model family.
        if (ctx.runtime.agy.has(sessionId)) {
          const { effort, mode } = binding as { effort?: unknown; mode?: unknown };
          // WHY not native:set-permission-mode: that channel's word is recorded as the app's own `permissionMode`, where "auto" switches a check off.
          if (typeof mode === 'string' && mode) return await ctx.runtime.agy.setMode(sessionId, mode);
          if (typeof effort === 'string' && effort) return await ctx.runtime.agy.setEffort(sessionId, effort);
          return await ctx.runtime.agy.setModel(sessionId, binding.modelId);
        }
        const result = await ctx.runtime.nativeHost.switchModel(sessionId, binding, summarize === true);
        if (result.status === 'switched') await recordModelUsed(ctx, sessionId);
        return result;
      } catch (err: any) { return { status: 'failed' as const, reason: 'error' as const, detail: err?.message ?? String(err) }; }
    },
  }),
  // One chat's context size; unknown sizes are refused here.
  defineChannel({
    name: IPC.NATIVE_SET_CONTEXT_SIZE, kind: 'handle',
    handler: async ({ sessionId, mode, summarize }, ctx) => {
      try {
        if (!ctx.runtime) return { status: 'failed' as const, reason: 'not-live' as const };
        if (!isContextMode(mode)) return { status: 'failed' as const, reason: 'error' as const, detail: 'Unknown context size.' };
        return await ctx.runtime.nativeHost.setContextSize(sessionId, mode, summarize === true);
      } catch (err: any) { return { status: 'failed' as const, reason: 'error' as const, detail: err?.message ?? String(err) }; }
    },
  }),
  // Thinking effort for ONE chat; the host refuses unknown values.
  defineChannel({
    name: IPC.NATIVE_SET_EFFORT, kind: 'handle',
    handler: async ({ sessionId, effort }, ctx) => {
      try {
        if (!ctx.runtime) return { status: 'failed' as const, reason: 'not-live' as const };
        return await ctx.runtime.nativeHost.setEffort(sessionId, effort);
      } catch (err: any) { return { status: 'failed' as const, reason: 'error' as const, detail: err?.message ?? String(err) }; }
    },
  }),
  defineChannel({
    name: IPC.NATIVE_SET_BINDING, kind: 'handle',
    handler: async ({ sessionId, binding }, ctx) => {
      if (meshMoveHold(sessionId) !== null) return false;   // WHY: the chat is moving with the model it has; a change now would be lost or split the two devices
      const ok = ctx.runtime ? await ctx.runtime.nativeHost.setBinding(sessionId, binding) : false;
      if (ok) await recordModelUsed(ctx, sessionId);
      return ok;
    },
  }),
  // setPermissionMode THROWS on an unknown mode, so no false "applied".
  defineChannel({
    name: IPC.NATIVE_SET_PERMISSION_MODE, kind: 'handle', peerAllowed: true, scope: 'session',
    // Destin, watching deck W-13: full parity. The mode of a chat another device runs is changed by that device (its own list of modes); a refusal THROWS, which the chip reads as "leave the mode as it was".
    // WHY the throw while moving: the mode goes with the chat; the chip reads a throw as "leave it as it was"
    handler: ({ sessionId, mode }, ctx) => { const moving = meshMoveHold(sessionId); if (moving !== null) throw new Error(movingWords(moving)); return (watchedCall(sessionId, 'native:set-permission-mode', { mode }, (r) => { throw new Error(watchFailureText(r)); }) as any) ?? (ctx.runtime ? ctx.runtime.nativeHost.setPermissionMode(sessionId, mode) : null) as any; },
  }),
  // Read-only, never throws; 'ask' is the host's own default for an unknown or non-live id.
  defineChannel({ name: IPC.NATIVE_GET_PERMISSION_MODE, kind: 'handle', peerAllowed: true, scope: 'session', handler: ({ sessionId }, ctx) => (watchedCall(sessionId, 'native:get-permission-mode', {}, (r) => { throw new Error(watchFailureText(r)); }) as any) ?? (ctx.runtime ? ctx.runtime.nativeHost.getPermissionMode(sessionId) : 'ask') }),
  defineChannel({ name: IPC.NATIVE_GET_CONTEXT_PREFERENCES, kind: 'handle', handler: (_p, ctx) => requireNativeEnabled(ctx).contextSettings.read() }),
  defineChannel({
    name: IPC.NATIVE_SET_CONTEXT_PREFERENCES, kind: 'handle',
    // WHY refuse an absent runtime: a success would claim a save that never happened.
    handler: ({ patch }, ctx) => requireNativeEnabled(ctx).contextSettings.update(patch),
  }),
  defineChannel({ name: IPC.NATIVE_GET_STEP_GUARD, kind: 'handle', handler: (_p, ctx) => ctx.runtime ? ctx.runtime.stepGuardSettings.read() : null }),
  defineChannel({ name: IPC.NATIVE_SET_STEP_GUARD, kind: 'handle', handler: ({ value }, ctx) => ctx.runtime ? ctx.runtime.stepGuardSettings.update(value) : null }),

  defineChannel({ name: IPC.NATIVE_SESSIONS_LIST, kind: 'handle', handler: (_p, ctx) => ctx.runtime ? ctx.runtime.nativeHost.listAsync() : [] }),
  // G-1: the Bash card's Stop button, on every surface.
  defineChannel({ name: IPC.NATIVE_KILL_SHELL, kind: 'handle', peerAllowed: true, scope: 'session', handler: ({ sessionId, shellId }, ctx) => watchedOr(sessionId, 'kill-shell', { shellId }) ?? (ctx.runtime ? ctx.runtime.nativeHost.killShell(sessionId, shellId) : { ok: false as const, reason: 'not-live' }) }),
  // The password never leaves this expression: it is read once, handed to the host, and nothing here (and
  // nothing the table logs, which is only an error's message) retains or prints it. A non-string or empty one
  // is refused as `false`, the host's own "unknown or expired ask" answer, rather than thrown at.
  defineChannel({
    name: IPC.NATIVE_SUBMIT_ADMIN_PASSWORD, kind: 'handle',
    handler: (payload, ctx) => ctx.runtime && typeof payload?.password === 'string' && payload.password.length > 0
      ? ctx.runtime.nativeHost.submitAdminPassword(payload.requestId, payload.password)
      : false,
  }),
  // "What the assistant was given": one file's text. The assistant host answers for its own sessions; others are
  // read from disk. A phone gets only instruction and skill files, judged on the REAL path, found from an open
  // session's folder.
  defineChannel({
    name: IPC.NATIVE_SESSION_CONTEXT_TEXT, kind: 'handle',
    handler: async ({ sessionId, kind, id }, ctx) => {
      // First: an Antigravity chat's files come from its own record; the lookups below would open Claude's.
      const agyFile = await ctx.runtime?.agy?.contextFile?.(sessionId, kind, id);
      if (agyFile !== undefined) return readAgyContextFile(agyFile, ctx.door === 'remote' || !ctx.desktop);
      const host = ctx.runtime?.nativeHost;
      if (ctx.door === 'remote' || !ctx.desktop) {
        // A phone reads only these three kinds. For a skill it sends an id; the computer finds the folder.
        if ((kind !== 'project' && kind !== 'user' && kind !== 'skill') || !ctx.remote) {
          if (!host) return { error: 'not-live' };
          return host.sessionContextText(sessionId, kind as 'project' | 'skill', id);
        }
        const sessions = { getSession: (sid: string) => { const cwd = ctx.remote!.sessionCwd(sid); return cwd ? { cwd } : undefined; } };
        const sessionCwd = sessions.getSession(sessionId)?.cwd;
        // One judge for every phone read. It must run BEFORE any byte is read and before the host is asked.
        const judge = async (file: string): Promise<{ real: string } | { error: string }> => {
          if (await isPhoneDeniedFile(file)) return { error: KEPT_ON_COMPUTER };
          try {
            const real = await fs.promises.realpath(file);
            const st = await fs.promises.stat(real);
            if (!st.isFile()) return { error: 'unreadable' };
            if (st.size > PHONE_CONTEXT_MAX_BYTES) return { error: 'too-large' };
            if (kind === 'skill' && !(await insideSkillsRoot(real, sessionCwd))) return { error: KEPT_ON_COMPUTER };
            return { real };
          } catch { return { error: 'unreadable' }; }
        };
        // Project files ask the host first; skills are judged first. The host's path is judged too.
        const askHost = async (): Promise<unknown | undefined> => {
          if (kind === 'user' || !host) return undefined;
          const fromHost = host.sessionContextText(sessionId, kind as 'project' | 'skill', id);
          if ('error' in fromHost && fromHost.error === 'not-live') return undefined;
          if (!('error' in fromHost)) {
            // No path means nothing to judge, so it is not sent: fall through to our own lookup.
            if (typeof fromHost.path !== 'string') return undefined;
            if (await isPhoneDeniedFile(fromHost.path)) return { error: KEPT_ON_COMPUTER };
            if ((fromHost.full?.length ?? fromHost.text?.length ?? 0) > PHONE_CONTEXT_MAX_BYTES) return { error: 'too-large' };
          }
          return fromHost;
        };
        if (kind === 'project') {
          const answered = await askHost();
          if (answered !== undefined) return answered as never;
        }
        if (kind === 'project' && !sessionCwd) return { error: 'not-live' };
        const found = kind === 'project' ? await findProjectInstructionsPath(sessionCwd!) : kind === 'skill' ? locateSkillCached(sessions, sessionId, id) : locateContextFile(sessions, sessionId, kind, id);
        const located = typeof found === 'string' ? { path: found } : found ?? { error: 'not-found' };
        if ('error' in located) {
          // The host may have loaded a skill our scan cannot place.
          if (kind === 'skill') { const answered = await askHost(); if (answered !== undefined) return answered as never; }
          return located;
        }
        const judged = await judge(located.path);
        if ('error' in judged) return judged;
        if (kind === 'skill') { const answered = await askHost(); if (answered !== undefined) return answered as never; }
        // Read exactly the path that was judged (no second lookup).
        try {
          const text = await fs.promises.readFile(judged.real, 'utf8');
          return { path: located.path, text, full: text, truncated: false };
        } catch { return { error: 'unreadable' }; }
      }
      if (kind !== 'user' && host) {
        const fromHost = host.sessionContextText(sessionId, kind, id);
        if (!('error' in fromHost) || fromHost.error !== 'not-live') return fromHost;
      }
      return readWholeContextFile(ctx.desktop.sessionManager, sessionId, kind, id);
    },
  }),
];
