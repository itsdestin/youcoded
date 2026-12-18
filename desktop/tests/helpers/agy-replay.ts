// Replay a recording of real Antigravity (tests/fixtures/agy/*.jsonl, agy 1.5.32) through the REAL client, host and translator.
//
//   const run = await replayAgy('code');
//   run.events / run.asks / run.side     what the chat, the permission card and the status surfaces were given, in order
//   run.cards() / run.text()             the same, folded the way a reader thinks about them
//
// The recording is the script: every message the recorder sent is sent again by the host's own methods, each permission ask gets the
// answer it got then (or `answer` decides), and agy's side comes from the file. Nothing here sleeps; the result is complete on return.
//
// LIMIT: a recording cannot react. Answer an ask differently from the recorder and agy's next lines are still the recorded ones. The
// `ask-all` question was REFUSED (-32601); `ask-accept`, `ask-many` and `ask-decline` hold what agy says after a real answer.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AgyAcpClient, type AgyNotification } from '../../src/main/agy/acp-client';
import { AgyHost, type AgyHostOptions, type AgyHostState, type AgyPermissionAsk, type AgySendResult, type AgyChatUpdate } from '../../src/main/agy/host';
import { isRecord, type AcpContentBlock, type AcpSessionSetup, type JsonRpcMessage } from '../../src/main/agy/acp-types';
import { QUESTION_DISMISSED, type AgyQuestionAnswer, type AgyQuestionAsk, type AgyQuestionReply } from '../../src/main/agy/questions';
import type { TranscriptEvent } from '../../src/shared/types';
import { FAKE_AGY } from './agy-acp-harness';

const FIXTURES = fileURLToPath(new URL('../fixtures/agy/', import.meta.url));

/** Recordings of the ACP conversation (what `replayAgy` takes). */
export const AGY_RECORDINGS = ['code', 'web', 'mcp', 'ask', 'ask-all', 'ask-accept', 'ask-many', 'ask-decline', 'sub', 'h-sub', 'sub-ask', 'sub-deny', 'many-tools', 'plan-all', 'cmp-all', 'misc', 'daemon', 'cancel', 'img-all', 'auth-nokeyring',
  'mode-auto', 'mode-auto-mcp', 'mode-accept-edits', 'mode-midturn', 'mode-plan-reply', 'v160-outside', 'v160-sub-timeout', 'v160-ask', 'v160-modes', 'v160-auto-midturn'] as const;
/** `v160-*` (agy 1.6.0, 2026-12-17, scripts/diag/agy-e2e scenarios outside/slowSub/questions/modes). WHY kept beside the 1.5.32 ones: what
 * 1.6.0 changed. `outside`: it now asks before reading a file outside the project (request_permission read_file), an outside write in
 * Accept edits carries _meta.antigravity.autoReview.trigger {type:"default_grant"}, and write_file has Append. `sub-timeout`: nobody answers
 * a sub-agent's card, and after 60 s agy fails the step itself ("permission check failed … timed out") and ends the turn. `ask` and `modes`:
 * questions and the four modes on 1.6.0. `auto-midturn` (scenario autoMidTurn, 2026-12-18): a chat in Default switched to Auto
 * while its first card waits; agy confirms Auto, yet every later command of THAT turn still asks; the next message asks nothing. */
/** `mode-*` (1.5.32, 2026-12-16): what each mode asks about, a mode changed during a turn, and a plan answered with "Go ahead".
 * `daemon` (1.5.32): a command that outlives its turn and is stopped later, a server tool loaded up front, its resources, manage_task.
 * `cancel`: Stop while a background command and an ordinary one run. `sub-deny`: "No" to one of two sub-agents. `many-tools`: one edit_file
 * call holding several edits, manage_subagents, schedule, generate_image, manage_task status (both taken from the app: scripts/diag/agy-e2e). */
export type AgyRecording = (typeof AGY_RECORDINGS)[number];
/**
 * Recordings of what Antigravity handed a hook script. `hook-sub` was taken during the SAME run as the `h-sub` conversation, and
 * `hook-sub-ask` during the same run as `sub-ask`, on one clock: its `at` counts from the same moment as that conversation's `t`.
 */
export const AGY_HOOK_RECORDINGS = ['hook-sub', 'hook-cmp', 'hook-sub-ask'] as const;
export type AgyHookRecording = (typeof AGY_HOOK_RECORDINGS)[number];

