// The refusal a removed device receives, decoded by the app's own client from the SHARED FIXTURE the relay's own test also asserts (wecoded-marketplace worker/test/mesh-removal-refusal.fixture.json,
// produced by the real relay code): `removal: true` in the header and the chain as JSON in the payload. A change to one side only (the chain moved back into the header, say) fails here or there.
import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer } from 'ws';
import type { AddressInfo } from 'net';
import { RelayClient } from '../../src/main/mesh/relay-client';
import { generateIdentity } from '../../src/main/mesh/crypto/identity';
import { packMessage, unpackMessage } from '../../src/shared/mesh-protocol';
import fixture from './fixtures/mesh-removal-refusal.fixture.json';

const bytes = Buffer.from(fixture.messageHex, 'hex');
let wss: WebSocketServer | null = null; let client: RelayClient | null = null;
afterEach(() => { client?.stop(); wss?.close(); wss = null; client = null; });

describe('the removed-device refusal, as the real relay encodes it', () => {
  it('the fixture decodes with the app\'s own framing: header `removal: true`, a JSON chain in the payload ending in a remove statement', () => {
    const u = unpackMessage(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer);
    if (!u.ok) throw new Error('fixture does not decode');
    expect(u.header).toMatchObject({ op: 'auth-result', r: 'removed', removal: true });
    const chain = JSON.parse(Buffer.from(u.payload).toString('utf8')).chain as Array<{ kind: string }>;
    expect(chain.length).toBeGreaterThan(0);
    expect(chain[chain.length - 1]!.kind).toBe('remove');
    expect(packMessage(u.header, u.payload).byteLength).toBe(bytes.byteLength);
  });
  it('the client hands the chain from that exact message to its owner (the event the service listens for)', async () => {
    wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise<void>((r) => wss!.once('listening', r));
    const port = (wss.address() as AddressInfo).port;
    wss.on('connection', (ws) => {
      ws.send(Buffer.from(packMessage({ op: 'challenge', aud: `127.0.0.1:${port}`, nonce: 'ab'.repeat(32), v: 1, min: 1 })));
      ws.on('message', (d, isBinary) => { if (isBinary) { ws.send(bytes); ws.close(4003, 'device removed'); } });
    });
    client = new RelayClient({ url: `ws://127.0.0.1:${port}`, setId: Buffer.alloc(32, 7), identity: generateIdentity(), rosterListsMe: () => true, baseDelayMs: 20 });
    const got = await new Promise<{ chain: Array<{ kind: string }> }>((resolve, reject) => { client!.once('removal-statement', resolve); setTimeout(() => reject(new Error('no removal-statement event')), 5000); client!.start(); });
    expect(got.chain.length).toBeGreaterThan(0);
    expect(got.chain[got.chain.length - 1]!.kind).toBe('remove');
  });
  it('the fixture equals the relay repo\'s copy when that repo is checked out beside this one', () => {
    const w = path.join(__dirname, '..', '..', '..', '..', 'wecoded-marketplace', 'worker', 'test', 'mesh-removal-refusal.fixture.json');
    if (!fs.existsSync(w)) return;
    expect(JSON.parse(fs.readFileSync(w, 'utf8'))).toEqual(fixture);
  });
});
