import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { IPC } from '../../src/shared/backend-contract';
import { nativeChannels } from '../../src/main/ipc/native';
import { queueChannels } from '../../src/main/ipc/queue';
import { bindSessionOps, sessionChannels } from '../../src/main/ipc/session';
import { bindMeshHost, type MeshHostApp } from '../../src/main/mesh/watch/app-bridge';

// A close that did not know of a message somebody typed must not end the chat (session-opens.ts). This is where such a message is counted: the one door every window, phone and paired device passes.
describe('a message a person sends is counted, a key press is not', () => {
  beforeAll(() => bindSessionOps({} as never));   // (no running app behind them: each handler fails after the count, which is all that is looked at)
  afterAll(() => bindSessionOps(null));
  afterEach(() => bindMeshHost(null));
  const all = [...sessionChannels, ...nativeChannels, ...queueChannels];
  const run = async (name: string, payload: unknown, ctx: object): Promise<string[]> => {
    const counted: string[] = [];
    bindMeshHost({ noteSaid: (id: string, by: string) => { counted.push(`${id} ${by}`); }, sessionIdForChat: () => null, chatIdForSession: () => null } as unknown as MeshHostApp);
    // the channel's own work needs a running app; the count happens before it
    await Promise.resolve().then(() => all.find((e) => e.name === name)!.handler!(payload as never, ctx as never)).catch(() => undefined);
    return counted;
  };
  it.each([
    [IPC.SESSION_INPUT, { sessionId: 's', text: 'hello\r' }, true],
    [IPC.SESSION_INPUT, { sessionId: 's', text: 'y\r' }, false],
    [IPC.SESSION_INPUT, { sessionId: 's', text: 'half typed' }, false],
    [IPC.NATIVE_SEND, { sessionId: 's', text: 'hello' }, true],
    [IPC.SESSION_QUEUE_ACTION, { sessionId: 's', action: { kind: 'enqueue' } }, true],
    [IPC.SESSION_QUEUE_ACTION, { sessionId: 's', action: { kind: 'clear' } }, false],
    [IPC.SESSION_CLAUDE_CONTROL, { sessionId: 's', request: { kind: 'send-text', text: 'hello', sendId: '1' } }, true],
    [IPC.SESSION_CLAUDE_CONTROL, { sessionId: 's', request: { kind: 'stop' } }, false],
  ])('%s %o', async (name, payload, counts) => {
    expect(await run(name, payload, { door: 'window' })).toEqual(counts ? ['s here'] : []);
    if (name !== IPC.SESSION_INPUT) expect(await run(name, payload, { door: 'remote', peer: true, deviceId: 'abc' })).toEqual(counts ? ['s abc'] : []);
  });
});
