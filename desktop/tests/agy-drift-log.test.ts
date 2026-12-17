// agy updates itself weekly. Whatever it starts sending that this build does not know is written to the app log by type and tool name,
// never by content, and the chat carries on. No recording holds such a message, so these scripts are made up on purpose.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { AgyAcpClient } from '../src/main/agy/acp-client';
import { AgyHost } from '../src/main/agy/host';
import type { TranscriptEvent } from '../src/shared/types';
import { FAKE_AGY } from './helpers/agy-acp-harness';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-agy-drift-'));
const hosts: AgyHost[] = [];
afterEach(async () => { await Promise.all(hosts.splice(0).map((h) => h.destroy())); });
afterAll(() => { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });

const SECRET = 'my private words';
const incoming = (msg: Record<string, unknown>) => ({ dir: 'in', msg: { jsonrpc: '2.0', ...msg } });
const update = (u: unknown) => incoming({ method: 'session/update', params: { sessionId: 'S', update: u } });
const out = (method: string, id: number) => ({ dir: 'out', msg: { jsonrpc: '2.0', method, id } });

async function run(during: unknown[]) {
  const file = path.join(tmp, `${hosts.length}-${Math.random().toString(36).slice(2)}.jsonl`);
  const steps = [
    out('initialize', 1), incoming({ id: 1, result: {} }), out('session/new', 2), incoming({ id: 2, result: { sessionId: 'S' } }), out('session/prompt', 3), ...during,
    update({ sessionUpdate: 'agent_message_chunk', messageId: 'm', content: { type: 'text', text: 'still here' } }), incoming({ id: 3, result: { stopReason: 'end_turn' } }),
  ];
  fs.writeFileSync(file, steps.map((s) => JSON.stringify(s)).join('\n') + '\n');
  const events: TranscriptEvent[] = []; const log: Array<[string, unknown]> = []; let client!: AgyAcpClient;
  const host = new AgyHost({
    sessionId: 'yc', cwd: tmp, onTranscriptEvent: (e) => events.push(e), onSideUpdate: () => {}, onPermissionRequest: () => {}, onStateChange: () => {},
    clientFactory: (o) => (client = new AgyAcpClient({ ...o, binaryPath: process.execPath, args: [FAKE_AGY, file], closeGraceMs: 5000 })),
    onDrift: (what, data) => { log.push([what, data]); },
  });
  hosts.push(host);
  await host.start();
  await host.send('go');
  await vi.waitFor(() => expect(events.some((e) => e.type === 'turn-complete')).toBe(true));
  expect(events.some((e) => e.type === 'assistant-text' && e.data.text === 'still here')).toBe(true);
  expect(JSON.stringify(log)).not.toContain(SECRET);
  return { log, client };
}

describe('messages this build does not know', () => {
  it('logs an unknown update once, by type and tool name', async () => {
    const strange = update({ sessionUpdate: 'hologram_chunk', name: 'projector', content: { type: 'text', text: SECRET } });
    expect((await run([strange, strange])).log).toEqual([['unknown update', { type: 'hologram_chunk', tool: 'projector' }]]);
  });

  it('logs a part of a reply, a thought or a tool result it cannot show, by its type only', async () => {
    const picture = { type: 'image', mimeType: 'image/png', data: SECRET };
    const { log } = await run([
      update({ sessionUpdate: 'agent_message_chunk', messageId: 'm0', content: picture }),
      update({ sessionUpdate: 'agent_message_chunk', messageId: 'm0', content: picture }),
      update({ sessionUpdate: 'agent_thought_chunk', messageId: 'm0', content: { type: 'audio', data: SECRET } }),
      update({ sessionUpdate: 'tool_call', toolCallId: 't1', title: 'look', kind: 'read', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'seen' } }, { type: 'content', content: { type: 'resource_link', uri: SECRET } }] }),
      update({ sessionUpdate: 'agent_message_chunk', messageId: 'm0', content: { type: 'text', text: '' } }),
    ]);
    expect(log).toEqual([
      ['unshown content', { type: 'image', tool: 'agent_message_chunk' }],
      ['unshown content', { type: 'audio', tool: 'agent_thought_chunk' }],
      ['unshown content', { type: 'resource_link', tool: 'tool_call' }],
    ]);
  });

  it('logs unknown notifications and unusable updates', async () => {
    const { log } = await run([incoming({ method: 'session/telepathy', params: { text: SECRET } }), update(SECRET), incoming({ method: 'session/update' }), update({ sessionUpdate: 'tool_call', toolCallId: 'x', name: 'odd', content: 5, locations: SECRET, status: 'completed' })]);
    expect(log).toContainEqual(['unknown notification', { type: 'session/telepathy' }]);
    expect(log).toContainEqual(['unusable update', { type: 'session/update' }]);
  });

  it('logs a line that is not a message, in the client\'s own fixed words', async () => {
    const { log, client } = await run([]);
    client.emit('protocol-error', new Error('Invalid JSON-RPC line'));
    expect(log).toEqual([['unreadable message', { type: 'Invalid JSON-RPC line' }]]);
  });
});

describe('requests this build does not know', () => {
  it('are refused and logged by method', async () => {
    const { log } = await run([incoming({ id: 'q1', method: 'fs/read_everything', params: { text: SECRET } }), { dir: 'out', msg: { jsonrpc: '2.0', id: 'q1', error: {} } }]);
    expect(log).toEqual([['unanswerable request', { type: 'fs/read_everything' }]]);
  });
});
