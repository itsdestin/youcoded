// Dev-only: turns a JSONL fixture into ordered blocks by running its entries through the real chat
// reducer, so reducer drift shows here. Order is tracked while walking: `session.toolCalls` alone would
// lose the interleaving with text.
// 
//   `text`           — a gallery annotation, never dispatched.
//   `assistant_text` — a real assistant turn, dispatched like `user_message`.
// 
// Dispatched actions are returned in `LoadResult.actions` for the workbench to replay on boot.

import { CHATGPT_APP_LIMIT_MESSAGE } from '../../../shared/chatgpt-types';
import { chatReducer } from '../../state/chat-reducer';
import type { ChatState, ChatAction, ToolCallState } from '../../state/chat-types';
import { eventToAction } from '../../state/transcript-event-actions';
import type { TranscriptEvent } from '../../../shared/types';
import { FIXTURE_BASE, rebaseFixtureTimes } from './fixtures/clock';

const SANDBOX_SESSION_ID = 'sandbox';

// SESSION_INIT seeds the session; without it the tool actions bail out.
function makeInitialState(sessionId: string): ChatState {
  return chatReducer(new Map(), { type: 'SESSION_INIT', sessionId });
}

export type FixtureBlock =
  | { kind: 'text'; text: string }
  | { kind: 'tool'; tool: ToolCallState };

export interface LoadResult {
  blocks: FixtureBlock[];
  /** Every action dispatched, in order, replayed by seed-chat.ts. Must be complete, or the replayed
   * timeline differs from this one. */
  actions: ChatAction[];
  error?: string;
}

export interface LoadOptions {
  /** Replay `{"type":"stalled"}` lines. Off by default: native.jsonl is shared by every scenario, so the card
   * would sit over all of them. `?stalled=1` turns it on. */
  includeStalled?: boolean;
  /** Replay `session_error` lines with `"optIn":"planLimit"`. Off by default for the same reason;
   * `?planLimit=1` turns it on. Lines with no `optIn` always replay. */
  includePlanLimit?: boolean | 'official';
  /** Replay the one `"optIn":"providerError"` line whose `case` matches (`?providerError=<case>`). */
  providerError?: string | null;
  /** Photo-only practice state: the same native session with captured ancestors. */
  includeContextChain?: boolean;
  /** `?contextImports=1`: rules files that `@`-import others (nativeVariant below). */
  includeImports?: boolean;
  /** `?yours=` (withYours below). */
  yours?: string | null;
}

// Fixed, not Date.now(): fixtures must replay identically.
const FIXTURE_T0 = FIXTURE_BASE;

/** A line's own `timestamp` (epoch ms), else one second per action so fixture order is time order. */
function fixtureTime(parsed: { timestamp?: unknown; elapsedMs?: unknown }, index: number): number {
  // `elapsedMs` means "N ms ago": a running helper stamped at FIXTURE_T0 would read thousands of hours.
  if (typeof parsed.elapsedMs === 'number') return Date.now() - parsed.elapsedMs;
  return typeof parsed.timestamp === 'number' ? parsed.timestamp : FIXTURE_T0 + index * 1000;
}

/** @param sessionId Which session the actions target: the sandbox id, or a seeded workbench session.
 *   Stamped here because spreading it in later widens the ChatAction union. */
