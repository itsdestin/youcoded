// pages sharing task 6: the private-link carrier, against a fake GitHub (no network, no real gist).
import { describe, it, expect } from 'vitest';
import { publishGist, readGistPackage, deleteGist, chunkPackage, GistError, CHUNK_BYTES, type GistDeps } from '../src/main/pages/sharing/carrier-gist';
import { GITHUB_AUTH_ERROR_CODE } from '../src/main/github-client';

const SECRET = 'ghp_TOPSECRETTOKEN0123456789abcdef';

/** A tiny fake of the gist API: stores files, bumps a revision on every change. */
function fakeGithub(opts: { failOnPatchNumber?: number; authDead?: boolean; rate?: boolean; offline?: boolean; mutateBetweenReads?: boolean } = {}) {
  const gists = new Map<string, { files: Record<string, string>; rev: number; owner: string }>();
  const calls: string[] = [];
  let patches = 0, reads = 0;
  const id = () => 'a'.repeat(32);
  const client = {
    async api(method: string, path: string, body?: any, o?: { anonymous?: boolean }) {
      calls.push(`${method} ${path}${o?.anonymous ? ' (anon)' : ''}`);
      if (opts.authDead && !o?.anonymous) { const e: any = new Error(`bad token ${SECRET}`); e.syncErrorCode = GITHUB_AUTH_ERROR_CODE; throw e; }
      if (opts.offline) throw new Error(`Could not reach GitHub (ECONNRESET ${SECRET})`);
      if (opts.rate) return { status: 403, json: { message: 'API rate limit exceeded' } };
      if (method === 'POST' && path === '/gists') {
        const g = { files: {} as Record<string, string>, rev: 1, owner: 'sam' };
        for (const [n, f] of Object.entries<any>(body.files)) g.files[n] = f.content;
        gists.set(id(), g);
        return { status: 201, json: { id: id(), owner: { login: 'sam' } } };
      }
      const m = /^\/gists\/([0-9a-f]+)$/.exec(path);
      const g = m ? gists.get(m[1]) : undefined;
      if (method === 'PATCH') {
        if (!g) return { status: 404, json: {} };
        patches++;
        if (opts.failOnPatchNumber === patches) return { status: 500, json: {} };
        for (const [n, f] of Object.entries<any>(body.files)) { if (f === null) delete g.files[n]; else g.files[n] = f.content; }
        g.rev++;
        return { status: 200, json: {} };
      }
      if (method === 'DELETE') { if (!g) return { status: 404, json: {} }; gists.delete(m![1]); return { status: 204, json: null }; }
      if (method === 'GET') {
        if (!g) return { status: 404, json: {} };
        reads++;
        if (opts.mutateBetweenReads && reads === 2) g.rev++;
        const files: Record<string, any> = {};
        for (const n of Object.keys(g.files)) files[n] = { raw_url: `https://gist.githubusercontent.com/sam/${m![1]}/raw/${g.rev}/${n}` };
        return { status: 200, json: { id: m![1], owner: { login: 'sam' }, files, history: [{ version: `rev${g.rev}` }] } };
      }
      return { status: 400, json: {} };
    },
  };
  const deps: GistDeps = {
    client: client as any,
    fetchRaw: async (url) => {
      const m = /raw\/\d+\/(package\.\d{3})$/.exec(url)!;
      return { status: 200, text: [...gists.values()][0].files[m[1]] };
    },
  };
  return { deps, gists, calls };
}
const bytesOf = (n: number) => Buffer.from(Array.from({ length: n }, (_, i) => (i * 31) & 255));

