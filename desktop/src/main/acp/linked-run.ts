// One hand-off to an outside agent: start it, give it the task, show what it does on the launch card, put its
// permission requests to the person, return what it said, and end the process. One process per hand-off.
import { randomUUID } from 'node:crypto';
import type { TranscriptEvent } from '../../shared/types';
import type { AskDecision, AskRequest } from '../harness/permission-broker';
import { LINKED_STEP_TOOL, linkedStoppedText } from '../../shared/linked-agents';
import { isInheritedSessionVar } from '../inherited-session-env';
import { log } from '../logger';
import { isRecord } from '../store-file';
import { AcpStdioClient, AcpProcessError, type AcpAgentRequest, type AcpGroupRecorder, type AcpNotification } from './stdio-client';
import { AcpRpcError } from './rpc';
import type { LinkedAgentSpec } from './linked-agents';

// The app's private channels and another chat's identity. The person's own variables (their keys, PATH) stay:
// the agent is their program and runs as it would from their terminal. YouCoded's own provider keys are held
// encrypted and are never in this environment.
const PRIVATE_PREFIX = ['YOUCODED_', 'CLAUDE_DESKTOP_', 'CLAUDE_CODE_MESSAGING_', 'ANTIGRAVITY_', 'LLAMA_API_KEY', 'ELECTRON_RUN_AS_NODE'];

export function buildLinkedEnv(parent: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(parent).filter(([name]) =>
    !isInheritedSessionVar(name) && !PRIVATE_PREFIX.some((p) => name.toUpperCase().startsWith(p))));
}

export interface LinkedRunDeps {
  /** Crash backstop for the agent's process group (linked-orphans.ts). Absent = none. */
  groups?: AcpGroupRecorder;
  ask(req: AskRequest): Promise<AskDecision>;
  /** Cancels every open ask this run raised. */
  cancelAsks(raisedBy: string): void;
  /** A display copy for the launch card; never saved as the chat's own. */
  emit(event: TranscriptEvent): void;
  permissionMode(sessionId: string): AskRequest['permissionMode'];
  resolve(command: string): Promise<string | null>;
  env?: () => NodeJS.ProcessEnv;
  timeouts?: { handshakeMs?: number; idleMs?: number; cancelMs?: number; closeGraceMs?: number };
}

export interface LinkedRunRequest {
  sessionId: string;
  agent: LinkedAgentSpec;
  prompt: string;
  cwd: string;
  /** The Ask call's card. */
  toolCallId: string;
  signal: AbortSignal;
}
export interface LinkedRunResult { text: string; isError?: boolean }

const HANDSHAKE_MS = 60_000;
/** Silence this long, with no question waiting on the person, ends the run. A turn itself may take as long as it takes. */
const IDLE_MS = 10 * 60_000;
/** After asking the agent to stop, how long before its process is ended. */
const CANCEL_MS = 3_000;
const MAX_SAID = 200_000;
const MAX_FIELD = 20_000;

type Halt = 'stopped' | 'idle';
class Halted extends Error { constructor(readonly why: Halt) { super(why); } }

interface Step { title: string; kind?: string; command?: string; path?: string; changes?: string; other?: Record<string, unknown>; sent?: string; done?: boolean }

export class LinkedRuns {
  private readonly active = new Map<() => void, { sessionId: string; done: Promise<unknown> }>();

  constructor(private readonly deps: LinkedRunDeps) {}

  async run(req: LinkedRunRequest): Promise<LinkedRunResult> {
    const stopped = new AbortController();
    const stop = () => stopped.abort();
    const onAbort = () => stop();
    if (req.signal.aborted) stop(); else req.signal.addEventListener('abort', onAbort, { once: true });
    const done = this.drive(req, stopped.signal).finally(() => {
      req.signal.removeEventListener('abort', onAbort);
      this.active.delete(stop);
    });
    this.active.set(stop, { sessionId: req.sessionId, done });
    return done;
  }

  /** The chats with a run going (only the given one, when given). */
  sessions(sessionId?: string): string[] {
    return [...new Set([...this.active.values()].map((r) => r.sessionId))].filter((id) => sessionId === undefined || id === sessionId);
  }

  /** Ends this chat's runs and waits for their processes to be gone. */
  async stop(sessionId?: string): Promise<void> {
    const mine = [...this.active].filter(([, r]) => sessionId === undefined || r.sessionId === sessionId);
    for (const [end] of mine) end();
    await Promise.all(mine.map(([, r]) => r.done.catch(() => { /* benign: the run already reports its own failure */ })));
  }

