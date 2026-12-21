// native.ts — the assistant's own session channels (native:*), one table entry each, served to the
// computer's windows and to a phone.
//
// WHY (2026-09-30 one-core R3-5): these were written twice (ipc-handlers.ts and `case`s in
// remote-server.ts) and had drifted. Both doors reach the SAME NativeSessionHost through the runtime
// (ctx.runtime), so almost every body is a one-liner. A phone that arrives with no runtime yet gets the
// same "not live" answers it always did.
//
// WHAT A PHONE SEES, before -> now (the R3-5 report has the full list):
//   - set-binding / switch-model now also record the model the conversation used (the computer did).
//   - native:send ignores attachments that are not text paths, as the phone's old case did (the
//     computer now does too).
//   - set-permission-mode with a bad mode now shows an error (it used to resolve an error object).
//   - clear and invoke-skill were refused to a phone (they had no phone case); so are the push channels.
//   - session-context-text answered from the assistant host only; the computer's extra plain file read for Claude Code
//     sessions and the user-level file was NOT given to a phone.
//   R6-1 (2026-10-01; Destin, 2026-09-30, answers 8 and 9): clear and invoke-skill are open to a phone, and a phone now gets the
//   instruction-file read too, through the phone's own deny list (see the session-context-text entry).
import fs from 'fs';
import os from 'os';
import path from 'path';
import { IPC } from '../../shared/backend-contract';
import { isContextMode } from '../../shared/context-preferences';
import { findProjectInstructionsPath, locateContextFile, readWholeContextFile } from '../claude-code-context';
import { isPhoneDeniedFile, KEPT_ON_COMPUTER } from '../phone-read-deny';
import { noteModelUsed } from '../conversations/service';
import { defineChannel, type MainChannelCtx, type MainChannelDef } from './channel-def';
import { promptBlocks } from '../agy/attachments';
import { noteMilestone } from '../analytics-service';
import { deliverableImageMediaType } from '../harness/image-support';
import type { ModelAttachment } from '../harness/busy-message-boundary';
import type { RemoteNativeRuntime } from '../create-runtime';

/** The most a phone is sent of one instruction file (the computer's panel has no cap; instruction files are small). */
const PHONE_CONTEXT_MAX_BYTES = 1024 * 1024;
const NOT_LIVE_SEND = { status: 'failed', reason: 'not-live' } as const;

// WHY a per-session chain: send() is synchronous by contract (native-runtime.md),
// so the one async step a big picture needs — shrinking it to a cached file —
// runs here first. Chaining per session keeps order: a plain follow-up typed
// while a picture is still being prepared must not reach the host first.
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
      // WHY the original's size rides along: the model is told the picture was shrunk
      // (userAttachmentParts' "downscaled" note). The preparer already read that
      // header (async), so the send path adds no file read at all.
      if (r.kind === 'prepared') return { path: r.path, original: { path: f, width: r.width, height: r.height } };
      // A refusal travels WITH its reason so the model is told preparation failed
      // (and why), not that the picture is merely over a size limit.
      if (r.kind === 'refused') return { path: f, prepareFailed: r.reason };
      return f;
    } catch { return f; }   // the gate still refuses an unprepared oversized file, with a note
  }));
}

/** WHY a short cache (R6-3 review): finding a skill's file runs the computer's skill scan (synchronous reads across every plugin), and a phone could
 *  ask in a loop. A found path is kept for a few seconds; it is judged again on every read, so a stale entry can never skip a check. */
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

/** True when a skill file's REAL path sits inside a folder skills live in: the user's skills and plugins folders, or the session folder's own
 *  `.claude/skills`. (A skill folder that is a link to a repository elsewhere is refused on a phone; the computer's own panel still shows it.) */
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
 * One row of an Antigravity chat's panel, read whole (agy's 24 KB cut is not shown; agy-context.ts says why). `file` comes from the chat's
 * own record, never the request. A phone still gets the same protections every phone read has: the deny list on the real path, a
 * regular file, a sane size. WHY no skills-folder check for a phone: that check exists because a phone names a skill by id and the
 * computer had to place it; here the computer's own scan placed it, in the folders agy documents.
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

/** The guard for the context-preference channels. NOT the only reader of the YOUCODED_NATIVE=0 kill switch:
 *  preload.ts (three places), remote-server.ts and create-runtime.ts (ChatGPT) also read their switches (corrected 2026-12 hygiene; the old comment said "the one place").
 *  WHY it still guards only the context-preference channels: that is all the switch has ever refused in
 *  main (the renderer hides the rest via `native.supported`), and refusing more here would change what an
 *  existing session can do under the switch. */