export function loadFixture(
  name: string,
  raw: string,
  sessionId: string = SANDBOX_SESSION_ID,
  opts: LoadOptions = {},
): LoadResult {
  const lines = raw.split('\n').map((l) => l.trim()).filter(Boolean);

  try {
    let state = makeInitialState(sessionId);
    const blocks: FixtureBlock[] = [];
    const passwordAsks = new Map<string, import('../../../shared/types').PasswordAsk>();
    const actions: ChatAction[] = [];

    for (const line of lines) {
      const parsed = JSON.parse(rebaseFixtureTimes(line));

      if (parsed.type === 'text' && typeof parsed.text === 'string') {
        blocks.push({ kind: 'text', text: parsed.text });
      } else if (parsed.type === 'user_message' && typeof parsed.text === 'string') {
        // USER_PROMPT, not TRANSCRIPT_USER_MESSAGE: the optimistic path is what a live session takes first.
        // The field is `content`, not `text`.
        const action: ChatAction = {
          type: 'USER_PROMPT',
          sessionId,
          content: parsed.text,
          timestamp: FIXTURE_T0 + actions.length * 1000,
          // WHY (coverage batch B): attached-file pills and the "not sent" notes need a bubble that
          // carries attachments / a sendId, which a plain fixture line could not express.
          ...(Array.isArray(parsed.attachments) ? { attachments: parsed.attachments } : {}),
          ...(typeof parsed.sendId === 'string' ? { sendId: parsed.sendId } : {}),
        };
        state = chatReducer(state, action);
        actions.push(action);
        // `unconfirmed: true` leaves the bubble PENDING, as a send the computer has not acknowledged looks
        // (the refused / not-sent notes attach to that).
        if (parsed.unconfirmed === true) continue;
        // Then the transcript confirmation: USER_PROMPT alone stays pending, and pending bubbles are kept at the
        // timeline's tail, below the replies.
        const confirm: ChatAction = {
          type: 'TRANSCRIPT_USER_MESSAGE',
          sessionId,
          uuid: `fixture-user-${actions.length}`,
          text: parsed.text,
          timestamp: FIXTURE_T0 + actions.length * 1000,
        };
        state = chatReducer(state, confirm);
        actions.push(confirm);
      } else if (parsed.type === 'turn_complete' && parsed.optIn === 'stepLimit' && opts.providerError !== (parsed.case ?? 'step-limit')) {
        // `?providerError=step-limit` only: a turn that stopped at its step limit (Keep going row).
        continue;
      } else if (parsed.type === 'turn_complete') {
        // Without this a seeded conversation is frozen mid-turn (thinking chip, stop button). Mirrors App.tsx's
        // 'turn-complete' dispatch.
        const action: ChatAction = {
          type: 'TRANSCRIPT_TURN_COMPLETE',
          sessionId,
          uuid: `${name}-end-${actions.length}`,
          timestamp: FIXTURE_T0 + actions.length * 1000,
          // `stopReason` lets a fixture end abnormally.
          stopReason: typeof parsed.stopReason === 'string' ? parsed.stopReason : 'end_turn',
          model: null,
          anthropicRequestId: null,
          // The spending pause's line names its amount.
          usage: typeof parsed.spendPausedUsd === 'number'
            ? { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0, spendPausedUsd: parsed.spendPausedUsd } : null,
        };
        state = chatReducer(state, action);
        actions.push(action);
      } else if (parsed.type === 'assistant_text' && typeof parsed.text === 'string') {
        const action: ChatAction = {
          type: 'TRANSCRIPT_ASSISTANT_TEXT',
          sessionId,
          uuid: `${name}-txt-${actions.length}`,
          text: parsed.text,
          timestamp: FIXTURE_T0 + actions.length * 1000,
          // `partId` is the native per-delta shape (same id merges); omit it for Claude Code's whole blocks.
          ...(typeof parsed.partId === 'string' ? { partId: parsed.partId } : {}),
        };
        state = chatReducer(state, action);
        actions.push(action);
      } else if (parsed.type === 'assistant_reasoning' && typeof parsed.text === 'string') {
        // The native runtime's reasoning disclosure.
        const action: ChatAction = {
          type: 'TRANSCRIPT_ASSISTANT_REASONING',
          sessionId,
          uuid: `${name}-rsn-${actions.length}`,
          text: parsed.text,
          timestamp: FIXTURE_T0 + actions.length * 1000,
          ...(typeof parsed.partId === 'string' ? { partId: parsed.partId } : {}),
        };
        state = chatReducer(state, action);
        actions.push(action);
      } else if (parsed.type === 'interrupt') {
        // The user pressed Stop; mirrors App.tsx's 'user-interrupt' dispatch.
        const action: ChatAction = {
          type: 'TRANSCRIPT_INTERRUPT',
          sessionId,
          uuid: `${name}-int-${actions.length}`,
          timestamp: FIXTURE_T0 + actions.length * 1000,
          kind: 'plain',
        };
        state = chatReducer(state, action);
        actions.push(action);
      } else if (parsed.type === 'stalled') {
        // Parks the turn on the stalled card (opt-in, see LoadOptions.includeStalled).
        if (!opts.includeStalled) continue;
        const action: ChatAction = {
          type: 'TRANSCRIPT_THINKING_HEARTBEAT',
          sessionId,
          stalled: true,
        };
        state = chatReducer(state, action);
        actions.push(action);
      } else if (parsed.type === 'session_error' && typeof parsed.text === 'string') {
        // The provider failed the turn: the action App dispatches for 'session-error'.
        if (parsed.optIn === 'planLimit' && !opts.includePlanLimit) continue;
        if (parsed.optIn === 'providerError' && parsed.case !== opts.providerError) continue;
        // `?planLimit=official`: the official route's limit sentence names no reset time.
        const message = parsed.optIn === 'planLimit' && opts.includePlanLimit === 'official' ? CHATGPT_APP_LIMIT_MESSAGE : parsed.text;
        const action: ChatAction = {
          type: 'NATIVE_SESSION_ERROR', sessionId, message,
          ...(typeof parsed.errorCode === 'string' ? { errorCode: parsed.errorCode } : {}),
          ...(typeof parsed.errorKind === 'string' ? { errorKind: parsed.errorKind } : {}),
        };
        state = chatReducer(state, action);
        actions.push(action);
      } else if (parsed.type === 'session_context') {
        // A session's starting context, for the context panel and strip.
        const action: ChatAction = {
          type: 'SESSION_CONTEXT',
          sessionId,
          context: name === 'native' && parsed.context ? nativeVariant(parsed.context, opts) : parsed.context ?? null,
        };
        state = chatReducer(state, action);
        actions.push(action);
      } else if (parsed.type === 'tool_use') {
        const action: ChatAction = {
          type: 'TRANSCRIPT_TOOL_USE',
          sessionId,
          uuid: `${name}-use-${parsed.id}`,
          toolUseId: parsed.id,
          toolName: parsed.name,
          toolInput: parsed.input ?? {},
          timestamp: fixtureTime(parsed, actions.length),
        };
        state = chatReducer(state, action);
        actions.push(action);
        // No block yet: the matching tool_result gives the final state.
      } else if (parsed.type === 'tool_result') {
        // Claude Code's content can be an array (Agent results); the reducer's `result` is a string.
        const content = typeof parsed.content === 'string'
          ? parsed.content
          : JSON.stringify(parsed.content);
        const action: ChatAction = {
          type: 'TRANSCRIPT_TOOL_RESULT',
          sessionId,
          uuid: `${name}-res-${parsed.tool_use_id}`,
          toolUseId: parsed.tool_use_id,
          result: content,
          isError: parsed.is_error === true,
          // Only a line that states its own time is stamped.
          ...(typeof parsed.elapsedMs === 'number' || typeof parsed.timestamp === 'number' ? { timestamp: fixtureTime(parsed, actions.length) } : {}),
          ...(Array.isArray(parsed.structured_patch) ? { structuredPatch: parsed.structured_patch } : {}),
          // Claude Code's background receipts, as transcript-watcher.ts reads them off `toolUseResult`.
          ...(typeof parsed.background_task_id === 'string' ? { backgroundTaskId: parsed.background_task_id } : {}),
          ...(parsed.background_persistent === true ? { backgroundPersistent: true } : {}),
          ...(typeof parsed.stopped_task_id === 'string' ? { stoppedTaskId: parsed.stopped_task_id } : {}),
          ...(typeof parsed.resumed_task_id === 'string' ? { resumedTaskId: parsed.resumed_task_id } : {}),
        };
        state = chatReducer(state, action);
        actions.push(action);
        const session = state.get(sessionId);
        const tool = session?.toolCalls.get(parsed.tool_use_id);
        if (tool) blocks.push({ kind: 'tool', tool });
      } else if (parsed.type === 'peer_delivery') {
        // What became of a message to another session, as Claude Code's hidden delivery notice reports it (shared/peer-delivery.ts).
        const action: ChatAction = { type: 'PEER_DELIVERY', sessionId, msgId: parsed.msgId, state: parsed.state };
        state = chatReducer(state, action);
        actions.push(action);
      } else if (parsed.type === 'running_work') {
        // What runs in the background now, as the computer publishes it (session:live `running-work`); `startedAgo` in seconds.
        const items = parsed.items.map(({ startedAgo, ...i }: any) => ({ ...i, ...(typeof startedAgo === 'number' ? { startedAt: Date.now() - startedAgo * 1000 } : {}) }));
        const action: ChatAction = { type: 'RUNNING_WORK_CHANGED', sessionId, work: { items, settled: true } };
        state = chatReducer(state, action);
        actions.push(action);
      } else if (parsed.type === 'workflow_progress') {
        // A running workflow's progress, as the computer publishes it (session:live `workflow`, main/workflow-watcher.ts).
        // `ago` times (seconds before now) keep a running helper's clock ticking from a believable start.
        const now = Date.now();
        const helpers = (parsed.progress?.helpers ?? []).map((h: any) => ({
          ...h,
          ...(typeof h.startedAgo === 'number' ? { startedAt: now - h.startedAgo * 1000 } : {}),
          ...(typeof h.endedAgo === 'number' ? { endedAt: now - h.endedAgo * 1000 } : {}),
        }));
        const action: ChatAction = { type: 'WORKFLOW_PROGRESS', sessionId, toolUseId: parsed.tool_use_id, progress: { ...parsed.progress, helpers } };
        state = chatReducer(state, action);
        actions.push(action);
      } else if (parsed.type === 'permission_request') {
        // No tool_result can express awaiting-approval, so synthesize the hook relay's PERMISSION_REQUEST. The
        // reducer pairs it to a running tool by name+input, not id, so recover those from the tool_use.
        const before = state.get(sessionId);
        const pending = before?.toolCalls.get(parsed.tool_use_id);
        const action: ChatAction = {
          type: 'PERMISSION_REQUEST',
          sessionId,
          toolName: pending?.toolName ?? parsed.tool_name ?? 'Bash',
          input: (pending?.input as Record<string, unknown>) ?? parsed.input ?? {},
          // A helper's or outside agent's ask: nests on the card that started it.
          ...(parsed.specialist ? { specialist: parsed.specialist } : {}),
          requestId: parsed.requestId,
          // A destructive-deny-list rule won: ToolCard gates "Always allow" behind a warning.
          denyListed: parsed.denyListed === true,
          // Full Auto's stop must not downgrade to a plain Yes/No.
          external: parsed.external === true,
          permissionMode: parsed.permissionMode,
          // A bash session: shows the "Each part on its own" choice.
          ...(parsed.chainsHonoured === true ? { chainsHonoured: true } : {}),
          // A floor's card (no Always Allow, its own note).
          ...(parsed.floorStop ? { floorStop: parsed.floorStop } : {}),
          ...(parsed.checkNote ? { checkNote: parsed.checkNote } : {}),
          ...(parsed.permission_suggestions ? { permissionSuggestions: parsed.permission_suggestions } : {}),
        };
        state = chatReducer(state, action);
        actions.push(action);
        // awaiting-approval is terminal (no tool_result follows), so emit the block here.
        const after = state.get(sessionId);
        const tool = after?.toolCalls.get(parsed.tool_use_id);
        if (tool) blocks.push({ kind: 'tool', tool });
      } else if (parsed.type === 'subagent_text' || parsed.type === 'subagent_thinking') {
        // A child's stamped text/reasoning, nested on the parent Task card. fixtureTime so `elapsedMs` works.
        const at = fixtureTime(parsed, actions.length);
        const action: ChatAction = parsed.type === 'subagent_text'
          ? {
              type: 'TRANSCRIPT_ASSISTANT_TEXT', sessionId,
              uuid: `${name}-satxt-${actions.length}`, text: parsed.text,
              timestamp: at,
              parentAgentToolUseId: parsed.parent,
            }
          : {
              type: 'TRANSCRIPT_ASSISTANT_REASONING', sessionId,
              uuid: `${name}-sathk-${actions.length}`, text: parsed.text,
              timestamp: at,
              parentAgentToolUseId: parsed.parent,
            };
        state = chatReducer(state, action);
        actions.push(action);
      } else if (parsed.type === 'subagent_tool_use') {
        const action: ChatAction = {
          type: 'TRANSCRIPT_TOOL_USE', sessionId,
          uuid: `${name}-sause-${parsed.id}`, toolUseId: parsed.id,
          toolName: parsed.name, toolInput: parsed.input ?? {},
          timestamp: fixtureTime(parsed, actions.length),
          parentAgentToolUseId: parsed.parent,
        };
        state = chatReducer(state, action);
        actions.push(action);
      } else if (parsed.type === 'subagent_tool_result') {
        const content = typeof parsed.content === 'string' ? parsed.content : JSON.stringify(parsed.content);
        const action: ChatAction = {
          type: 'TRANSCRIPT_TOOL_RESULT', sessionId,
          uuid: `${name}-sares-${parsed.tool_use_id}`, toolUseId: parsed.tool_use_id,
          result: content, isError: parsed.is_error === true,
          parentAgentToolUseId: parsed.parent,
        };
        state = chatReducer(state, action);
        actions.push(action);
      } else if (parsed.type === 'prompt' && typeof parsed.title === 'string') {
        // Claude Code's own menus (Trust, Resume, …) come from the screen reader, which the workbench lacks.
        const action: ChatAction = {
          type: 'SHOW_PROMPT', sessionId,
          promptId: parsed.promptId ?? `fixture-prompt-${actions.length}`,
          title: parsed.title, description: parsed.description,
          buttons: parsed.buttons ?? [], defaultIndex: parsed.defaultIndex,
        };
        state = chatReducer(state, action);
        actions.push(action);
      } else if (parsed.type === 'password_ask') {
        // A running Bash whose sudo waits for the password. Also attached to the final block below, for the
        // tool gallery.
        passwordAsks.set(parsed.tool_use_id, parsed.ask);
        const action: ChatAction = { type: 'PASSWORD_REQUEST', sessionId, toolUseId: parsed.tool_use_id, ...parsed.ask };
        state = chatReducer(state, action);
        actions.push(action);
      } else if (parsed.type === 'permission_expired') {
        // The kept card (PERMISSION_EXPIRED 'hook-closed'): Claude Code's menu may still be live. Follows a
        // permission_request for the same id and swaps its block in place.
        const action: ChatAction = {
          type: 'PERMISSION_EXPIRED',
          sessionId,
          requestId: parsed.requestId,
          reason: parsed.reason ?? 'hook-closed',
        };
        state = chatReducer(state, action);
        actions.push(action);
        const tool = state.get(sessionId)?.toolCalls.get(parsed.tool_use_id);
        if (tool) {
          const idx = blocks.findIndex((b) => b.kind === 'tool' && b.tool.toolUseId === parsed.tool_use_id);
          if (idx !== -1) blocks[idx] = { kind: 'tool', tool };
        }
      } else if (parsed.type === 'subagent_permission_request') {
        // A child's routed ask: nests under the parent Task card, bound to the segment named by tool_use_id.
        const before = state.get(sessionId);
        const parentCard = before?.toolCalls.get(parsed.parent);
        const seg = parentCard?.subagentSegments?.find(
          (x) => x.type === 'tool' && x.toolUseId === parsed.tool_use_id,
        ) as Extract<import('../../../shared/types').SubagentSegment, { type: 'tool' }> | undefined;
        const action: ChatAction = {
          type: 'PERMISSION_REQUEST', sessionId,
          toolName: seg?.toolName ?? parsed.tool_name ?? 'Bash',
          input: seg?.input ?? parsed.input ?? {},
          requestId: parsed.requestId,
          denyListed: parsed.denyListed === true,
          external: parsed.external === true,
          permissionMode: parsed.permissionMode,
          specialist: { ...parsed.specialist, parentToolCallId: parsed.parent },
        };
        state = chatReducer(state, action);
        actions.push(action);
      } else if (parsed.type === 'specialist_run' && parsed.run) {
        // A running record's elapsed time ticks against the wall clock, so anchor it to load time
        // (`elapsedMs`, default 90s). The one deliberate non-determinism here.
        const run = parsed.run.status === 'running'
          ? { ...parsed.run, startedAt: Date.now() - (parsed.run.elapsedMs ?? 90_000) }
          : parsed.run;
        delete run.elapsedMs;
        const action: ChatAction = { type: 'SPECIALIST_RUN_CHANGED', sessionId, run };
        state = chatReducer(state, action);
        actions.push(action);
      } else if (parsed.type === 'shell_run') {
        // Background Bash run record; `startedAgoMs` / `ranForMs` keep elapsed times natural.
        const startedAt = Date.now() - (parsed.startedAgoMs ?? 0);
        const action: ChatAction = {
          type: 'SHELL_RUN_CHANGED', sessionId,
          run: {
            toolUseId: parsed.tool_use_id, shellId: parsed.shellId ?? 'sh-1',
            status: parsed.status ?? 'running', exitCode: parsed.exitCode,
            stopReason: parsed.stopReason, detached: parsed.detached === true, admin: parsed.admin === true || undefined,
            startedAt, endedAt: parsed.ranForMs != null ? startedAt + parsed.ranForMs : undefined,
            tail: parsed.tail ?? '', logPath: parsed.logPath ?? '/tmp/youcoded-harness-bash-output/s1/bash-1.txt',
          },
        };
        state = chatReducer(state, action);
        actions.push(action);
      } else if (parsed.type === 'task_notification') {
        // Claude Code's <task-notification>: background work a card launched has ended.
        const action: ChatAction = {
          type: 'TRANSCRIPT_BACKGROUND_TASK', sessionId,
          uuid: `${name}-note-${actions.length}`,
          timestamp: fixtureTime(parsed, actions.length),
          toolUseId: parsed.tool_use_id,
          taskIds: Array.isArray(parsed.task_ids) ? parsed.task_ids : [],
          status: parsed.status ?? 'completed',
          ...(typeof parsed.exit_code === 'number' ? { exitCode: parsed.exit_code } : {}),
          ...(parsed.summary ? { summary: parsed.summary } : {}),
          ...(parsed.result ? { result: parsed.result } : {}),
        };
        state = chatReducer(state, action);
        actions.push(action);
      } else if (parsed.type === 'specialist_report') {
        // The host's injected turn carrying a background report; folds into the Task card.
        const action: ChatAction = {
          type: 'TRANSCRIPT_USER_MESSAGE', sessionId,
          uuid: `${name}-rep-${actions.length}`, text: parsed.text,
          timestamp: FIXTURE_T0 + actions.length * 1000,
          injected: 'specialist-report',
          injectedMeta: {
            childId: parsed.childId, title: parsed.title, agentType: parsed.agentType,
            description: parsed.description, status: parsed.status ?? 'completed',
            steps: parsed.steps, parentToolCallId: parsed.parent,
          },
        };
        state = chatReducer(state, action);
        actions.push(action);
      } else if (parsed.type === 'action' && parsed.action && typeof parsed.action.type === 'string') {
        // WHY (coverage batch B): a handful of timeline states (the /clear and /compact dividers, a
        // send's "not sent" note) are only ever produced by a reducer action with no transcript line
        // of their own. The fixture names the action and this adds the session and a fixed time, so
        // the REAL reducer still draws it.
        const action = { sessionId, timestamp: FIXTURE_T0 + actions.length * 1000, ...parsed.action } as ChatAction;
        state = chatReducer(state, action);
        actions.push(action);
      } else if (parsed.type === 'transcript_event' && parsed.event) {
        // A transcript event as main publishes it, through the app's one translator (eventToAction).
        const event = { sessionId, uuid: `${name}-ev-${actions.length}`, timestamp: FIXTURE_T0 + actions.length * 1000, ...parsed.event } as TranscriptEvent;
        for (const action of eventToAction(event, { live: true })) {
          state = chatReducer(state, action);
          actions.push(action);
        }
      }
      // Unknown types are skipped.
    }

    // A block captured at tool_result time goes stale when later lines change the card, so re-read every
    // tool block from the final state.
    const finalSession = state.get(sessionId);
    const refreshed = blocks.map((b) =>
      b.kind === 'tool' && finalSession?.toolCalls.get(b.tool.toolUseId)
        ? { kind: 'tool' as const, tool: finalSession.toolCalls.get(b.tool.toolUseId)! }
        : b,
    );

    // A tool_use with no result or permission line (still running) has no block yet; append those, in call
    // order.
    const seenIds = new Set(refreshed.filter((b): b is Extract<FixtureBlock, { kind: 'tool' }> => b.kind === 'tool').map((b) => b.tool.toolUseId));
    const stillRunning: FixtureBlock[] = [];
    for (const tool of finalSession?.toolCalls.values() ?? []) {
      if (!seenIds.has(tool.toolUseId) && tool.status === 'running') {
        stillRunning.push({ kind: 'tool', tool });
      }
    }

    const withAsks = [...refreshed, ...stillRunning].map((b) =>
      b.kind === 'tool' && passwordAsks.has(b.tool.toolUseId)
        // A password ask reads 'awaiting-approval', like a permission ask.
        ? { kind: 'tool' as const, tool: { ...b.tool, passwordAsk: passwordAsks.get(b.tool.toolUseId), status: 'awaiting-approval' as const } }
        : b,
    );
    return { blocks: withAsks, actions };
  } catch (err) {
    return {
      blocks: [],
      actions: [],
      error: `parse error in ${name}: ${(err as Error).message}`,
    };
  }
}