export interface RecordedLine { t: number; dir: 'in' | 'out' | 'err' | 'exit'; msg: JsonRpcMessage }
/** One hook payload as Antigravity wrote it, plus `at` (ms, added by the recorder). */
export interface RecordedHook { at: number; hookEventName: string; conversationId: string; rootConversationId: string; toolCall?: { name: string; args?: Record<string, unknown> }; [key: string]: unknown }

export function agyFixturePath(name: AgyRecording | AgyHookRecording): string { return path.join(FIXTURES, `${name}.jsonl`); }
const readLines = <T,>(name: AgyRecording | AgyHookRecording): T[] =>
  fs.readFileSync(agyFixturePath(name), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as T);
export const recordedLines = (name: AgyRecording): RecordedLine[] => readLines<RecordedLine>(name);
export const recordedHooks = (name: AgyHookRecording): RecordedHook[] => readLines<RecordedHook>(name);

/** A tool card as the chat would hold it: the tool-use event with its result, `open` while no result has arrived. */
export interface ReplayCard { id: string; name: string; input: Record<string, unknown>; open: boolean; result?: string; isError?: boolean }
/** A request agy made of us (permission, elicitation, anything else) and the reply that really crossed the pipe. */
export interface ReplayRequest { id: string | number; method: string; params: unknown; result?: unknown; error?: { code: number; message: string } }
export type ReplayEntry =
  | { kind: 'event'; event: TranscriptEvent } | { kind: 'ask'; ask: AgyPermissionAsk }
  | { kind: 'side'; update: AgyChatUpdate } | { kind: 'state'; state: AgyHostState };

export interface AgyReplay {
  events: TranscriptEvent[];
  asks: AgyPermissionAsk[];
  questions: AgyQuestionAsk[];
  side: AgyChatUpdate[];
  states: AgyHostState[];
  /** What the app did not understand (it goes to the log only). */
  drift: string[];
  /** All four of the above in the one order they happened. */
  timeline: ReplayEntry[];
  /** What `host.send` answered, one per recorded prompt. */
  sends: AgySendResult[];
  requests: ReplayRequest[];
  /** Every line our client wrote, parsed. */
  sent: Array<Record<string, any>>;
  /** agy's answer to session/new; absent when the chat could not start. */
  setup?: AcpSessionSetup;
  /** What `host.start` threw (the `auth-nokeyring` recording: not signed in). The rest is then empty. */
  startError?: unknown;
  cards(): ReplayCard[];
  /** The assistant's visible reply, all parts joined. */
  text(): string;
}

export interface AgyReplayOptions {
  /** Pick the option for an ask. Default: what the recorder answered. `undefined` falls back to the recorded answer; 'leave' answers nothing
   *  (the person never pressed anything: whatever closes the ask must come from the app itself). */
  answer?: (ask: AgyPermissionAsk) => string | 'cancelled' | 'leave' | undefined;
  /** Answer a question. Default: the recorder's reply (a dismissal where it refused the request). */
  answerQuestion?: (ask: AgyQuestionAsk) => AgyQuestionAnswer;
  /** Send one recorded prompt. Default: its text through `host.send`; override when a feature sends more than text. */
  send?: (host: AgyHost, prompt: AcpContentBlock[]) => Promise<AgySendResult>;
  /** Extra host options (a new callback, say). The callbacks this helper records still run. */
  host?: Partial<AgyHostOptions>;
}

/** Client requests the app sends by itself. The recorder's probes (list/load in `h-sub`) are not a chat, so the replay ends before them. */
const APP_SENDS = new Set(['initialize', 'session/new', 'session/set_config_option', 'session/prompt', 'session/cancel']);

