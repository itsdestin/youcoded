// A set is listed on the public relay by its first device's own first connection (Worker src/mesh/create.ts); nobody else sends a proof.
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocketServer } from 'ws';
import { RelayClient } from '../../src/main/mesh/relay-client';
import { generateIdentity, setIdFor, verifySig } from '../../src/main/mesh/crypto/identity';
import { utf8 } from '../../src/main/mesh/crypto/bytes';

let server: WebSocketServer | null = null;
let client: RelayClient | null = null;
afterEach(() => { client?.stop(); server?.close(); });

async function dial(createSet: boolean) {
  const seen: Array<string | undefined> = [];
  const member: string[] = [];
  server = new WebSocketServer({ port: 0, host: '127.0.0.1' });
  server.on('connection', (_ws, req) => { seen.push(req.headers['mesh-create'] as string | undefined); member.push(String(req.headers['mesh-member'] ?? '')); });
  await new Promise((r) => server!.on('listening', r));
  const host = `127.0.0.1:${(server.address() as { port: number }).port}`;
  const id = generateIdentity();
  const setId = setIdFor(id.signKey);
  client = new RelayClient({ url: `ws://${host}`, setId, identity: id, createSet });
  client.start();
  await vi.waitFor(() => expect(seen.length).toBe(1));
  return { header: seen[0], member: member[0], id, room: setId.toString('hex'), host };
}

describe('relay client: the proof that lists a new set', () => {
  it("the first device's connection carries its key and a signature over the host and the set", async () => {
    const { header, id, room, host } = await dial(true);
    const [key, sig] = (header ?? '').split('.');
    expect(key).toBe(id.signKey.toString('hex'));
    expect(verifySig(id.signKey, utf8(`youcoded-mesh/v1/relay-create\0${host}\0${room}`), Buffer.from(sig, 'hex'))).toBe(true);
  });
  it('any other device sends none', async () => {
    expect((await dial(false)).header).toBeUndefined();
  });
});

describe('relay client: the proof that this is a member', () => {
  it('every connection carries the device, the time and a signature over the host, the set and both', async () => {
    const { member, id, room, host } = await dial(false);
    const [dev, at, sig] = member.split('.');
    expect(dev).toBe(id.deviceId.toString('hex'));
    expect(Math.abs(Date.now() - Number(at))).toBeLessThan(60_000);
    expect(verifySig(id.signKey, utf8(`youcoded-mesh/v1/relay-member\0${host}\0${room}\0${dev}\0${at}`), Buffer.from(sig, 'hex'))).toBe(true);
  });
});