/** The YouCoded-engine chat's context under the switches: `?contextChain=1` (several rules files),
 *  `?contextImports=1` (files that import others) and `?yours=none|unreadable|short` (the every-project file missing, unreadable or shortened). */
function nativeVariant(context: any, opts: { includeContextChain?: boolean; includeImports?: boolean; yours?: string | null }) {
  if (opts.includeImports) {
    const own = context.userInstructions.path;
    return { ...context,
      globalInstructionFiles: [
        { path: own, truncated: false },
        { path: '/home/destin/system/global.md', truncated: false, importedBy: own, skippedImports: [{ path: '/home/destin/system/old-notes.md', reason: 'missing' }] },
      ],
      projectInstructionFiles: [
        { path: '/workspace/repo/CLAUDE.md', truncated: false, skippedImports: [{ path: '/home/destin/Documents/taxes.md', reason: 'outside' }, { path: '/workspace/repo/.env', reason: 'private' }] },
        { path: '/workspace/repo/docs/style.md', truncated: false, importedBy: '/workspace/repo/CLAUDE.md' },
      ] };
  }
  if (opts.includeContextChain) {
    return { ...context, projectInstructionFiles: [
      { path: '/workspace/AGENTS.md', truncated: true, note: 'Outlined to fit' },
      { path: '/workspace/repo/CLAUDE.md', truncated: false },
    ] };
  }
  if (!opts.yours) return context;
  const file = context.userInstructions;
  return { ...context, userInstructions: opts.yours === 'none' ? null : { ...file, truncated: opts.yours === 'short', unreadable: opts.yours === 'unreadable' } };
}