  private async drive(req: LinkedRunRequest, stopSignal: AbortSignal): Promise<LinkedRunResult> {
    const { agent } = req;
    const { name } = agent;
    if (stopSignal.aborted) return { text: linkedStoppedText(name), isError: true };
    const program = await this.deps.resolve(agent.command);
    if (!program) return { text: `${name} could not be started. “${agent.command}” was not found on this computer.`, isError: true };

    const timeouts = this.deps.timeouts ?? {};
    const childId = `acp:${randomUUID()}`;
    const steps = new Map<string, Step>();
    /** What the agent said, split where it used a tool: the last piece is its answer. */
    const said: string[] = [''];
    let saidLength = 0;
    let working = false;
    let asking = 0;

    let halt!: (why: Halt) => void;
    const halted = new Promise<never>((_, reject) => { halt = (why) => reject(new Halted(why)); });
    halted.catch(() => { /* benign: every wait below races it, and a run that ended first ignores it */ });
    let haltedBy: Halt | null = null;
    const haltNow = (why: Halt) => { haltedBy ??= why; halt(why); };
    const onStop = () => haltNow('stopped');
    if (stopSignal.aborted) onStop(); else stopSignal.addEventListener('abort', onStop, { once: true });

    let idle: ReturnType<typeof setTimeout> | undefined;
    const restartIdle = () => {
      if (idle) clearTimeout(idle);
      idle = undefined;
      // A question left unanswered is the person's time, not the agent's silence.
      if (working && asking === 0) idle = setTimeout(() => haltNow('idle'), timeouts.idleMs ?? IDLE_MS);
    };

    const emit = (type: 'tool-use' | 'tool-result' | 'assistant-text', data: Record<string, unknown>) => {
      this.deps.emit({
        type, sessionId: req.sessionId, uuid: randomUUID(), timestamp: Date.now(),
        data: { ...data, parentAgentToolUseId: req.toolCallId, agentId: childId },
      } as TranscriptEvent);
    };
    const stepId = (callId: string) => `${childId}:${callId}`;
    const inputOf = (callId: string, s: Step): Record<string, unknown> => {
      // Each part is cut on its own: a huge change must not push the other fields off, or miscount what is hidden.
      const details = [s.changes, s.other && clip(JSON.stringify(s.other, null, 2))].filter(Boolean).join('\n\n');
      return {
        step: callId, title: s.title,
        ...(s.kind ? { kind: s.kind } : {}), ...(s.command ? { command: s.command } : {}),
        ...(s.path ? { path: s.path } : {}), ...(details ? { details } : {}),
      };
    };
    const showStep = (callId: string, s: Step) => {
      const toolInput = inputOf(callId, s);
      const key = JSON.stringify(toolInput);
      if (s.done || s.sent === key) return;
      if (!s.sent && said[said.length - 1]) said.push('');
      s.sent = key;
      emit('tool-use', { toolUseId: stepId(callId), toolName: LINKED_STEP_TOOL, toolInput });
    };
    const endStep = (callId: string, s: Step, result: string, isError: boolean) => {
      if (s.done) return;
      showStep(callId, s);
      s.done = true;
      emit('tool-result', { toolUseId: stepId(callId), toolName: LINKED_STEP_TOOL, toolResult: result, isError });
    };
    const stepFrom = (fields: Record<string, unknown>): [string, Step] => {
      const callId = typeof fields.toolCallId === 'string' ? fields.toolCallId : randomUUID();
      const s = steps.get(callId) ?? { title: 'A step' };
      const next = describeCall(fields);
      // Added to, never replaced: a later message naming fewer fields must not take any off the card.
      if (next.other) next.other = { ...s.other, ...next.other };
      Object.assign(s, next);
      steps.set(callId, s);
      return [callId, s];
    };

    const client = new AcpStdioClient({
      name, program, args: agent.args, cwd: req.cwd, env: buildLinkedEnv((this.deps.env ?? (() => process.env))()),
      handshakeTimeoutMs: timeouts.handshakeMs ?? HANDSHAKE_MS, closeGraceMs: timeouts.closeGraceMs, groups: this.deps.groups,
    });

    client.on('notification', (n: AcpNotification) => {
      if (n.method !== 'session/update' || !isRecord(n.params) || !isRecord(n.params.update)) return;
      restartIdle();
      const update = n.params.update;
      if (update.sessionUpdate === 'agent_message_chunk') {
        const content = update.content;
        if (!working || !isRecord(content) || typeof content.text !== 'string' || saidLength > MAX_SAID) return;
        saidLength += content.text.length;
        said[said.length - 1] += content.text;
        emit('assistant-text', { text: content.text, partId: `${childId}:say${said.length}` });
      } else if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
        const [callId, s] = stepFrom(update);
        if (update.status === 'completed' || update.status === 'failed') endStep(callId, s, resultOf(update), update.status === 'failed');
        else showStep(callId, s);
      }
    });

