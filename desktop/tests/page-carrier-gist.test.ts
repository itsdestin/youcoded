// pages sharing task 6: the private-link carrier, against a fake GitHub (no network, no real gist).
import { describe, it, expect, vi } from 'vitest';
import { revisionMarker, MAX_CHUNKS, publishGist, readGistPackage, deleteGist, chunkPackage, GistError, CHUNK_BYTES, type GistDeps } from '../src/main/pages/sharing/carrier-gist';
import { GITHUB_AUTH_ERROR_CODE } from '../src/main/github-client';

const SECRET = 'ghp_TOPSECRETTOKEN0123456789abcdef';

/** A tiny fake of the gist API: stores files, bumps a revision on every change. */
function fakeGithub(opts: { failOnPatchNumber?: number; authDead?: boolean; rate?: boolean; offline?: boolean; mutateBetweenReads?: boolean; mutateEveryRead?: boolean } = {}) {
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
        if ((opts.mutateBetweenReads && reads === 2) || (opts.mutateEveryRead && reads % 2 === 0)) g.rev++;
        const files: Record<string, any> = {};
        for (const n of Object.keys(g.files)) files[n] = { raw_url: `https://gist.githubusercontent.com/sam/${m![1]}/raw/${g.rev}/${n}`, size: g.files[n].length };
        return { status: 200, json: { id: m![1], owner: { login: 'sam' }, files, history: [{ version: `rev${g.rev}` }] } };
      }
      return { status: 400, json: {} };
    },
  };
  const deps: GistDeps = {
    client: client as any,
    fetchRaw: async (url) => {
      const m = /raw\/\d+\/([^/]+)$/.exec(url)!;
      return { status: 200, text: [...gists.values()][0].files[m[1]] };
    },
  };
  return { deps, gists, calls };
}
const bytesOf = (n: number) => Buffer.from(Array.from({ length: n }, (_, i) => (i * 31) & 255));

describe('gist carrier: chunking', () => {
  it('makes one chunk for a small package and files named in order', () => {
    expect(chunkPackage(Buffer.from('hi'), 'sha256:a').map((c) => c.name)).toEqual([`package.${revisionMarker('sha256:a')}.000`]);
  });
  it('splits base64 at 8 MiB, so a 20 MB package becomes four files, each within the 10 MB raw limit', () => {
    const c = chunkPackage(bytesOf(20 * 1024 * 1024), 'sha256:a');
    expect(c.map((x) => x.name)).toEqual([0, 1, 2, 3].map((i) => `package.${revisionMarker('sha256:a')}.00${i}`));
    expect(Math.max(...c.map((x) => x.content.length))).toBeLessThanOrEqual(CHUNK_BYTES);
  });
});

// WHY small: these tests only need a package of more than one chunk. Ten megabytes each made this file take
// about 8 s alone and time out in a loaded full run; 20 KB in 16 KB chunks is two chunks, the same shape.
const SMALL_MULTI = 20_000;
const SMALL_CHUNK = 16_000;