export async function replayAgy(name: AgyRecording, options: AgyReplayOptions = {}): Promise<AgyReplay> {
  const recording = recordedLines(name);
  const requests = recording.filter((l) => l.dir === 'out' && l.msg.method !== undefined);
  const stop = requests.findIndex((l) => !APP_SENDS.has(l.msg.method!));
  const steps = (stop < 0 ? requests : requests.slice(0, stop)).map((l) => ({ method: l.msg.method!, params: l.msg.params as Record<string, any>, line: l }));
  /** True when agy was still answering the prompt before this step: the replay must not wait for that turn to end first. */
  const duringTurn = (step: { line: RecordedLine }): boolean => {
    const at = recording.indexOf(step.line);
    const prompt = recording.slice(0, at).reverse().find((l) => l.dir === 'out' && l.msg.method === 'session/prompt');
    return !!prompt && recording.findIndex((l) => l.dir === 'in' && l.msg.method === undefined && l.msg.id === prompt.msg.id) > at;
  };
  const chosen = (configId: string): string | undefined => steps.find((s) => s.method === 'session/set_config_option' && s.params.configId === configId)?.params.value;

  const run: AgyReplay = {
    events: [], asks: [], questions: [], side: [], states: [], drift: [], timeline: [], sends: [], requests: [], sent: [],
    cards: () => foldCards(run.events),
    text: () => run.events.map((e) => (e.type === 'assistant-text' ? e.data.text : '')).join(''),
  };
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-agy-replay-'));
  const logFile = path.join(dir, 'sent.jsonl');
  fs.writeFileSync(logFile, '');

  // One failure anywhere (agy died, an ask nobody can answer) ends every wait below with its own message instead of a test timeout.
  let fail!: (error: Error) => void;
  const failed = new Promise<never>((_, reject) => { fail = reject; });
  failed.catch(() => { /* benign: it is always awaited through `orFail`; this only stops an unhandled-rejection report */ });
  const orFail = <T,>(work: Promise<T>): Promise<T> => Promise.race([work, failed]);

  let client!: AgyAcpClient;
  const stateWaiters: Array<() => void> = [];
  const idle = async (): Promise<void> => { if (host.currentState === 'running') await orFail(new Promise<void>((resolve) => { stateWaiters.push(resolve); })); };
  // Stop is pressed where the recorder pressed it: after every update agy had sent by then.
  let updates = 0; let wakeUpdates = (): void => {};
  const cancelLine = recording.findIndex((l) => l.dir === 'out' && l.msg.method === 'session/cancel');
  const updatesBeforeCancel = recording.slice(0, Math.max(cancelLine, 0)).filter((l) => l.dir === 'in' && l.msg.method === 'session/update').length;
  const extra = options.host ?? {};
  const host: AgyHost = new AgyHost({
    sessionId: 'yc-replay', cwd: dir, modelId: chosen('model'), effort: chosen('thought_level'),
    ...extra,
    clientOptions: {
      binaryPath: process.execPath, args: [FAKE_AGY, agyFixturePath(name)], closeGraceMs: 5000,
      env: { AGY_FAKE_LOG: logFile, AGY_FAKE_REPLAY: '1', ...(stop < 0 ? {} : { AGY_FAKE_STOP_BEFORE: requests[stop].msg.method! }) },
    },
    clientFactory: (o) => { client = new AgyAcpClient(o); client.on('notification', (n: AgyNotification) => { if (n.method === 'session/update') { updates += 1; wakeUpdates(); } }); return client; },
    onTranscriptEvent: (event) => { run.events.push(event); run.timeline.push({ kind: 'event', event }); extra.onTranscriptEvent?.(event); },
    onDrift: (what, data) => { if (data.type !== 'fake/finished') run.drift.push(`${what}: ${data.type}`); },
    onSideUpdate: (update) => { run.side.push(update); run.timeline.push({ kind: 'side', update }); extra.onSideUpdate?.(update); },
    onStateChange: (state) => {
      run.states.push(state); run.timeline.push({ kind: 'state', state }); extra.onStateChange?.(state);
      if (state !== 'running') for (const wake of stateWaiters.splice(0)) wake();
    },
    onPermissionRequest: (ask) => {
      run.asks.push(ask); run.timeline.push({ kind: 'ask', ask }); extra.onPermissionRequest?.(ask);
      const answer = options.answer?.(ask) ?? recordedAnswer(recording, ask);
      if (answer === 'leave') return;
      if (answer === undefined) fail(new Error(`${name}: the recording holds no answer for ask ${ask.requestId}; pass \`answer\``));
      else host.respondPermission(ask.requestId, answer);
    },
    onQuestion: (ask) => {
      run.questions.push(ask); extra.onQuestion?.(ask);
      host.respondQuestion(ask.requestId, options.answerQuestion?.(ask) ?? recordedQuestionAnswer(recording, ask));
    },
  });

  try {
    try { run.setup = await orFail(host.start()); } catch (error) { run.startError = error; return run; }
    client.on('exit', () => fail(new Error(`${name}: the fake agy exited during the replay: ${client.stderrTail}`)));
    for (const [i, step] of steps.entries()) {
      if (step.method === 'session/prompt') {
        const prompt = step.params.prompt as AcpContentBlock[];
        run.sends.push(await orFail(options.send ? options.send(host, prompt) : host.send(promptText(prompt))));
        // WHY not just send(): it resolves on delivery; the turn is over when the host leaves `running`.
        if (!(steps[i + 1] && duringTurn(steps[i + 1]))) await idle();
      } else if (step.method === 'session/cancel') {
        await orFail(new Promise<void>((resolve) => { wakeUpdates = () => { if (updates >= updatesBeforeCancel) resolve(); }; wakeUpdates(); }));
        host.stop();
        await idle();
      } else if (step.method === 'session/set_config_option' && step.params.configId === 'mode') { // (Model and level: host.start.)
        await orFail(host.setMode(step.params.value));
        await idle();
      }
    }
    const finished = new Promise<{ waitingFor: string | null }>((resolve) => {
      client.on('notification', (n: AgyNotification) => { if (n.method === 'fake/finished') resolve(n.params as { waitingFor: string | null }); });
    });
    client.notify('fake/finish');
    const { waitingFor } = await orFail(finished);
    if (waitingFor !== null) throw new Error(`${name}: the replay stopped early; the recording still waits for ${waitingFor}`);
    return run;
  } finally {
    await host.destroy();
    run.sent = fs.readFileSync(logFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, any>).filter((m) => m.method !== 'fake/finish');
    run.requests = agentRequests(recording, run.sent);
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
}

const promptText = (prompt: AcpContentBlock[]): string => prompt.map((b) => (b.type === 'text' ? (b as { text: string }).text : '')).join('');

/** What the recorder answered to this ask. The card id ends in agy's own request id (AcpTranslator.permissionRequest). */
function recordedAnswer(recording: RecordedLine[], ask: AgyPermissionAsk): string | undefined {
  const rpcId = ask.requestId.slice(ask.requestId.lastIndexOf(':') + 1);
  const reply = recording.find((l) => l.dir === 'out' && l.msg.method === undefined && String(l.msg.id) === rpcId)?.msg.result;
  const outcome = isRecord(reply) && isRecord(reply.outcome) ? reply.outcome : undefined;
  if (!outcome) return undefined;
  return outcome.outcome === 'selected' ? String(outcome.optionId) : 'cancelled';
}

function recordedQuestionAnswer(recording: RecordedLine[], ask: AgyQuestionAsk): AgyQuestionAnswer {
  const rpcId = ask.requestId.slice(ask.requestId.lastIndexOf(':') + 1);
  const reply = recording.find((l) => l.dir === 'out' && l.msg.method === undefined && String(l.msg.id) === rpcId)?.msg.result;
  return reply ? { reply: reply as AgyQuestionReply, shown: 'recorded answer' } : QUESTION_DISMISSED;
}

function agentRequests(recording: RecordedLine[], sent: Array<Record<string, any>>): ReplayRequest[] {
  return recording.filter((l) => l.dir === 'in' && l.msg.method !== undefined && l.msg.id !== undefined).map(({ msg }) => {
    const reply = sent.find((m) => m.method === undefined && m.id === msg.id);
    return { id: msg.id!, method: msg.method!, params: msg.params, ...(reply && 'result' in reply ? { result: reply.result } : {}), ...(reply?.error ? { error: reply.error } : {}) };
  });
}

function foldCards(events: TranscriptEvent[]): ReplayCard[] {
  const cards = new Map<string, ReplayCard>();
  for (const e of events) {
    if (e.type === 'tool-use') cards.set(e.data.toolUseId!, { id: e.data.toolUseId!, name: e.data.toolName!, input: e.data.toolInput!, open: true });
    if (e.type === 'tool-result') {
      const card = cards.get(e.data.toolUseId!);
      if (card) Object.assign(card, { open: false, result: e.data.toolResult, isError: !!e.data.isError });
    }
  }
  return [...cards.values()];
}
