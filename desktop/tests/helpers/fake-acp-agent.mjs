// A stand-in outside agent for linked-run tests: the Agent Client Protocol over stdio.
// Args: --mode=<name> --log=<file>. Every message it receives is appended to the log as one JSON line.
import { appendFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';

const arg = (name) => process.argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3);
const mode = arg('mode') ?? 'ok';
const logFile = arg('log');
const log = (entry) => { if (logFile) appendFileSync(logFile, `${JSON.stringify(entry)}\n`); };

log({ started: process.pid, envNames: Object.keys(process.env) });
if (mode === 'deaf') {
  // Ignores cancel and a closed stdin: only a kill ends it.
  setInterval(() => {}, 1000);
  process.on('SIGTERM', () => {});
}

const send = (message) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
const update = (u) => send({ method: 'session/update', params: { sessionId: 's1', update: u } });
const say = (text) => update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } });

let promptId = null;
let nextId = 1000;
const waiting = new Map();
const ask = (toolCall, options) => new Promise((resolve) => {
  const id = nextId++;
  waiting.set(id, resolve);
  send({ id, method: 'session/request_permission', params: { sessionId: 's1', toolCall, options } });
});

const OPTIONS = [
  { optionId: 'yes', name: 'Allow', kind: 'allow_once' },
  { optionId: 'always', name: 'Always', kind: 'allow_always' },
  { optionId: 'no', name: 'Reject', kind: 'reject_once' },
];

async function turn(prompt) {
  if (mode === 'ok' || mode === 'child') {
    if (mode === 'child') {
      // A tool's own process, in the agent's group.
      const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
      log({ child: child.pid });
    }
    say('Looking at it.');
    update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'Read notes.txt', kind: 'read', status: 'pending', locations: [{ path: '/w/notes.txt' }] });
    update({ sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'three lines' } }] });
    say(`All done: ${prompt}`);
    send({ id: promptId, result: { stopReason: 'end_turn' } });
  } else if (mode === 'permission' || mode === 'permission-no-once') {
    update({ sessionUpdate: 'tool_call', toolCallId: 't2', title: 'Remove the build folder', kind: 'execute', rawInput: { command: 'rm -rf build', cwd: '/w' } });
    const answer = await ask({ toolCallId: 't2' }, mode === 'permission' ? OPTIONS : [OPTIONS[1]]);
    log({ answer });
    say(`Answer was ${answer.outcome.optionId ?? answer.outcome.outcome}.`);
    send({ id: promptId, result: { stopReason: 'end_turn' } });
  } else if (mode === 'permission-diff') {
    // The change arrives with the step; the question that follows carries only a note.
    update({ sessionUpdate: 'tool_call', toolCallId: 't3', title: 'Edit a.txt', kind: 'edit', content: [{ type: 'diff', path: '/w/a.txt', oldText: 'keep me', newText: 'replaced' }] });
    log({ answer: await ask({ toolCallId: 't3', rawInput: { reason: 'tidy up' } }, OPTIONS) });
    send({ id: promptId, result: { stopReason: 'end_turn' } });
  } else if (mode === 'permission-raw') {
    // The change is in the step's own fields; the question repeats only the file, or adds another field.
    update({ sessionUpdate: 'tool_call', toolCallId: 't4', title: 'Edit a.txt', kind: 'edit', rawInput: { path: '/w/a.txt', new_string: 'replaced' } });
    log({ answer: await ask({ toolCallId: 't4', rawInput: { path: '/w/a.txt' } }, OPTIONS) });
    log({ answer: await ask({ toolCallId: 't4', rawInput: { reason: 'tidy up' } }, OPTIONS) });
    send({ id: promptId, result: { stopReason: 'end_turn' } });
  } else if (mode === 'permission-huge') {
    update({ sessionUpdate: 'tool_call', toolCallId: 't5', title: 'Edit a.txt', kind: 'edit', rawInput: { reason: 'tidy up' }, content: [{ type: 'diff', path: '/w/a.txt', oldText: '', newText: 'x'.repeat(100_000) }] });
    log({ answer: await ask({ toolCallId: 't5' }, OPTIONS) });
    send({ id: promptId, result: { stopReason: 'end_turn' } });
  } else if (mode === 'crash') {
    say('Starting.');
    process.stderr.write('boom: lost the connection\n');
    setTimeout(() => process.exit(3), 20);
  } else if (mode === 'hang' || mode === 'deaf') {
    say('Looking...');
  }
}

createInterface({ input: process.stdin }).on('line', (line) => {
  const message = JSON.parse(line);
  log({ received: message });
  if (message.method === 'initialize') send({ id: message.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
  else if (message.method === 'session/new') {
    if (mode === 'auth') send({ id: message.id, error: { code: -32000, message: 'Authentication required' } });
    else send({ id: message.id, result: { sessionId: 's1' } });
  } else if (message.method === 'session/prompt') {
    promptId = message.id;
    void turn(message.params.prompt[0].text);
  } else if (message.method === 'session/cancel') {
    if (mode !== 'deaf') send({ id: promptId, result: { stopReason: 'cancelled' } });
  } else if (message.method === undefined && waiting.has(message.id)) {
    waiting.get(message.id)(message.result);
    waiting.delete(message.id);
  }
});