describe('gist carrier: publish', () => {
  it('creates a secret gist, adds the rest of the chunks, and gives the gist page URL', async () => {
    const { deps, gists, calls } = fakeGithub();
    const bytes = bytesOf(SMALL_MULTI);
    const r = await publishGist(deps, { name: 'Money', bytes, contentId: 'sha256:a', chunkBytes: SMALL_CHUNK });
    expect(r.url).toBe(`https://gist.github.com/sam/${'a'.repeat(32)}`);
    expect(Object.keys([...gists.values()][0].files).sort()).toEqual(['manifest.json', `package.${revisionMarker('sha256:a')}.000`, `package.${revisionMarker('sha256:a')}.001`].sort());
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
    const first = await publishGist(deps, { name: 'Money', bytes: bytesOf(SMALL_MULTI), contentId: 'sha256:a', chunkBytes: SMALL_CHUNK });
    const second = await publishGist(deps, { name: 'Money', bytes: Buffer.from('small'), contentId: 'sha256:b', existing: { gistId: first.gistId, lastContentId: 'sha256:a', owner: 'sam' } });
    expect(second.gistId).toBe(first.gistId);
    expect(gists.size).toBe(1);
    // the stale second chunk is gone
    expect(Object.keys([...gists.values()][0].files).sort()).toEqual(['manifest.json', `package.${revisionMarker('sha256:b')}.000`]);
  });

  it('writes nothing when the content is the same', async () => {
    const { deps, calls } = fakeGithub();
    const first = await publishGist(deps, { name: 'Money', bytes: Buffer.from('x'), contentId: 'sha256:a' });
    calls.length = 0;
    const r = await publishGist(deps, { name: 'Money', bytes: Buffer.from('x'), contentId: 'sha256:a', existing: { gistId: first.gistId, lastContentId: 'sha256:a', owner: 'sam' } });
    expect(r).toMatchObject({ updated: false, gistId: first.gistId });
    expect(calls).toEqual([`GET /gists/${first.gistId}`]);
  });

  it('the same content again gets a new link if the old one was deleted on GitHub, and keeps it if GitHub cannot be asked', async () => {
    const { deps, gists, calls } = fakeGithub();
    const existing = { gistId: 'b'.repeat(32), lastContentId: 'sha256:a', owner: 'sam' };
    const input = { name: 'Money', bytes: Buffer.from('x'), contentId: 'sha256:a', existing };
    const offline = { ...deps, client: { api: async () => { throw new Error('offline'); } } as any };
    expect((await publishGist(offline, input)).gistId).toBe(existing.gistId);
    const r = await publishGist(deps, input);
    expect(r.updated).toBe(true);
    expect(r.gistId).not.toBe(existing.gistId);
    expect(gists.size).toBe(1);
    expect(calls).toContain('POST /gists');
  });

  it('deletes the new gist when a later chunk fails to upload', async () => {
    const { deps, gists } = fakeGithub({ failOnPatchNumber: 1 });
    await expect(publishGist(deps, { name: 'Money', bytes: bytesOf(SMALL_MULTI), contentId: 'sha256:a', chunkBytes: SMALL_CHUNK })).rejects.toMatchObject({ code: 'PUBLISH_FAILED' });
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
      try { await publishGist(deps, { name: 'Money', bytes: bytesOf(SMALL_MULTI), contentId: 'a', chunkBytes: SMALL_CHUNK }); } catch (e) {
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
    const bytes = bytesOf(SMALL_MULTI);
    const p = await publishGist(deps, { name: 'Money', bytes, contentId: 'a', chunkBytes: SMALL_CHUNK });
    const back = await readGistPackage(deps, p.gistId);
    expect(back.bytes.equals(bytes)).toBe(true);
    expect(calls.filter((c) => c.startsWith('GET')).every((c) => c.endsWith('(anon)'))).toBe(true);
  });

  it('says "try again" (not damaged) when the sharer keeps updating during the read, after one automatic retry', async () => {
    const { deps } = fakeGithub({ mutateEveryRead: true });
    const p = await publishGist(deps, { name: 'Money', bytes: Buffer.from('x'), contentId: 'a' });
    await expect(readGistPackage(deps, p.gistId)).rejects.toMatchObject({ code: 'REVISION_CHANGED' });
  });
  it('retries once on its own when the sharer updated in the middle of a read (review 1 #7)', async () => {
    const { deps } = fakeGithub({ mutateBetweenReads: true });
    const p = await publishGist(deps, { name: 'Money', bytes: Buffer.from('x'), contentId: 'a' });
    expect((await readGistPackage(deps, p.gistId)).bytes.toString()).toBe('x');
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
    const p = await publishGist(deps, { name: 'Money', bytes: bytesOf(SMALL_MULTI), contentId: 'a', chunkBytes: SMALL_CHUNK });
    delete gists.get(p.gistId)!.files[`package.${revisionMarker('a')}.000`];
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

// Review 1 finding 1: a stranger's gist must not make the app download gigabytes.
describe('gist carrier: size caps on a stranger\'s gist (review 1 #1)', () => {
  const gistListing = (files: Record<string, any>) => ({ status: 200, json: { owner: { login: 'x' }, history: [{ version: 'r' }], files } });
  const rawUrl = (n: string) => `https://gist.githubusercontent.com/x/${'a'.repeat(32)}/raw/1/${n}`;
  it('refuses a 300-file listing before fetching ANY chunk', async () => {
    const files: Record<string, any> = {};
    for (let i = 0; i < 300; i++) { const n = `package.${String(i).padStart(3, '0')}`; files[n] = { raw_url: rawUrl(n), size: 9 * 1024 * 1024 }; }
    let fetched = 0;
    const deps: GistDeps = { client: { api: async () => gistListing(files) } as any, fetchRaw: async () => { fetched++; return { status: 200, text: '' }; } };
    await expect(readGistPackage(deps, 'a'.repeat(32))).rejects.toMatchObject({ code: 'LINK_BAD' });
    expect(fetched).toBe(0);
  });
  it('refuses a listing of MAX_CHUNKS + 1 files, accepts MAX_CHUNKS', async () => {
    const mk = (n: number) => { const f: Record<string, any> = {}; for (let i = 0; i < n; i++) { const k = `package.${String(i).padStart(3, '0')}`; f[k] = { raw_url: rawUrl(k), size: 4 }; } return f; };
    let fetched = 0;
    const raw = async () => { fetched++; return { status: 200, text: 'AAAA' }; };
    await expect(readGistPackage({ client: { api: async () => gistListing(mk(MAX_CHUNKS + 1)) } as any, fetchRaw: raw }, 'a'.repeat(32))).rejects.toMatchObject({ code: 'LINK_BAD' });
    expect(fetched).toBe(0);
    await expect(readGistPackage({ client: { api: async () => gistListing(mk(MAX_CHUNKS)) } as any, fetchRaw: raw }, 'a'.repeat(32))).resolves.toBeTruthy();
  });
  it('refuses when the declared sizes already add up past the total, with no fetch', async () => {
    const files: Record<string, any> = {};
    for (let i = 0; i < 5; i++) { const n = `package.${String(i).padStart(3, '0')}`; files[n] = { raw_url: rawUrl(n), size: 9 * 1024 * 1024 }; }
    let fetched = 0;
    await expect(readGistPackage({ client: { api: async () => gistListing(files) } as any, fetchRaw: async () => { fetched++; return { status: 200, text: '' }; } }, 'a'.repeat(32))).rejects.toMatchObject({ code: 'LINK_BAD' });
    expect(fetched).toBe(0);
  });
  it('stops at the cap when a chunk LIES about its size (small declared size, huge body): the fetcher is given the cap', async () => {
    const files = { 'package.000': { raw_url: rawUrl('package.000'), size: 10 } };
    const seen: Array<number | undefined> = [];
    // a fetcher that behaves like makeRawFetcher: throws when the body passes maxBytes
    const raw = async (_u: string, o?: { maxBytes?: number }) => { seen.push(o?.maxBytes); throw new Error('response too large'); };
    await expect(readGistPackage({ client: { api: async () => gistListing(files) } as any, fetchRaw: raw }, 'a'.repeat(32))).rejects.toMatchObject({ code: 'LINK_BAD' });
    expect(seen).toEqual([CHUNK_BYTES]);
  });
  it('refuses a body bigger than the cap even if the fetcher did not stop it, and a running total over the cap', async () => {
    const files = { 'package.000': { raw_url: rawUrl('package.000'), size: 10 } };
    await expect(readGistPackage({ client: { api: async () => gistListing(files) } as any, fetchRaw: async () => ({ status: 200, text: 'A'.repeat(CHUNK_BYTES + 1) }) }, 'a'.repeat(32))).rejects.toMatchObject({ code: 'LINK_BAD' });
  });
});

// Review 1 finding 7: an update is atomic from a reader's point of view.
describe('gist carrier: atomic update (review 1 #7)', () => {
  it('a reader at EVERY step of an update sees the whole old page or the whole new page, never a mix', async () => {
    const f = fakeGithub();
    const oldBytes = bytesOf(40_000); // 4 chunks of 16 KB of base64
    const newBytes = Buffer.from(bytesOf(20_000).map((b) => (b + 1) & 255)); // 2 chunks
    const p = await publishGist(f.deps, { name: 'Money', bytes: oldBytes, contentId: 'sha256:old', chunkBytes: 16_000 });
    const seen: Buffer[] = [];
    const inner = f.deps.client.api.bind(f.deps.client);
    (f.deps.client as any).api = async (m: string, path: string, b: any, o: any) => {
      const r = await (inner as any)(m, path, b, o);
      if (m === 'PATCH') seen.push((await readGistPackage(f.deps, p.gistId)).bytes);
      return r;
    };
    await publishGist(f.deps, { name: 'Money', bytes: newBytes, contentId: 'sha256:new', chunkBytes: 16_000, existing: { gistId: p.gistId, lastContentId: 'sha256:old', owner: 'sam' } });
    expect(seen.length).toBeGreaterThanOrEqual(3);
    for (const b of seen) expect(b.equals(oldBytes) || b.equals(newBytes)).toBe(true);
    expect((await readGistPackage(f.deps, p.gistId)).bytes.equals(newBytes)).toBe(true);
    // the swap and the removal of every old chunk is ONE request
    expect(Object.keys([...f.gists.values()][0].files).sort()).toEqual(['manifest.json', ...[0, 1].map((i) => `package.${revisionMarker('sha256:new')}.00${i}`)]);
  });
  it('a failure part way through an update leaves readers on the complete old page', async () => {
    const f = fakeGithub();
    const oldBytes = bytesOf(20_000);
    const p = await publishGist(f.deps, { name: 'Money', bytes: oldBytes, contentId: 'sha256:old', chunkBytes: 16_000 });
    // fail the second PATCH of the update (new chunk 001)
    let n = 0;
    const inner = f.deps.client.api.bind(f.deps.client);
    (f.deps.client as any).api = async (m: string, path: string, b: any, o: any) => (m === 'PATCH' && ++n === 2 ? { status: 500, json: {} } : (inner as any)(m, path, b, o));
    await expect(publishGist(f.deps, { name: 'Money', bytes: bytesOf(20_000).map((b) => (b + 7) & 255) as any, contentId: 'sha256:new', chunkBytes: 16_000, existing: { gistId: p.gistId, lastContentId: 'sha256:old', owner: 'sam' } })).rejects.toBeInstanceOf(GistError);
    expect((await readGistPackage(f.deps, p.gistId)).bytes.equals(oldBytes)).toBe(true);
  });
  it('hands the manifest content id back to the caller', async () => {
    const f = fakeGithub();
    const p = await publishGist(f.deps, { name: 'Money', bytes: Buffer.from('x'), contentId: 'sha256:abc' });
    expect((await readGistPackage(f.deps, p.gistId)).contentId).toBe('sha256:abc');
  });
  it('refuses a manifest that names a file the gist does not have or a bad chunk name', async () => {
    const f = fakeGithub();
    const p = await publishGist(f.deps, { name: 'Money', bytes: Buffer.from('x'), contentId: 'sha256:abc' });
    const g = [...f.gists.values()][0];
    g.files['manifest.json'] = JSON.stringify({ v: 1, contentId: 'sha256:abc', chunks: ['package.aaaaaaaaaaaa.000'] });
    await expect(readGistPackage(f.deps, p.gistId)).rejects.toMatchObject({ code: 'LINK_BAD' });
    g.files['manifest.json'] = JSON.stringify({ v: 1, contentId: 'sha256:abc', chunks: ['../../x'] });
    await expect(readGistPackage(f.deps, p.gistId)).rejects.toMatchObject({ code: 'LINK_BAD' });
  });
});

describe('reading a stranger\'s gist listing is size-capped', () => {
  it('uses the capped reader when one is given, and a listing over the cap is refused as not a page', async () => {
    const api = vi.fn();
    const big = { client: { api } as never, fetchRaw: vi.fn(), readListing: async () => { throw new Error('response too large'); } };
    await expect(readGistPackage(big, 'a'.repeat(32))).rejects.toMatchObject({ code: 'LINK_BAD' });
    expect(api).not.toHaveBeenCalled();
  });
  it('the real reader refuses a response whose declared length is over the cap, before reading it', async () => {
    const { makeListingReader, GIST_LISTING_MAX_BYTES } = await import('../src/main/pages/sharing/update-sources');
    const fetchFn = (async () => new Response('{}', { status: 200, headers: { 'content-length': String(GIST_LISTING_MAX_BYTES + 1) } })) as unknown as typeof fetch;
    await expect(makeListingReader(fetchFn)('a'.repeat(32))).rejects.toThrow(/too large/);
  });
});

describe('gist carrier: too many requests', () => {
  it('GitHub\'s 429 is told as a limit, not as a refusal', async () => {
    const client = { api: async () => ({ status: 429, json: {} }) };
    await expect(publishGist({ client: client as any, fetchRaw: async () => ({ status: 404, text: '' }) }, { name: 'x', bytes: new Uint8Array([1]), contentId: 'sha256:x' }))
      .rejects.toMatchObject({ code: 'RATE_LIMITED' });
  });
});
