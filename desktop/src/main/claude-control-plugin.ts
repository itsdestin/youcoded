/**
 * Standalone ES module, embedded so Electron asar and the Android backend deploy the same bytes.
 * WHY: all functions receiving $ are top-level and use its literal namespaces; the mods compiler
 * statically discovers capabilities and cannot follow namespace aliases or nested $ helpers.
 */
import { CLAUDE_QUEUE_PLUGIN_SOURCE } from './claude-queue-plugin';

/**
 * The stable part of Claude Code's refusal of a helper-run command after the person stopped the session
 * ("$.command.run: the session was stopped and nobody has sent input since"). The ONE place its wording lives: the helper
 * below uses it to call the refusal definite, and the queue runtime uses it to type the person's command instead.
 * A wording change in Claude Code makes the refusal fall back to "unsure" (loud, never silent); see docs/cc-dependencies.md.
 */
export const CLAUDE_STOPPED_REFUSAL = 'the session was stopped and nobody has sent input since';

export const CLAUDE_CONTROL_PLUGIN_SOURCE = String.raw`
let endpoint = '';
let secret = '';
let incarnation = '';
let running = false;
let started = false;
let turnId = null;
let turnUserUuid = null;
let openingUserUuid = null;
let lastUserSeen = false;
let lastUserText = null;
let lastUserReplied = false;
let lastUserShape = '';
let lastUserUuid = null;
let observation = 0;
let observationPending = false;
let observationRetries = 0;
let serial = Promise.resolve();
let queued = 0;

async function post($, route, body) {
  const response = await $.http.fetch(endpoint + '/' + route, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + secret, 'content-type': 'application/json' },
    body: JSON.stringify({ v: 1, incarnation, ...body })
  });
  if (!response.ok) {
    const error = new Error('Control bridge refused ' + route);
    error.status = response.status;
    throw error;
  }
  return JSON.parse(response.text);
}

async function observe($) {
  observationPending = false;
  const version = observation;
  const observedTurn = turnId;
  const observedUserUuid = turnUserUuid;
  try {
    const claudeSessionId = await $.session.id();
    const model = await $.session.model();
    // WHY: an asynchronous getter must not publish a stale main-turn snapshot over a newer one.
    if (version !== observation || !endpoint || !secret) return;
    // WHY only real text (2026-11-07): the host refuses the WHOLE report when any field is empty or not text, and the
    // conversation id in it is what links the chat to its queue — a chat never linked could never send.
    const state = { turnId: observedTurn, turnUserUuid: observedUserUuid };
    if (typeof claudeSessionId === 'string' && claudeSessionId) state.claudeSessionId = claudeSessionId;
    if (typeof model === 'string' && model) state.model = model;
    await post($, 'state', { state });
    observationRetries = 0;
  } catch (error) {
    // Observations stay off the model hook's critical path, but one lost report must not leave the host without the
    // conversation id until the next turn (which may never come): try again a few times, a few seconds apart.
    // A refusal (this helper was replaced, or the chat closed) is final: retrying it would only knock again.
    if (running && observationRetries < 5 && ![401, 409, 410].includes(error && error.status)) { observationRetries++; $.clock.after(3000, () => scheduleObservation($)); }
  }
}

function scheduleObservation($) {
  observation++;
  if (observationPending) return;
  observationPending = true;
  $.clock.after(0, () => observe($));
}

async function perform($, op) {
  let invoked = false;
  let settledUuid;
  let result;
  try {
    // WHY: host cleanup can settle before the native HTTP continuation releases its fence.
    if (queueEnabled && op.request.kind === 'command' && op.request.command === 'clear') await queueWaitForControls();
    if (queueEnabled && (queueOwned || queueFence)) throw new Error('Queue owns the composer; ordinary controls cannot overtake it');
    // WHY: a queued operation may outlive a reload/close. Reauthenticate immediately before effect.
    await post($, 'claim', { requestId: op.requestId });
    if (queueEnabled && (queueOwned || queueFence)) throw new Error('Queue ownership changed before control invocation');
    if (!running || op.incarnation !== incarnation) {
      result = { status: 'rejected', message: 'Control incarnation ended before invocation' };
    } else if (op.request.kind === 'stop' && (!op.turnId || op.turnId !== turnId)) {
      result = { status: 'rejected', message: 'Stop target is no longer active' };
    } else {
      let answer;
      if (op.request.kind === 'send-text') {
        invoked = true;
        answer = await $.prompt.submit({ text: op.request.text, asUser: true });
      } else if (op.request.kind === 'command' && ['model', 'clear', 'compact'].includes(op.request.command)) {
        invoked = true;
        answer = await $.command.run({ command: op.request.command, args: op.request.args || '' });
      } else if (op.request.kind === 'settle-stop') {
        // WHY (live: Stop pressed before any reply): Claude Code writes nothing, ends no turn, and puts the sent prompt back in its message
        // box, so the chat waits for ever and the queue waits for an empty box. Clear the box ONLY when the LAST user row of the chat (not
        // just of a turn the helper tracked: its turn flag can be off here) has had no reply since, was plain text, and the box holds
        // exactly that text, read from Claude Code itself. Each refusal names its reason (host log); any doubt touches nothing.
        if (!lastUserSeen) {
          result = { status: 'rejected', message: 'Nothing to settle: no earlier message seen' };
        } else if (lastUserReplied) {
          result = { status: 'rejected', message: 'Nothing to settle: the last message has a reply' };
        } else if (typeof lastUserText !== 'string' || lastUserText === '') {
          result = { status: 'rejected', message: 'Nothing to settle: the last message is not plain text (' + lastUserShape + ')' };
        } else {
          const box = await $.prompt.read();
          if (typeof box.text !== 'string') {
            result = { status: 'rejected', message: 'Nothing to settle: the message box cannot be read' };
          } else if (box.text !== lastUserText) {
            result = { status: 'rejected', message: 'Nothing to settle: the message box holds something else (box ' + box.text.length + ' characters, message ' + lastUserText.length + ')' };
          } else {
            // WHY read again right before the clear: the API has no "clear only if it still holds X", so this narrows (never closes) the gap in
            // which something typed in the terminal after the first read would be wiped. What remains is the instant between this read and the fill.
            const again = await $.prompt.read();
            if (again.text !== lastUserText) {
              result = { status: 'rejected', message: 'Nothing to settle: the message box changed while checking' };
            } else {
              invoked = true;
              const cleared = await $.prompt.fill({ text: '', mode: 'replace' });
              if (!cleared.isFilled || (await $.prompt.read()).text !== '') throw new Error('Message box was not cleared');
              settledUuid = typeof lastUserUuid === 'string' ? lastUserUuid : undefined;
              queueGeneration++; turnId = null; turnUserUuid = null; openingUserUuid = null; lastUserSeen = false; lastUserText = null;
              scheduleObservation($);
              if (queueEnabled) $.clock.after(0, () => queueOffer($, 'idle'));
            }
          }
        }
      } else if (op.request.kind === 'stop') {
        invoked = true;
        answer = await $.turn.abort({ turnId: op.turnId });
      } else {
        result = { status: 'rejected', message: 'Invalid control operation' };
      }
      if (!result && answer && typeof answer.drop === 'string') {
        result = { status: 'rejected', message: answer.drop.slice(0, 2048) || 'Operation refused' };
      }
      if (!result) {
        result = { status: 'accepted' };
        // Getters cannot turn a resolved API invocation into a refusal.
        try { result.model = await $.session.model(); } catch (_) {}
        try { result.claudeSessionId = await $.session.id(); } catch (_) {}
        // The id (never the words) of the person's message the settle judged by, so the host tells the chat about exactly that turn.
        if (settledUuid) result.settledUuid = settledUuid;
      }
    }
  } catch (error) {
    // WHY the reason travels (live fault: /clear after an interrupt answered "unknown" with no way to tell why): Claude Code's own
    // error name and message, cut short, in its OWN field ("why") that the host writes to its main log and never forwards: the
    // result's message, which reaches screens and paired devices, stays the fixed sentence. Never for send-text, whose error could
    // quote the person's words.
    let why = '';
    try { why = String((error && error.name) || 'Error') + ': ' + String((error && error.message) || error); } catch (_) { why = 'Error'; }
    why = why.replace(/[\r\n\t]+/g, ' ').slice(0, 200);
    // WHY: this one refusal is Claude Code saying the command did NOT run (it is raised before anything happens), so it is a clean
    // refusal the host may answer by typing the command for the person. Every other exception stays "unknown".
    const stoppedRefusal = invoked && why.includes(${JSON.stringify(CLAUDE_STOPPED_REFUSAL)});
    // WHY: an exception after invocation may be "effect then throw". Never invite an automatic resend.
    result = stoppedRefusal ? { status: 'rejected', message: 'Claude Code refused: ' + ${JSON.stringify(CLAUDE_STOPPED_REFUSAL)} } : { status: invoked ? 'unknown' : 'rejected', message: invoked
      ? 'Control operation may have executed; its receipt is unknown'
      : 'Control operation was refused before invocation' };
    if (!stoppedRefusal && op.request.kind !== 'send-text') result.why = why;
  }
  try { await post($, 'result', { requestId: op.requestId, result }); } catch (_) {}
  scheduleObservation($);
}

async function poll($) {
  if (!running) return;
  try {
    const op = await post($, 'poll', {});
    if (!running || op.incarnation !== incarnation) return;
    if (op.requestId && op.request) {
      // WHY: Stop must bypass an awaiting prompt/command; mutations otherwise execute strictly in order.
      if (op.request.kind === 'stop') {
        void perform($, op);
      } else if (queued < 64) {
        queued++;
        serial = serial.then(() => perform($, op)).finally(() => { queued--; });
      } else {
        void refuseOverflow($, op);
      }
    }
    // Host holds idle polls for 25s. Zero delay here is not fast idle polling.
    $.clock.after(0, () => poll($));
  } catch (error) {
    if ([401, 409, 410].includes(error.status)) { running = false; return; }
    if (running) $.clock.after(1000, () => poll($));
  }
}

async function refuseOverflow($, op) {
  try {
    await post($, 'claim', { requestId: op.requestId });
    await post($, 'result', { requestId: op.requestId, result: { status: 'rejected', message: 'Module queue is full' } });
  } catch (_) {}
}

async function start($) {
  if (started) return;
  started = true;
  try {
    endpoint = await $.env.get('YOUCODED_CC_CONTROL_URL');
    secret = await $.env.get('YOUCODED_CC_CONTROL_TOKEN');
    if (!endpoint || !secret || !/^http:\/\/127\.0\.0\.1:[0-9]+$/.test(endpoint)) return;
    incarnation = String(await $.clock.now()) + '-' + Math.random().toString(36).slice(2);
    const hello = await post($, 'hello', { capabilities: ['send-text', 'stop', 'model', 'clear', 'compact'] });
    queueEnabled = hello.queueEnabled === true;
    running = true;
    if (queueEnabled) { void queuePoll($); $.clock.after(0, () => queueOffer($, 'idle')); }
    scheduleObservation($);
    void poll($);
  } catch (_) { /* Missing/refused bridge leaves the ordinary CLI usable. */ }
}

function onStart($, e, next) {
  // WHY: starting an infinite poll inside an awaited hook would deadlock the session/model loop.
  $.clock.after(0, () => start($));
  return next(e);
}
// The text of a user message when it is plain text only (a string, or ONLY text blocks); null for anything else (images, files, ...).
// WHY it reads e.message.content first (live, 2026-12-09): the helper's event hands over the MESSAGE itself, with its content as a list
// of blocks (as the queue code below reads it), not the file's row with a message inside; the nested shape is kept as a fallback.
function promptContent(message) {
  if (!message) return undefined;
  return message.content !== undefined ? message.content : (message.message ? message.message.content : undefined);
}
// A slash command is written as a user row too (Claude Code wraps it in command tags, or the row is the typed "/..." itself).
// It is never "the person's message" to compare against the box, whether or not it reaches this hook as a prompt.
function isCommandRow(message) {
  const text = plainPromptText(message);
  return typeof text === 'string' && /^\s*(<command-name>|<command-message>|<local-command-|\/)/.test(text);
}
// A tool's answer is carried as a user message too; it is never the person's own words.
function isToolAnswer(message) {
  const content = promptContent(message);
  return Array.isArray(content) && content.some(b => b && b.type === 'tool_result');
}
function plainPromptText(message) {
  const content = promptContent(message);
  if (typeof content === 'string') return content;
  if (Array.isArray(content) && content.length > 0 && content.every(b => b && b.type === 'text' && typeof b.text === 'string')) return content.map(b => b.text).join('');
  return null;
}
// What the content looked like, as types and lengths only, never words: for the host log when the text is refused.
function promptShape(message) {
  const content = promptContent(message);
  if (typeof content === 'string') return 'string of ' + content.length;
  if (Array.isArray(content)) return 'list of ' + content.length + ' (' + content.map(b => (b && typeof b.type === 'string' ? b.type : typeof b) + (b && typeof b.text === 'string' ? ':' + b.text.length : '')).join(',') + ')';
  return content === undefined ? 'no content' : typeof content;
}
function onAppend($, e, next) {
  // WHY: the opening prompt is appended before turn.start; its pinned uuid is the file row's identity.
  // Consume it once, never infer identity from text or reuse it for a continuation or a child turn.
  if (e.agentId === undefined && e.door === 'prompt' && e.message.type === 'user' && !e.message.isMeta) {
    openingUserUuid = e.uuid;
    if (!isToolAnswer(e.message) && !isCommandRow(e.message)) { lastUserUuid = e.uuid; lastUserSeen = true; lastUserText = plainPromptText(e.message); lastUserShape = promptShape(e.message); lastUserReplied = false; }
  }
  // WHY: any assistant row after the last user row means it was answered, so a prompt left in the box is not an "early Stop" leftover.
  if (e.agentId === undefined && e.message.type === 'assistant') lastUserReplied = true;
  return onQueueAppend($, e, next);
}
function onTurnStart($, e, next) {
  if (e.agentId === undefined) {
    queueGeneration++;
    turnId = e.turnId; turnUserUuid = openingUserUuid; openingUserUuid = null; scheduleObservation($);
  }
  return next(e);
}
function onTurnComplete($, e, next) {
  if (e.agentId === undefined && e.turnId === turnId) { queueGeneration++; turnId = null; turnUserUuid = null; openingUserUuid = null; scheduleObservation($); if (queueEnabled) $.clock.after(0, () => queueOffer($, 'idle')); }
  return next(e);
}
function onEnd($, e, next) {
  queueGeneration++;
  // WHY: clear/resume end a conversation, not this loaded module. session.start does not fire again for them.
  // WHY never stop the loops here (2026-11-07): this used to switch the helper off for every other reason, and since
  // session.start never fires again nothing switched it back on — if Claude Code carried on, every later send in the chat
  // failed with "Queue identity is not ready". A Claude Code that is really exiting takes the loops with it anyway.
  turnId = null; turnUserUuid = null; openingUserUuid = null; scheduleObservation($);
  return next(e);
}
${CLAUDE_QUEUE_PLUGIN_SOURCE}
export function register(on) {
  on('classic.PostToolBatch', onQueueBatch);
  on('prompt.submit', onQueueAdmission).catch(($, e, next) => next.called ? next(e) : (queueOwned ? { drop: 'Queued message admission failed.' } : next(e)));
  on('session.start', onStart);
  on('session.append', onAppend);
  on('turn.start', onTurnStart);
  on('turn.complete', onTurnComplete);
  on('session.end', onEnd);
}
`