function requireNativeEnabled(ctx: MainChannelCtx): NonNullable<MainChannelCtx['runtime']> {
  if (!ctx.runtime || process.env.YOUCODED_NATIVE === '0') throw new Error('Native context preferences are not supported');
  return ctx.runtime;
}

/** After a successful mid-session model swap: record the model used so the resume selector reflects it
 *  without waiting for the next turn (the computer always did this; a phone's swap now does too). */
async function recordModelUsed(ctx: MainChannelCtx, sessionId: string): Promise<void> {
  const ref = await ctx.runtime?.resolvePortableModel(sessionId);
  if (ref) noteModelUsed(sessionId, ref);
}

/**
 * One message to an Antigravity chat, answered in native:send's own vocabulary.
 *  delivered -> 'sent' (a mid-turn steer is also 'sent': agy folds it in, nothing queues on our side);
 *  not-sent  -> 'failed' (nothing was written, so the screen keeps the draft);
 *  uncertain -> THROWS: the prompt may have been seen, and an answered 'failed' would claim "not sent". A rejected invoke is the
 *  screen's existing "couldn't tell" path (no result -> send-unconfirmed notice, text kept, never resent on its own).
 */
async function sendToAgy(runtime: NonNullable<MainChannelCtx['runtime']>, sessionId: string, text: string, files: string[], sendId: string | undefined) {
  // WHY the chain only covers the preparation: a message typed while a picture is still being read must not overtake it, but agy may
  // take minutes to answer a message sent mid-turn, and the next one must not wait for that.
  const previous = sendChains.get(sessionId);
  const handOver = async () => {
    await previous;
    const prepared = await promptBlocks(files, runtime.imagePreparer);
    // Wrapped, not awaited: the caller waits for agy's answer, the chain does not.
    return prepared.ok ? { answer: runtime.agy.send(sessionId, text, prepared.blocks) } : prepared;
  };
  // WHY a plain message with nothing ahead of it skips the chain: it goes out at once, exactly as before.
  const handed = files.length || previous ? await chainSend(sessionId, handOver()) : { answer: runtime.agy.send(sessionId, text, []) };
  if (!('answer' in handed)) return { status: 'failed' as const, reason: handed.reason, file: handed.file };
  const result = await handed.answer;
  if (result.status === 'uncertain') throw new Error(result.reason);
  // WHY more than one answer: "no longer running" is untrue when agy is running and is compacting, or turned this one message down.
  if (result.status === 'not-sent') return { status: 'failed' as const, reason: result.compacting ? 'compacting' as const : result.signedOut ? 'signed-out' as const : result.cardWaiting ? 'card-waiting' as const : result.refused ? 'refused' as const : 'not-live' as const };
  if (sendId !== undefined) runtime.records.noteSend(sessionId, sendId);
  noteMilestone('first_message');
  return { status: 'sent' as const };
}

