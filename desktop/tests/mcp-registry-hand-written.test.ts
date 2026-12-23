// mcp.json is hand-editable. A save from the Connections screen must never delete what it cannot read (card #59).
import { describe, it, expect } from 'vitest';
import { McpRegistry } from '../src/main/harness/mcp/mcp-registry';

function fakeHome(initial: unknown) {
  const files = new Map<string, unknown>([['mcp.json', structuredClone(initial)]]);
  return {
    files,
    readJson(rel: string) { return files.get(rel) ?? null; },
    async mutateJson(rel: string, mutate: (cur: unknown | null) => unknown) { files.set(rel, mutate(files.get(rel) ?? null)); },
  };
}
const secrets = () => {
  const m = new Map<string, string>(); let n = 0;
  return {
    m,
    async set(v: string, ref?: string) { const r = ref ?? `ref-${++n}`; m.set(r, v); return r; },
    async get(r: string) { return m.get(r) ?? null; },
    async delete(r: string) { m.delete(r); },
    has(r: string | undefined) { return !!r && m.has(r); },
  };
};

// Everything the strict reader rejects, as a person might type it.
const UNREADABLE = [
  { id: '', label: 'no id yet', transport: { type: 'stdio', command: 'x' } },
  { id: 'my__server', label: 'double underscore', transport: { type: 'http', url: 'https://a.example' } },
  { id: 'old-sse', label: 'a transport we do not speak', transport: { type: 'sse', url: 'https://b.example' } },
  { name: 'claude-style', command: 'npx' },
  'a stray string',
];
const added = {
  id: 'weather', label: 'Weather', enabled: true,
  transport: { type: 'http' as const, url: 'https://w.example/mcp' }, origin: { kind: 'user' as const },
};
const servers = (home: ReturnType<typeof fakeHome>) => (home.files.get('mcp.json') as { servers: unknown[] }).servers;

describe('hand-written entries survive a write', () => {
  it('upsert keeps every entry it cannot parse, in place', async () => {
    const home = fakeHome({ servers: UNREADABLE });
    await new McpRegistry(home, secrets()).upsert(added);
    expect(servers(home).slice(0, UNREADABLE.length)).toEqual(UNREADABLE);
    expect(servers(home)).toHaveLength(UNREADABLE.length + 1);
  });

  it('remove keeps every entry it cannot parse', async () => {
    const home = fakeHome({ servers: [...UNREADABLE, added] });
    await new McpRegistry(home, secrets()).remove('weather');
    expect(servers(home)).toEqual(UNREADABLE);
  });

  it('keeps other things written in the file, and unknown keys on the edited entry', async () => {
    const mine = { ...added, note: 'from the docs page' };
    const home = fakeHome({ comment: 'mine', servers: [mine] });
    const reg = new McpRegistry(home, secrets());
    await reg.upsert({ ...added, label: 'Forecast' });
    expect(home.files.get('mcp.json')).toMatchObject({ comment: 'mine', servers: [{ label: 'Forecast', note: 'from the docs page' }] });
    await reg.remove('weather');
    expect(home.files.get('mcp.json')).toMatchObject({ comment: 'mine', servers: [] });
  });

  it('counts what it could not read, so the screen can say it is still there', () => {
    expect(new McpRegistry(fakeHome({ servers: [...UNREADABLE, added] }), secrets()).unreadable()).toBe(UNREADABLE.length);
  });
});
