// What Settings → Connections saves and answers: keys go in and never come back, a key stays with the site it was
// typed for, hidden parts survive an edit, and a phone may not change what runs on the computer.
import { describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { connectionsHarness } from './helpers/mcp-fakes';
import { maskArgs, maskUrl, MASK, notOnPath } from '../src/main/harness/mcp/mcp-connections';

vi.mock('../src/main/mcp-reconciler', () => ({ reconcileMcp: vi.fn(async () => ({})) }));
import { mcpChannels } from '../src/main/ipc/mcp';
import { serveRemoteChannel } from '../src/main/ipc/channel-table';
import { reconcileMcp } from '../src/main/mcp-reconciler';

const web = { label: 'Weather', kind: 'web' as const, address: 'https://weather.example/mcp', key: 'sk-weather-123' };
const program = { label: 'Photos', kind: 'program' as const, program: 'npx', args: ['-y', 'photo-server'], env: [{ name: 'PHOTO_TOKEN', value: 'tok-photo-999' }] };

describe('saving a connection', () => {
  it('keeps the key encrypted, sends it as a bearer header, and never answers it back', async () => {
    const h = connectionsHarness();
    const { id } = await h.connections.save(web);
    expect(h.file()).not.toContain('sk-weather-123');
    expect((await h.registry.resolve(id))!.headers).toEqual({ Authorization: 'Bearer sk-weather-123' });
    const list = h.connections.list(true);
    expect(JSON.stringify(list)).not.toContain('sk-weather-123');
    expect(list.connections[0]).toMatchObject({ id: 'weather', label: 'Weather', kind: 'web', key: 'set', enabled: true });
  });

  it('keeps the saved key when the box is left empty, and never gives it to a different site', async () => {
    const h = connectionsHarness();
    const { id } = await h.connections.save(web);
    await h.connections.save({ ...web, id, key: '', address: 'https://weather.example/v2/mcp' });
    expect((await h.registry.resolve(id))!.headers).toEqual({ Authorization: 'Bearer sk-weather-123' });
    await h.connections.save({ ...web, id, key: '', address: 'https://someone-else.example/mcp' });
    expect((await h.registry.resolve(id))!.headers).toBeUndefined();
    expect(h.stored.size).toBe(0);
  });

  it('refuses to send a key over plain http to the internet, and allows a home server', async () => {
    const h = connectionsHarness();
    await expect(h.connections.save({ ...web, address: 'http://weather.example/mcp' })).rejects.toThrow('https://');
    await expect(h.connections.save({ ...web, address: 'http://192.168.1.20:8123/mcp' })).resolves.toBeTruthy();
    await expect(h.connections.save({ ...web, address: 'weather' })).rejects.toThrow('full web address');
  });

  it('hides keys written into an address and keeps them when the form is saved unchanged', async () => {
    const address = 'https://tools.example/s/a8f3k2j9d8s7f6g5h4j3k2l1/mcp?apiKey=zz-secret-1';
    const h = connectionsHarness();
    const { id } = await h.connections.save({ ...web, key: '', address });
    const shown = h.connections.list(true).connections[0].address!;
    expect(shown).toBe(`https://tools.example/s/${MASK}/mcp?apiKey=${MASK}`);
    await h.connections.save({ ...web, id, key: '', address: shown, label: 'Tools' });
    expect((await h.registry.resolve(id))!.transport).toEqual({ type: 'http', url: address });
    await expect(h.connections.save({ ...web, id, address: `https://other.example/?apiKey=${MASK}` })).rejects.toThrow('whole address');
    expect(maskUrl('https://plain.example/mcp')).toBe('https://plain.example/mcp');
  });

  it('hides secret arguments, keeps them on an unchanged save, and keeps or drops environment values by name', async () => {
    const args = ['serve', '--api-key=abc12345', '--token', 'def67890', 'postgresql://me:hunter2@db.local/x'];
    expect(maskArgs(args)).toEqual(['serve', `--api-key=${MASK}`, '--token', MASK, `postgresql://${MASK}@db.local/x`]);
    const h = connectionsHarness();
    const { id } = await h.connections.save({ ...program, args });
    const view = h.connections.list(true).connections[0];
    expect(JSON.stringify(view)).not.toMatch(/abc12345|def67890|hunter2|tok-photo-999/);
    expect(view.env).toEqual([{ name: 'PHOTO_TOKEN', set: true }]);
    await h.connections.save({ ...program, id, args: view.args!, env: [{ name: 'PHOTO_TOKEN', value: '' }, { name: 'ALBUM', value: 'summer' }] });
    const kept = (await h.registry.resolve(id))!;
    expect(kept.env).toEqual({ PHOTO_TOKEN: 'tok-photo-999', ALBUM: 'summer' });
    expect((kept.transport as { args: string[] }).args).toEqual(args);
    await h.connections.save({ ...program, id, args: view.args!, env: [{ name: 'ALBUM', value: '' }] });
    expect((await h.registry.resolve(id))!.env).toEqual({ ALBUM: 'summer' });
    expect(h.stored.size).toBe(1);
  });

  it('gives each hidden argument its own secret back when two look the same', async () => {
    const h = connectionsHarness();
    const args = ['serve', '--token', 'first-111', '--api-key', 'second-222'];
    const { id } = await h.connections.save({ ...program, args });
    const shown = h.connections.list(true).connections[0].args!;
    const saved = async () => ((await h.registry.resolve(id))!.transport as { args: string[] }).args;
    await h.connections.save({ ...program, id, args: shown, env: [] });
    expect(await saved()).toEqual(args);
    // One pair deleted in the form: the other keeps its own.
    await h.connections.save({ ...program, id, args: ['serve', '--api-key', MASK], env: [] });
    expect(await saved()).toEqual(['serve', '--api-key', 'second-222']);
  });

  it('refuses to guess when a hidden argument could be either of two', async () => {
    const h = connectionsHarness();
    const args = ['--token', 'first-111', '--token', 'second-222'];
    const { id } = await h.connections.save({ ...program, args });
    await expect(h.connections.save({ ...program, id, args: ['--token', MASK], env: [] })).rejects.toThrow('again in full');
  });

  it('lets a hand-written address that is not a web address be corrected', async () => {
    const h = connectionsHarness();
    await h.registry.upsert({ id: 'mine', label: 'Mine', enabled: true, origin: { kind: 'user' }, transport: { type: 'http', url: 'weather.example/mcp' } });
    await h.connections.save({ ...web, id: 'mine' });
    expect((await h.registry.resolve('mine'))!.transport).toEqual({ type: 'http', url: web.address });
  });

  it('gives a second connection with the same name its own id, and removes its secrets with it', async () => {
    const h = connectionsHarness();
    await h.connections.save(web);
    const second = await h.connections.save(web);
    expect(second.id).toBe('weather-2');
    await h.connections.remove('weather-2');
    await h.connections.setEnabled('weather', false);
    expect(h.stored.size).toBe(1);
    expect(h.connections.list(true).connections).toMatchObject([{ id: 'weather', enabled: false, key: 'set' }]);
  });

  it('says a key is missing when the connection came from another computer', async () => {
    const h = connectionsHarness();
    const { id } = await h.connections.save(web);
    h.stored.clear();
    expect(h.connections.list(true).connections[0].key).toBe('missing');
    expect(await h.connections.check(id)).toMatchObject({ state: 'failed', message: expect.stringContaining("isn't on this computer") });
  });

  it('checks the new settings after an edit, not a check still running for the old ones', async () => {
    const finish: Array<() => void> = [];
    let made = 0;
    const h = connectionsHarness({ connect: () => {
      made++;
      return { state: 'ready' as const, lastError: null, lastCode: null, connect: () => new Promise<void>((r) => finish.push(r)),
        listTools: () => [], callTool: async () => ({ text: '', isError: false }), close: async () => {} };
    } });
    const { id } = await h.connections.save(web);
    const old = h.connections.check(id);
    await vi.waitFor(() => expect(made).toBe(1));
    await h.connections.save({ ...web, id, key: 'another' });
    const fresh = h.connections.check(id);
    await vi.waitFor(() => expect(made).toBe(2));
    finish.forEach((done) => done());
    await Promise.all([old, fresh]);
  });

  it('a real program connects and lists its tools, with its saved value', async () => {
    // The real client and SDK, against a few lines of real program.
    const script = `
      require('readline').createInterface({ input: process.stdin }).on('line', (line) => {
        const m = JSON.parse(line);
        if (m.id === undefined) return;
        const result = m.method === 'initialize'
          ? { protocolVersion: m.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 's', version: '1' } }
          : { tools: [{ name: 'list_photos', description: process.env.PHOTO_TOKEN, inputSchema: { type: 'object' } }] };
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result }) + '\\n');
      });`;
    const h = connectionsHarness();
    const { id } = await h.connections.save({ ...program, program: process.execPath, args: ['-e', script] });
    expect(await h.connections.check(id)).toEqual({ state: 'connected', tools: [{ name: 'list_photos', description: 'tok-photo-999' }] });
  });

  it('names a program that is not installed', async () => {
    const h = connectionsHarness();
    const { id } = await h.connections.save({ ...program, program: 'definitely-not-a-program-xyz', env: [] });
    expect(await h.connections.check(id)).toMatchObject({ state: 'failed', message: `Couldn't find the program "definitely-not-a-program-xyz" on this computer.` });
  });
});

describe('saying a program is not installed (Windows)', () => {
  it('looks on the program path the connection sets, however the name is capitalised', () => {
    const dir = path.dirname(process.execPath), name = path.basename(process.execPath);
    const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-path-'));
    try {
      expect(notOnPath(name, { PATH: empty })).toBe(true);
      expect(notOnPath(name, { Path: dir })).toBe(false);
      expect(notOnPath(process.execPath)).toBe(false);
      expect(notOnPath(path.join(empty, name))).toBe(true);
    } finally { fs.rmSync(empty, { recursive: true, force: true }); }
  });
});

describe('from a phone', () => {
  async function phone(name: string, payload: unknown, h = connectionsHarness()) {
    const def = mcpChannels.find((d) => d.name === name)!;
    const ctx = { door: 'remote', runtime: { mcpConnections: h.connections }, broadcast: () => {} } as never;
    return (await serveRemoteChannel(def, payload, ctx) as { payload: any }).payload;
  }

  it('lists, but may not add, change, remove or turn on a program connection', async () => {
    const h = connectionsHarness();
    const { id } = await h.connections.save(program);
    const before = h.file();
    expect(await phone('mcp:list', undefined, h)).toMatchObject({ onThisComputer: false, connections: [{ id }] });
    for (const [name, payload] of [
      ['mcp:save', program], ['mcp:save', { ...web, id }],
      ['mcp:set-enabled', { id, enabled: true }], ['mcp:remove', { id }],
    ] as const) {
      expect(await phone(name, payload, h), name).toMatchObject({ ok: false, error: expect.stringContaining('on the computer') });
    }
    expect(await phone('mcp:check', { id }, h)).toEqual({ state: 'unchecked', tools: [] });
    expect(await phone('mcp:sign-in', { id }, h)).toBe(false);
    expect(h.file()).toBe(before);
  });

  it('may add a web connection, and Claude Code gets the change at once', async () => {
    const h = connectionsHarness();
    expect(await phone('mcp:save', web, h)).toEqual({ id: 'weather' });
    expect(reconcileMcp).toHaveBeenCalled();
    expect(JSON.stringify(await phone('mcp:list', undefined, h))).not.toContain('sk-weather-123');
  });
});