    client.setRequestHandler(async (request: AcpAgentRequest) => {
      // No file or terminal abilities were declared, so nothing else is answered.
      if (request.method !== 'session/request_permission') throw new AcpRpcError(-32601, `Method not found: ${request.method}`);
      const params = isRecord(request.params) ? request.params : {};
      const options = (Array.isArray(params.options) ? params.options : []).filter(isRecord);
      const [callId, s] = stepFrom(isRecord(params.toolCall) ? params.toolCall : {});
      const cancelled = { outcome: { outcome: 'cancelled' } };
      if (haltedBy) return cancelled;
      showStep(callId, s);
      asking++;
      restartIdle();
      let decision: AskDecision;
      try {
        decision = await this.deps.ask({
          sessionId: req.sessionId, toolName: LINKED_STEP_TOOL, toolInput: inputOf(callId, s), denyListed: false,
          raisedBy: childId, specialist: { childId, agentType: agent.id, title: name, parentToolCallId: req.toolCallId },
          permissionMode: this.deps.permissionMode(req.sessionId),
        });
      } finally {
        asking--;
        restartIdle();
      }
      if (decision.behavior === 'canceled' || haltedBy) return cancelled;
      // One Yes allows one step: never the agent's "always". With no one-time answer offered, nothing is granted.
      const pick = decision.behavior === 'allow'
        ? options.find((o) => o.kind === 'allow_once')
        : options.find((o) => o.kind === 'reject_once') ?? options.find((o) => o.kind === 'reject_always');
      return pick && typeof pick.optionId === 'string' ? { outcome: { outcome: 'selected', optionId: pick.optionId } } : cancelled;
    });

    let prompt: Promise<unknown> | undefined;
    let sessionId: string | undefined;
    try {
      const ready = <T,>(work: Promise<T>) => Promise.race([work, halted]);
      const init = await ready(client.request<{ protocolVersion?: unknown }>('initialize', {
        protocolVersion: 1,
        clientInfo: { name: 'youcoded', title: 'YouCoded', version: '1' },
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      }, timeouts.handshakeMs ?? HANDSHAKE_MS));
      if (init?.protocolVersion !== 1) {
        return { text: `${name} could not be started. It speaks version ${String(init?.protocolVersion)} of the agent protocol, which YouCoded does not.`, isError: true };
      }
      const session = await ready(client.request<{ sessionId?: unknown }>('session/new', { cwd: req.cwd, mcpServers: [] }, timeouts.handshakeMs ?? HANDSHAKE_MS));
      if (typeof session?.sessionId !== 'string') return { text: `${name} could not be started. It did not open a conversation.`, isError: true };
      sessionId = session.sessionId;
      working = true;
      restartIdle();
      prompt = client.request<{ stopReason?: unknown }>('session/prompt', { sessionId, prompt: [{ type: 'text', text: req.prompt }] });
      const result = await ready(prompt) as { stopReason?: unknown };
      return report(name, said, result?.stopReason);
    } catch (error) {
      if (error instanceof Halted) {
        if (sessionId) {
          client.notify('session/cancel', { sessionId });
          this.deps.cancelAsks(childId);
          // Time to put its work down before the process is ended.
          if (prompt) await Promise.race([prompt.catch(() => { /* benign: the run is already over */ }), wait(timeouts.cancelMs ?? CANCEL_MS)]);
        }
        const why = error.why === 'idle'
          ? `${name} sent nothing for ${spell(timeouts.idleMs ?? IDLE_MS)}, so it was stopped.`
          : linkedStoppedText(name);
        return { text: why + soFar(said), isError: true };
      }
      log('WARN', 'LinkedRuns', 'a hand-off to an outside agent failed', { agent: agent.id, working, errorType: error instanceof Error ? error.name : 'unknown' });
      return { text: failure(name, error, client.stderrTail, working) + soFar(said), isError: true };
    } finally {
      working = false;
      if (idle) clearTimeout(idle);
      stopSignal.removeEventListener('abort', onStop);
      this.deps.cancelAsks(childId);
      // Nothing keeps spinning on the card after the run.
      for (const [callId, s] of steps) if (s.sent) endStep(callId, s, 'Not finished.', true);
      await client.close();
    }
  }
}