describe('gist carrier: chunking', () => {
  it('makes one chunk for a small package and files named in order', () => {
    expect(chunkPackage(Buffer.from('hi')).map((c) => c.name)).toEqual(['package.000']);
  });
  it('splits base64 at 8 MiB, so a 20 MB package becomes four files, each within the 10 MB raw limit', () => {
    const c = chunkPackage(bytesOf(20 * 1024 * 1024));
    expect(c.map((x) => x.name)).toEqual(['package.000', 'package.001', 'package.002', 'package.003']);
    expect(Math.max(...c.map((x) => x.content.length))).toBeLessThanOrEqual(CHUNK_BYTES);
  });
});

describe('gist carrier: publish', () => {
  it('creates a secret gist, adds the rest of the chunks, and gives the gist page URL', async () => {
    const { deps, gists, calls } = fakeGithub();
    const bytes = bytesOf(10 * 1024 * 1024);
    const r = await publishGist(deps, { name: 'Money', bytes, contentId: 'sha256:a' });
    expect(r.url).toBe(`https://gist.github.com/sam/${'a'.repeat(32)}`);
    expect(Object.keys([...gists.values()][0].files)).toEqual(['package.000', 'package.001']);
    expect(calls[0]).toBe('POST /gists');
  });

  it('creates the gist as secret (public:false)', async () => {
    const seen: any[] = [];
    const { deps } = fakeGithub();
    const inner = deps.client.api.bind(deps.client);
    (deps.client as any).api = async (m: string, p: string, b: any, o: any) => { seen.push([m, p, b]); return inner(m, p, b, o); };
    await publishGist(deps, { name: 'Money', bytes: Buffer.from('x'), contentId: 'sha256:a' });
    expect(seen[0][2].public).toBe(false);
  });

  it('updates the SAME gist in place when content changed, so the link keeps working', async () => {
    const { deps, gists } = fakeGithub();
    const first = await publishGist(deps, { name: 'Money', bytes: bytesOf(10 * 1024 * 1024), contentId: 'sha256:a' });
    const second = await publishGist(deps, { name: 'Money', bytes: Buffer.from('small'), contentId: 'sha256:b', existing: { gistId: first.gistId, lastContentId: 'sha256:a', owner: 'sam' } });
    expect(second.gistId).toBe(first.gistId);
    expect(gists.size).toBe(1);
    // the stale second chunk is gone
    expect(Object.keys([...gists.values()][0].files)).toEqual(['package.000']);
  });

  it('makes no request at all when the content is the same', async () => {
    const { deps, calls } = fakeGithub();
    const r = await publishGist(deps, { name: 'Money', bytes: Buffer.from('x'), contentId: 'sha256:a', existing: { gistId: 'b'.repeat(32), lastContentId: 'sha256:a', owner: 'sam' } });
    expect(r.updated).toBe(false);
    expect(calls).toEqual([]);
  });

  it('deletes the new gist when a later chunk fails to upload', async () => {
    const { deps, gists } = fakeGithub({ failOnPatchNumber: 1 });
    await expect(publishGist(deps, { name: 'Money', bytes: bytesOf(10 * 1024 * 1024), contentId: 'sha256:a' })).rejects.toMatchObject({ code: 'PUBLISH_FAILED' });
    expect(gists.size).toBe(0);
  });

  it('never deletes an existing gist when an update fails (it is the link people hold)', async () => {
    const { deps, gists } = fakeGithub();
    const first = await publishGist(deps, { name: 'Money', bytes: Buffer.from('x'), contentId: 'sha256:a' });
    const failing = fakeGithub({ failOnPatchNumber: 1 });
    failing.gists.set(first.gistId, gists.get(first.gistId)!);
    await expect(publishGist(failing.deps, { name: 'Money', bytes: Buffer.from('y'), contentId: 'sha256:b', existing: { gistId: first.gistId, lastContentId: 'sha256:a', owner: 'sam' } })).rejects.toBeInstanceOf(GistError);
    expect(failing.gists.size).toBe(1);
  });

  it('turns a dead sign-in into NO_GITHUB (the popup then offers Save as a file)', async () => {
    const { deps } = fakeGithub({ authDead: true });
    await expect(publishGist(deps, { name: 'Money', bytes: Buffer.from('x'), contentId: 'a' })).rejects.toMatchObject({ code: 'NO_GITHUB' });
  });

  it('puts no token in any error text, however GitHub or the transport failed', async () => {
    for (const opts of [{ authDead: true }, { offline: true }, { rate: true }, { failOnPatchNumber: 1 }]) {
      const { deps } = fakeGithub(opts);
      try { await publishGist(deps, { name: 'Money', bytes: bytesOf(10 * 1024 * 1024), contentId: 'a' }); } catch (e) {
        expect(String((e as Error).message)).not.toContain(SECRET);
        expect(JSON.stringify(e)).not.toContain(SECRET);
      }
    }
  });

  it('says rate limited, not "damaged", on a rate answer', async () => {
    const { deps } = fakeGithub({ rate: true });
    await expect(publishGist(deps, { name: 'M', bytes: Buffer.from('x'), contentId: 'a' })).rejects.toMatchObject({ code: 'RATE_LIMITED' });
  });
});