export const nativeChannels: MainChannelDef[] = [
  // ── Sending and queueing ────────────────────────────────────────────────────
  // M1: answers {status:'sent'|'queued'|'failed'} so the screen can draw truthful bubbles; send() never throws.
  defineChannel({
    name: IPC.NATIVE_SEND, kind: 'handle',
    handler: async ({ sessionId, text, attachments, sendId }, ctx) => {
      // Only text paths are handed to the host (the phone's old rule; a hand-made message cannot slip anything else in).
      const files = (Array.isArray(attachments) ? attachments : []).filter((a): a is string => typeof a === 'string');
      if (!ctx.runtime) return NOT_LIVE_SEND;
      const runtime = ctx.runtime;
      // Antigravity chats ride this channel too. WHY not a new `agy:send` channel (slice 2a-ii): the screen's send path, the phone door,
      // the send-outcome bookkeeping (noteSend) and the channel-parity tests already exist for exactly this request/answer shape; a
      // second channel would need its own contract row, preload entry, remote-shim case and parity tests for no new capability.
      if (runtime.agy.has(sessionId)) return sendToAgy(runtime, sessionId, text, files, sendId);
      // WHY receipt-time admission: a draft received while blocked must not wait
      // in image preparation and silently become accepted when startup later finishes.
      const admission = runtime.nativeHost.inputAdmission(sessionId);
      if (!admission) return { status: 'failed' as const, reason: runtime.nativeHost.startupStateFor(sessionId) ? 'initializing' as const : 'not-live' as const };
      const previous = sendChains.get(sessionId) ?? Promise.resolve();
      const turn = previous.then(async () => {
        // Pictures are prepared (shrunk to a cached copy when over the model's limits) BEFORE the synchronous send.
        const modelFiles = await modelPathsFor(runtime, sessionId, files);
        if (!runtime.nativeHost.inputAdmissionCurrent(sessionId, admission)) return { status: 'failed' as const, reason: 'changed' as const };
        const result = runtime.nativeHost.send(sessionId, text, files, modelFiles);
        // The host took it (sent now, or queued behind the running turn): note the id so a phone that lost the answer can learn so (R5-4b).
        // A 'failed' answer is NOT noted: the host did not accept it, which is exactly what "not received" means.
        if (sendId !== undefined && result && result.status !== 'failed') runtime.records.noteSend(sessionId, sendId);
        // The setup staircase's last step (deck U-2); an in-memory check after the first send.
        if (result && result.status !== 'failed') noteMilestone('first_message');
        return result;
      });
      return chainSend(sessionId, turn);
    },
  }),
  defineChannel({ name: IPC.NATIVE_QUEUE_REMOVE, kind: 'handle', handler: ({ sessionId, queueId }, ctx) => ctx.runtime ? ctx.runtime.nativeHost.removeQueued(sessionId, queueId) : false }),
  defineChannel({ name: IPC.NATIVE_QUEUE_SEND_NOW, kind: 'handle', handler: ({ sessionId, queueId }, ctx) => ctx.runtime ? ctx.runtime.nativeHost.sendQueuedNow(sessionId, queueId) : false }),
  // Fire-and-forget: the host never throws for an unknown id.
  defineChannel({ name: IPC.NATIVE_INTERRUPT, kind: 'on', handler: ({ sessionId }, ctx) => {
    // WHY the same channel: an Antigravity Stop is `session/cancel` (PROVIDER_CAPS.stopVia 'acp-cancel'); the screen already calls this for a native Stop.
    if (ctx.runtime?.agy.has(sessionId)) { ctx.runtime.agy.stop(sessionId); return; }
    ctx.runtime?.nativeHost.interrupt(sessionId);
  } }),
  defineChannel({ name: IPC.NATIVE_RETRY, kind: 'on', handler: ({ sessionId }, ctx) => { ctx.runtime?.nativeHost.retryStalledStep(sessionId); } }),
  // Try again / Keep going on an ended turn; the host refuses it unless the session is idle.
  defineChannel({ name: IPC.NATIVE_CONTINUE_TURN, kind: 'on', handler: ({ sessionId }, ctx) => { ctx.runtime?.nativeHost.continueTurn(sessionId); } }),
  defineChannel({ name: IPC.NATIVE_STARTUP_ACTION, kind: 'handle', handler: ({ sessionId, attemptId, action }, ctx) => {
    const host = ctx.runtime?.nativeHost;
    const ok = host?.startupAction(sessionId, attemptId, action) ?? false;
    return { ok, ...(host?.startupStateFor(sessionId) ? { state: host.startupStateFor(sessionId) } : {}) };
  } }),
  // Never throws across the bridge: a failure is a coded reason the screen can explain (error-message-standards.md).
  defineChannel({
    name: IPC.NATIVE_COMPACT, kind: 'handle',
    handler: async ({ sessionId, focus }, ctx) => {
      // An Antigravity chat compacts with agy's own command and answers in the same reasons, so every screen says the same things.
      if (ctx.runtime?.agy.has(sessionId)) return ctx.runtime.agy.compact(sessionId, focus);
      try { return ctx.runtime ? await ctx.runtime.nativeHost.compact(sessionId, focus) : { ok: false as const, reason: 'not-live' }; }
      catch (err: any) { return { ok: false as const, reason: 'error', detail: err?.message ?? String(err) }; }
    },
  }),
  // /clear and /skill-name.
  // WHY open to a phone (R6-1; Destin, 2026-09-30: "a phone may clear a session and run a skill command. Yes."): the bodies already
  // worked for any caller (they only reach the assistant host through ctx.runtime, which the phone's door fills too).
  defineChannel({
    name: IPC.NATIVE_CLEAR, kind: 'handle',
    handler: ({ sessionId }, ctx) => {
      if (ctx.runtime?.agy.has(sessionId)) return ctx.runtime.agy.clear(sessionId);
      try { return ctx.runtime!.nativeHost.clear(sessionId); }
      catch (err: any) { return { ok: false as const, reason: 'error', detail: err?.message ?? String(err) }; }
    },
  }),
  defineChannel({
    name: IPC.NATIVE_INVOKE_SKILL, kind: 'handle',
    handler: async ({ sessionId, skill, args }, ctx) => {
      try { return await ctx.runtime!.nativeHost.invokeSkill(sessionId, skill, args); }
      catch (err: any) { return { ok: false as const, reason: 'error', detail: err?.message ?? String(err) }; }
    },
  }),

  // ── Models and modes ────────────────────────────────────────────────────────
  // U11: the picker's switch; the model-used write happens only once the switch really happened.
  defineChannel({
    name: IPC.NATIVE_SWITCH_MODEL, kind: 'handle',
    handler: async ({ sessionId, binding, summarize }, ctx) => {
      try {
        if (!ctx.runtime) return { status: 'failed' as const, reason: 'not-live' as const };
        // WHY the same channel: the picker, the phone door and the Android shell already call it; an Antigravity chat answers in the same
        // vocabulary (switched / failed + agy's own message). Its model is agy's own family id, so there is no fit check, summary or provider.
        // WHY effort rides the same channel (no new one): `{ providerId:'antigravity', modelId:'', effort }` sets the thinking level and nothing else;
        // a binding with a modelId sets the FAMILY and never touches the level. The phone door is already open for this channel, and the answers are identical.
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
  // Card #342: one chat's size from the Context popup. An unknown size is refused here, so
  // the host only ever sees standard / medium / long.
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
  // The model picker's Effort row: how hard the model thinks in ONE chat, remembered for that chat.
  // An unknown value is refused by the host, so only a level, "off" or "auto" is ever stored.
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
      const ok = ctx.runtime ? await ctx.runtime.nativeHost.setBinding(sessionId, binding) : false;
      if (ok) await recordModelUsed(ctx, sessionId);
      return ok;
    },
  }),
  // setPermissionMode THROWS on an unknown mode: the caller sees the failure instead of a false "applied".
  // A phone with no runtime answers null, as it did.
  defineChannel({
    name: IPC.NATIVE_SET_PERMISSION_MODE, kind: 'handle',
    handler: ({ sessionId, mode }, ctx) => (ctx.runtime ? ctx.runtime.nativeHost.setPermissionMode(sessionId, mode) : null) as any,
  }),
  // Read-only, never throws; 'ask' is the host's own default for an unknown or non-live id.
  defineChannel({ name: IPC.NATIVE_GET_PERMISSION_MODE, kind: 'handle', handler: ({ sessionId }, ctx) => ctx.runtime ? ctx.runtime.nativeHost.getPermissionMode(sessionId) : 'ask' }),
  defineChannel({ name: IPC.NATIVE_GET_CONTEXT_PREFERENCES, kind: 'handle', handler: (_p, ctx) => requireNativeEnabled(ctx).contextSettings.read() }),
  defineChannel({
    name: IPC.NATIVE_SET_CONTEXT_PREFERENCES, kind: 'handle',
    // WHY refuse an absent runtime: a success would claim a save that never happened.
    handler: ({ patch }, ctx) => requireNativeEnabled(ctx).contextSettings.update(patch),
  }),
  defineChannel({ name: IPC.NATIVE_GET_STEP_GUARD, kind: 'handle', handler: (_p, ctx) => ctx.runtime ? ctx.runtime.stepGuardSettings.read() : null }),
  // Default ON when there is no runtime to ask.
  defineChannel({ name: IPC.NATIVE_SET_STEP_GUARD, kind: 'handle', handler: ({ value }, ctx) => ctx.runtime ? ctx.runtime.stepGuardSettings.update(value) : null }),

  // ── Reading what is there ───────────────────────────────────────────────────
  defineChannel({ name: IPC.NATIVE_SESSIONS_LIST, kind: 'handle', handler: (_p, ctx) => ctx.runtime ? ctx.runtime.nativeHost.listAsync() : [] }),
  // G-1: the Bash card's Stop button, on every surface.
  defineChannel({ name: IPC.NATIVE_KILL_SHELL, kind: 'handle', handler: ({ sessionId, shellId }, ctx) => ctx.runtime ? ctx.runtime.nativeHost.killShell(sessionId, shellId) : { ok: false as const, reason: 'not-live' } }),
  // The password never leaves this expression: it is read once, handed to the host, and nothing here (and
  // nothing the table logs, which is only an error's message) retains or prints it. A non-string or empty one
  // is refused as `false`, the host's own "unknown or expired ask" answer, rather than thrown at.
  defineChannel({
    name: IPC.NATIVE_SUBMIT_ADMIN_PASSWORD, kind: 'handle',
    handler: (payload, ctx) => ctx.runtime && typeof payload?.password === 'string' && payload.password.length > 0
      ? ctx.runtime.nativeHost.submitAdminPassword(payload.requestId, payload.password)
      : false,
  }),
  // "What the assistant was given": one file's text, read when its row is opened. The assistant host answers
  // for its own sessions (only it knows the budget the text was cut to); a Claude Code session and the user-level
  // instructions have no host answer, so the file is read plainly.
  // WHY a phone gets that plain read now (R6-1; Destin, 2026-09-30, answer 9: the phone's panel may read the project and user
  // instruction files for Claude Code sessions, as the computer's does): so the phone's panel matches the computer's. What a phone
  // does NOT get: (a) a skill's file was withheld in R6-1 and is read from R6-3 on (same checks as the instruction files), and (b) any file the phone deny list refuses
  // (R3-SEC): the file is judged on its REAL path, so a CLAUDE.md that is really a link to a secret is refused with the same
  // "kept on the computer" answer every other phone read gives. The project file is found by walking up from the folder of a
  // session that is open right now, so a phone cannot name a folder of its own.
  defineChannel({
    name: IPC.NATIVE_SESSION_CONTEXT_TEXT, kind: 'handle',
    handler: async ({ sessionId, kind, id }, ctx) => {
      // WHY first, on every door (computer, Android app, phone): an Antigravity chat's rows are files its own record names
      // (agy/agy-context.ts). Claude's lookup below would open CLAUDE.md or ~/.claude instead, and the assistant host knows nothing of it.
      const agyFile = await ctx.runtime?.agy?.contextFile?.(sessionId, kind, id);
      if (agyFile !== undefined) return readAgyContextFile(agyFile, ctx.door === 'remote' || !ctx.desktop);
      const host = ctx.runtime?.nativeHost;
      if (ctx.door === 'remote' || !ctx.desktop) {
        // WHY these three and no others (R6-3; Destin, 2026-10-01: a skill's own file may show on a phone, under the same protections): a
        // phone may read the instruction files and a skill's SKILL.md, never any kind it invents (R6-1 review). Anything else gets the host's
        // own answer (which is what a phone always got), or not-live when there is no host. For a skill the phone sends only an id: the
        // skill's folder is looked up on the computer from its own skill scan, never taken from the phone.
        if ((kind !== 'project' && kind !== 'user' && kind !== 'skill') || !ctx.remote) {
          if (!host) return { error: 'not-live' };
          return host.sessionContextText(sessionId, kind as 'project' | 'skill', id);
        }
        const sessions = { getSession: (sid: string) => { const cwd = ctx.remote!.sessionCwd(sid); return cwd ? { cwd } : undefined; } };
        const sessionCwd = sessions.getSession(sessionId)?.cwd;
        // One judge for every phone read: the deny list on the real path, then a regular file of sane size, then (a skill only) a skills folder.
        // It runs BEFORE any byte is read, and BEFORE the assistant host is asked: the host's own skill read (harness skill-catalog) has no
        // deny list, size cap or file-type check, so a SKILL.md that is really a link to a key would otherwise reach the phone from a live
        // native session.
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
        // The assistant host answers for its own sessions (it knows the budget its text was cut to). A project file keeps its old order (host
        // first); a skill is judged first. Either way the path the host says it read is judged too, so an answer can never skip the checks.
        const askHost = async (): Promise<unknown | undefined> => {
          if (kind === 'user' || !host) return undefined;
          const fromHost = host.sessionContextText(sessionId, kind as 'project' | 'skill', id);
          if ('error' in fromHost && fromHost.error === 'not-live') return undefined;
          if (!('error' in fromHost)) {
            // The host already read it (its own business); a phone is sent it only if the path passes the deny list and the text is of sane size.
            // WHY an answer with no path is not sent (Destin, 2026-10-04, one-core merge review Q-3): with no path there is nothing to judge, and
            // an unjudged answer is exactly what the deny list exists to stop. Falling through lets the computer's own lookup find and judge the file.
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
          // A skill the computer's scan cannot place may still be one the assistant host loaded: its answer is judged like any other.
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