const wait = (ms: number) => new Promise<void>((resolve) => { const t = setTimeout(resolve, ms); (t as { unref?: () => void }).unref?.(); });
const spell = (ms: number) => ms >= 60_000 ? `${Math.round(ms / 60_000)} minutes` : `${Math.max(1, Math.round(ms / 1000))} seconds`;
const clip = (text: string) => text.length > MAX_FIELD ? `${text.slice(0, MAX_FIELD)}\n… ${text.length - MAX_FIELD} more characters not shown` : text;

function soFar(said: string[]): string {
  const text = said.join('\n').trim();
  return text ? `\n\nWhat it had said so far:\n${clip(text)}` : '';
}

function report(name: string, said: string[], stopReason: unknown): LinkedRunResult {
  const answer = [...said].reverse().find((s) => s.trim())?.trim() ?? '';
  if (stopReason === 'refusal') return { text: `${name} declined to continue.${soFar(said)}`, isError: true };
  const note = stopReason === 'max_tokens' || stopReason === 'max_turn_requests'
    ? `\n\n(${name} reached its own limit, so this may be unfinished.)`
    : stopReason === 'cancelled' ? `\n\n(${name} ended its turn early.)` : '';
  return { text: (answer || `${name} finished without writing a report.`) + note };
}

/** The first line is ours; what follows is the agent's own words, never a guessed cause. */
function failure(name: string, error: unknown, stderr: string, working: boolean): string {
  const tail = stderr.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '').trim().split('\n').slice(-8).join('\n').slice(-2000);
  if (error instanceof AcpRpcError) {
    const said = error.message.replace(/^ACP -?\d+: /, '').trim();
    const signedOut = /\bauth(entication|_required)?\b|unauthori[sz]ed|sign(ed)?[ -]?in|\blog(ged)?[ -]?in\b/i.test(said);
    const lead = signedOut ? `${name} is not signed in.` : working ? `${name} stopped with an error.` : `${name} could not be started.`;
    return `${lead}\nIt said: ${said}`;
  }
  // These already say it could not be started, or name the folder.
  if (error instanceof AcpProcessError && (error.kind === 'spawn-failed' || error.kind === 'folder-missing')) return error.message;
  const lead = working ? `${name} stopped unexpectedly.` : `${name} could not be started.`;
  const what = error instanceof AcpProcessError && error.kind !== 'exited' ? error.message : '';
  const words = tail ? `It said: ${tail}` : what || (error instanceof Error ? error.message : String(error));
  return `${lead}\n${words}`;
}

/** What one step is, from the fields agents send. Only what is present replaces what was known. */
function describeCall(fields: Record<string, unknown>): Partial<Step> {
  const out: Partial<Step> = {};
  if (typeof fields.title === 'string' && fields.title.trim()) out.title = clip(fields.title.trim());
  if (typeof fields.kind === 'string') out.kind = fields.kind;
  const raw = isRecord(fields.rawInput) ? fields.rawInput : undefined;
  const command = raw?.command ?? raw?.cmd;
  if (typeof command === 'string') out.command = clip(command);
  else if (Array.isArray(command)) out.command = clip(command.join(' '));
  const location = Array.isArray(fields.locations) && isRecord(fields.locations[0]) ? fields.locations[0].path : undefined;
  const file = raw?.file_path ?? raw?.filePath ?? raw?.path ?? location;
  if (typeof file === 'string') out.path = file;
  // Everything else is shown too: a Yes must not cover something the card left out.
  const rest = raw ? Object.fromEntries(Object.entries(raw).filter(([k]) => !['command', 'cmd', 'file_path', 'filePath', 'path'].includes(k))) : undefined;
  const changes = (Array.isArray(fields.content) ? fields.content : []).filter((c): c is Record<string, unknown> => isRecord(c) && c.type === 'diff')
    .map((c) => `${String(c.path ?? '')}\n--- before\n${String(c.oldText ?? '')}\n+++ after\n${String(c.newText ?? '')}`);
  if (changes.length) out.changes = clip(changes.join('\n\n'));
  if (rest && Object.keys(rest).length) out.other = rest;
  return out;
}

function resultOf(update: Record<string, unknown>): string {
  const texts = (Array.isArray(update.content) ? update.content : []).map((c) =>
    isRecord(c) && c.type === 'content' && isRecord(c.content) && typeof c.content.text === 'string' ? c.content.text : '').filter(Boolean);
  if (texts.length) return clip(texts.join('\n'));
  if (typeof update.rawOutput === 'string') return clip(update.rawOutput);
  return update.status === 'failed' ? 'Failed.' : 'Done.';
}