describe('gist carrier: read back', () => {
  it('returns identical bytes for a multi-chunk package, anonymously', async () => {
    const { deps, calls } = fakeGithub();
    const bytes = bytesOf(10 * 1024 * 1024);
    const p = await publishGist(deps, { name: 'Money', bytes, contentId: 'a' });
    const back = await readGistPackage(deps, p.gistId);
    expect(back.bytes.equals(bytes)).toBe(true);
    expect(calls.filter((c) => c.startsWith('GET')).every((c) => c.endsWith('(anon)'))).toBe(true);
  });

  it('says "try again" (not damaged) when the sharer updates in the middle of a read', async () => {
    const { deps } = fakeGithub({ mutateBetweenReads: true });
    const p = await publishGist(deps, { name: 'Money', bytes: Buffer.from('x'), contentId: 'a' });
    await expect(readGistPackage(deps, p.gistId)).rejects.toMatchObject({ code: 'REVISION_CHANGED' });
  });

  it('refuses a raw url on any other host', async () => {
    const { deps } = fakeGithub();
    const p = await publishGist(deps, { name: 'Money', bytes: Buffer.from('x'), contentId: 'a' });
    const inner = deps.client.api.bind(deps.client);
    (deps.client as any).api = async (...a: any[]) => { const r = await (inner as any)(...a); if (r.json?.files) for (const f of Object.values<any>(r.json.files)) f.raw_url = 'https://evil.example.com/x'; return r; };
    await expect(readGistPackage(deps, p.gistId)).rejects.toMatchObject({ code: 'LINK_BAD' });
  });

  it('answers LINK_GONE for a gist that was deleted, and LINK_BAD for a malformed id', async () => {
    const { deps } = fakeGithub();
    await expect(readGistPackage(deps, 'c'.repeat(32))).rejects.toMatchObject({ code: 'LINK_GONE' });
    await expect(readGistPackage(deps, '../etc')).rejects.toMatchObject({ code: 'LINK_BAD' });
  });

  it('refuses a gist whose chunks have a gap or that holds no page', async () => {
    const { deps, gists } = fakeGithub();
    const p = await publishGist(deps, { name: 'Money', bytes: bytesOf(10 * 1024 * 1024), contentId: 'a' });
    delete gists.get(p.gistId)!.files['package.000'];
    await expect(readGistPackage(deps, p.gistId)).rejects.toMatchObject({ code: 'LINK_BAD' });
  });

  it('deleting is the one call this file makes to remove a gist, and a missing gist counts as gone', async () => {
    const { deps, gists } = fakeGithub();
    const p = await publishGist(deps, { name: 'Money', bytes: Buffer.from('x'), contentId: 'a' });
    expect(await deleteGist(deps, p.gistId)).toBe(true);
    expect(gists.size).toBe(0);
    expect(await deleteGist(deps, p.gistId)).toBe(true);
  });
});
