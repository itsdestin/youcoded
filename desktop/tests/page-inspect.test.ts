// pages sharing task 8: inspect/validate for link, file token, bytes and listing, against fakes.
import { describe, it, expect } from 'vitest';
import crypto from 'node:crypto';
import { buildPackage } from '../src/main/pages/sharing/package-format';
import { publishGist } from '../src/main/pages/sharing/carrier-gist';
import {
  inspect, listingPackageUrl, LISTING_MAX_BYTES, parseGistLink, validateSource, makeRawFetcher, CapabilityStore, InspectError, type InspectDeps, type StagedInspection, type ListingRow,
} from '../src/main/pages/sharing/page-inspect';

const built = buildPackage({
  id: 'money-3f9a2c', name: 'Money', description: 'Budget', version: 3, minApp: '1.3.0',
  pageHtml: '<h1>x</h1>', pageJson: { name: 'Money', programFiles: ['run.mjs'], connections: [{ id: 'p', kind: 'program', file: 'run.mjs' }, { id: 'w', kind: 'public', address: 'api.example.com' }], suggestedAutomations: [{ name: 'Weekly', instruction: 'x', start: { kind: 'schedule' } }] },
  programs: { 'run.mjs': 'export {}' }, starterData: { a: [1] },
});
const GIST = 'a'.repeat(32);

function makeDeps(over: Partial<InspectDeps> & { gists?: Map<string, Buffer>; calls?: string[] } = {}): InspectDeps & { calls: string[] } {
  const calls = over.calls ?? [];
  const gists = over.gists ?? new Map([[GIST, built.bytes]]);
  const b64 = (id: string) => gists.get(id)?.toString('base64') ?? '';
  const deps: InspectDeps = {
    gist: {
      client: { api: async (m: string, path: string, _b: any, o: any) => {
        calls.push(`${m} ${path}${o?.anonymous ? ' anon' : ''}`);
        const id = /\/gists\/([0-9a-f]+)/.exec(path)![1];
        if (!gists.has(id)) return { status: 404, json: {} };
        return { status: 200, json: { owner: { login: 'sam' }, files: { 'package.000': { raw_url: `https://gist.githubusercontent.com/sam/${id}/raw/1/package.000` } }, history: [{ version: 'r1' }] } };
      } } as any,
      fetchRaw: async (url) => ({ status: 200, text: b64(/\/(\w{32})\//.exec(url)![1]) }),
    },
    fetchRaw: async () => ({ status: 200, bytes: built.bytes }),
    fileTokens: new CapabilityStore<Buffer>(60_000),
    inspections: new CapabilityStore<StagedInspection>(60_000),
    lookupListing: async () => null,
    findByPackageId: async () => null,
    appVersion: '1.3.2',
    ...over,
  };
  return Object.assign(deps, { calls });
}
const code = async (p: Promise<unknown>) => { try { await p; return 'ok'; } catch (e) { return e instanceof InspectError ? e.code : `other:${e}`; } };

describe('inspect: links', () => {
  it('accepts the two gist link shapes and nothing else', () => {
    expect(parseGistLink(`https://gist.github.com/sam/${GIST}`)).toEqual({ owner: 'sam', gistId: GIST });
    expect(parseGistLink(`https://api.github.com/gists/${GIST}`)).toEqual({ owner: null, gistId: GIST });
    for (const bad of [
      `http://gist.github.com/sam/${GIST}`, `https://gist.github.com.evil.com/sam/${GIST}`, `https://evil.com/gist.github.com/sam/${GIST}`,
      `https://gist.github.com/sam/${GIST}/raw`, `https://gist.github.com/sam/${GIST}?x=1`, `https://gist.github.com/sam/${GIST}#frag`,
      `https://gist.github.com/${'s'.repeat(40)}/${GIST}`, 'https://gist.github.com/sam/NOTHEX', 'javascript:alert(1)', 'file:///etc/passwd', '', `https://gist.github.com//${GIST}`,
      `https://user@gist.github.com/sam/${GIST}`, 'https://github.com/itsdestin/youcoded',
    ]) expect(() => parseGistLink(bad), bad).toThrow(InspectError);
    expect(() => parseGistLink(42)).toThrow(InspectError);
  });

  it('describes a page from a link: fetched anonymously, author from GitHub not the package, Not reviewed', async () => {
    const d = makeDeps();
    const r = await inspect(d, { link: `https://gist.github.com/sam/${GIST}` }, 'door1');
    expect(r).toMatchObject({ name: 'Money', version: 3, author: 'sam', notReviewed: true, packageId: 'money-3f9a2c', hasStarterData: true });
    expect(r.programs).toEqual([{ id: 'p', file: 'run.mjs' }]);
    expect(r.connects.map((c) => c.kind)).toEqual(['public']);
    expect(r.automations).toEqual([{ name: 'Weekly' }]);
    expect(d.calls.every((c) => c.endsWith('anon'))).toBe(true);
  });

  it('says LINK_GONE for a gist that no longer exists, without naming the sharer', async () => {
    const d = makeDeps({ gists: new Map() });
    const err: InspectError = await inspect(d, { link: `https://gist.github.com/sam/${GIST}` }, 'd').catch((e) => e);
    expect(err.code).toBe('LINK_GONE');
    expect(err.message).not.toContain('sam');
  });

  it('says LINK_BAD for a malformed link, and does not touch the network', async () => {
    const d = makeDeps();
    expect(await code(inspect(d, { link: 'https://example.com/x' }, 'd'))).toBe('LINK_BAD');
    expect(d.calls).toEqual([]);
  });

  it('says LINK_OFFLINE when GitHub cannot be reached', async () => {
    const d = makeDeps();
    (d.gist.client as any).api = async () => { throw new Error('ECONNRESET'); };
    expect(await code(inspect(d, { link: `https://gist.github.com/sam/${GIST}` }, 'd'))).toBe('LINK_OFFLINE');
  });
});

describe('inspect: requests never carry a path', () => {
  it('refuses a path, an extra key, no key, two keys and odd shapes', async () => {
    const d = makeDeps();
    for (const bad of [{ path: '/etc/passwd' }, { filePath: '/x' }, { link: 'x', path: '/etc/passwd' }, {}, { fileToken: 'a', link: 'b' }, null, 'str', [], { bytes: 'not bytes' }, { link: 5 }, { fileToken: '' }]) {
      expect(await code(inspect(d, bad, 'd')), JSON.stringify(bad)).toBe('BAD_REQUEST');
    }
    expect(() => validateSource({ path: '/x' })).toThrow(InspectError);
    expect(() => validateSource({ bytes: new Uint8Array(26 * 1024 * 1024) })).toThrow(InspectError);
  });
});

describe('inspect: file tokens and bytes', () => {
  it('reads a file by the token its own door was given, once', async () => {
    const d = makeDeps();
    const tok = d.fileTokens.issue('door1', built.bytes);
    expect((await inspect(d, { fileToken: tok }, 'door1')).author).toBeNull();
    expect(await code(inspect(d, { fileToken: tok }, 'door1'))).toBe('FILE_TOKEN_UNKNOWN');
  });

  it('refuses another door\'s token', async () => {
    const d = makeDeps();
    const tok = d.fileTokens.issue('door1', built.bytes);
    expect(await code(inspect(d, { fileToken: tok }, 'door2'))).toBe('FILE_TOKEN_UNKNOWN');
  });

  it('describes uploaded bytes (a phone)', async () => {
    expect((await inspect(makeDeps(), { bytes: built.bytes }, 'p')).name).toBe('Money');
  });

  it('says NOT_A_PAGE for bytes that are not a package, and NEEDS_NEWER_APP when minApp is above this app', async () => {
    expect(await code(inspect(makeDeps(), { bytes: Buffer.from('hello') }, 'p'))).toBe('NOT_A_PAGE');
    expect(await code(inspect(makeDeps({ appVersion: '1.2.0' }), { bytes: built.bytes }, 'p'))).toBe('NEEDS_NEWER_APP');
  });

  it('says TOO_BIG for a package past the caps', async () => {
    const { gzipSync } = await import('node:zlib');
    expect(await code(inspect(makeDeps(), { bytes: gzipSync(Buffer.alloc(30 * 1024 * 1024, 0x20)) }, 'p'))).toBe('TOO_BIG');
  });
});

describe('inspect: listings', () => {
  const row = (over: Partial<ListingRow> = {}): ListingRow => ({ id: 'money-3f9a2c', contentId: built.contentId, sourceCommit: 'c'.repeat(40), owner: 'sam', fileHashes: { 'package.page': crypto.createHash('sha256').update(built.bytes).digest('hex') }, ...over });

  it('installs from the pinned commit when the per-file hash and content id match; author is the verified owner', async () => {
    const urls: string[] = [];
    const d = makeDeps({ lookupListing: async () => row(), fetchRaw: async (u) => { urls.push(u); return { status: 200, bytes: built.bytes }; } });
    const r = await inspect(d, { listingId: 'money-3f9a2c' }, 'd');
    expect(r.author).toBe('sam');
    expect(urls[0]).toBe(`https://raw.githubusercontent.com/itsdestin/wecoded-marketplace/${'c'.repeat(40)}/pages/money-3f9a2c/package.page`);
  });

  it('refuses bytes whose file hash differs from the catalog row', async () => {
    const d = makeDeps({ lookupListing: async () => row({ fileHashes: { 'package.page': '0'.repeat(64) } }) });
    expect(await code(inspect(d, { listingId: 'money-3f9a2c' }, 'd'))).toBe('HASH_MISMATCH');
  });

  it('refuses a package whose content id differs from the catalog row\'s', async () => {
    const d = makeDeps({ lookupListing: async () => row({ contentId: 'sha256:' + '1'.repeat(64) }) });
    expect(await code(inspect(d, { listingId: 'money-3f9a2c' }, 'd'))).toBe('HASH_MISMATCH');
  });

  it('says LISTING_UNKNOWN / LINK_GONE for an unknown row or a removed file', async () => {
    expect(await code(inspect(makeDeps(), { listingId: 'nope-abcdef' }, 'd'))).toBe('LISTING_UNKNOWN');
    const d = makeDeps({ lookupListing: async () => row(), fetchRaw: async () => ({ status: 404, bytes: Buffer.alloc(0) }) });
    expect(await code(inspect(d, { listingId: 'money-3f9a2c' }, 'd'))).toBe('LINK_GONE');
  });
});

describe('inspect: a page already in the library (c-same)', () => {
  it('reports same-content, newer, older and different', async () => {
    const mk = (contentId: string, displayVersion?: number) => makeDeps({ findByPackageId: async () => ({ pageId: 'personal:money-3f9a2c', contentId, displayVersion }) });
    expect((await inspect(mk(built.contentId, 3), { bytes: built.bytes }, 'd')).existing?.relation).toBe('same-content');
    expect((await inspect(mk('sha256:x', 2), { bytes: built.bytes }, 'd')).existing?.relation).toBe('newer');
    expect((await inspect(mk('sha256:x', 5), { bytes: built.bytes }, 'd')).existing?.relation).toBe('older');
    expect((await inspect(mk('sha256:x'), { bytes: built.bytes }, 'd')).existing?.relation).toBe('different');
  });
});

describe('inspect: raw fetcher and capability store', () => {
  it('fetches only allowed https hosts with redirects refused', async () => {
    const seen: any[] = [];
    const f = makeRawFetcher((async (u: any, o: any) => { seen.push([u, o.redirect]); return new Response('hi'); }) as any, ['gist.githubusercontent.com']);
    expect((await f('https://gist.githubusercontent.com/a/b')).text).toBe('hi');
    expect(seen[0][1]).toBe('error');
    await expect(f('https://evil.example.com/x')).rejects.toThrow();
    await expect(f('http://gist.githubusercontent.com/x')).rejects.toThrow();
  });

  it('stops reading a response that passes the size cap', async () => {
    const f = makeRawFetcher((async () => new Response('x'.repeat(5000))) as any, ['h.com'], 1000);
    await expect(f('https://h.com/x')).rejects.toThrow(/too large/);
  });

  it('expires capabilities, keeps them per door, and evicts the oldest past its cap', () => {
    let t = 0;
    const s = new CapabilityStore<string>(1000, () => t, 2);
    const a = s.issue('d1', 'A'); t += 1; const b = s.issue('d1', 'B'); t += 1; const c = s.issue('d1', 'C');
    expect(s.get(a, 'd1')).toBeNull(); expect(s.get(b, 'd1')).toBe('B'); expect(s.get(c, 'd2')).toBeNull();
    t += 5000; expect(s.get(b, 'd1')).toBeNull();
  });

  it('inspect + a gist published by our own carrier round-trips (end to end with the real chunker)', async () => {
    const stored = new Map<string, string>();
    const client = { api: async (m: string, p: string, body?: any) => {
      for (const [n, f] of Object.entries<any>(body?.files ?? {})) stored.set(n, f.content);
      if (m !== 'GET') return m === 'POST' ? { status: 201, json: { id: GIST, owner: { login: 'sam' } } } : { status: 200, json: {} };
      const files: Record<string, any> = {};
      for (const n of stored.keys()) files[n] = { raw_url: `https://gist.githubusercontent.com/sam/${GIST}/raw/1/${n}` };
      return { status: 200, json: { owner: { login: 'sam' }, files, history: [{ version: 'r' }] } };
    } };
    const gist = { client: client as any, fetchRaw: async (url: string) => ({ status: 200, text: stored.get(url.split('/').pop()!)! }) };
    await publishGist(gist, { name: 'Money', bytes: built.bytes, contentId: built.contentId });
    const r = await inspect(makeDeps({ gist }), { link: `https://gist.github.com/sam/${GIST}` }, 'd');
    expect(r.contentId).toBe(built.contentId);
  });
});

describe('inspect: a gist whose manifest content id disagrees with its package (review 1 #7)', () => {
  it('reads once more, and refuses as not-a-page when it still disagrees', async () => {
    const d = makeDeps();
    let gets = 0;
    const inner = d.gist.client.api.bind(d.gist.client);
    (d.gist as any).fetchRaw = async (url: string) => {
      if (url.endsWith('manifest.json')) { gets++; return { status: 200, text: JSON.stringify({ v: 1, contentId: 'sha256:lie', chunks: ['package.aaaaaaaaaaaa.000'] }) }; }
      return { status: 200, text: built.bytes.toString('base64') };
    };
    (d.gist.client as any).api = async (...a: any[]) => {
      const r = await (inner as any)(...a);
      if (r.json?.files) r.json.files = { 'manifest.json': { raw_url: 'https://gist.githubusercontent.com/sam/x/raw/1/manifest.json' }, 'package.aaaaaaaaaaaa.000': { raw_url: 'https://gist.githubusercontent.com/sam/x/raw/1/package.aaaaaaaaaaaa.000' } };
      return r;
    };
    const err: InspectError = await inspect(d, { link: `https://gist.github.com/sam/${GIST}` }, 'd').catch((e) => e);
    expect(err.code).toBe('NOT_A_PAGE');
    expect(gets).toBe(2);
  });
});

describe('inspect: listing URL parts and size (review 1 #10)', () => {
  const row = (over: Partial<ListingRow> = {}): ListingRow => ({ id: 'money-3f9a2c', contentId: built.contentId, sourceCommit: 'c'.repeat(40), owner: 'sam', fileHashes: { 'package.page': crypto.createHash('sha256').update(built.bytes).digest('hex') }, ...over });
  it('refuses a row whose id or commit is not the expected shape, and never makes a request for it', async () => {
    for (const bad of [
      { id: '../../../other/repo/x/pages/y' }, { id: 'money-3f9a2c/../../x' }, { id: 'Money-3f9a2c' }, { id: 'money' },
      { sourceCommit: 'master' }, { sourceCommit: 'c'.repeat(39) }, { sourceCommit: '../../x/' + 'c'.repeat(30) }, { sourceCommit: 'C'.repeat(40) },
    ]) {
      const urls: string[] = [];
      const d = makeDeps({ lookupListing: async () => row(bad), fetchRaw: async (u) => { urls.push(u); return { status: 200, bytes: built.bytes }; } });
      expect(await code(inspect(d, { listingId: 'money-3f9a2c' }, 'd')), JSON.stringify(bad)).toBe('LISTING_UNKNOWN');
      expect(urls).toEqual([]);
    }
    expect(() => listingPackageUrl({ id: 'money-3f9a2c', sourceCommit: 'c'.repeat(40) })).not.toThrow();
  });
  it('asks the fetcher for the larger listing cap', async () => {
    let seen: number | undefined;
    const d = makeDeps({ lookupListing: async () => row(), fetchRaw: async (_u, o) => { seen = o?.maxBytes; return { status: 200, bytes: built.bytes }; } });
    await inspect(d, { listingId: 'money-3f9a2c' }, 'd');
    expect(seen).toBe(LISTING_MAX_BYTES);
  });
  it('a 20 MB listing goes through the real fetcher, and a body over the cap says TOO_BIG (not "could not be reached")', async () => {
    const big = Buffer.alloc(20 * 1024 * 1024, 7);
    const ok = makeRawFetcher((async () => new Response(big)) as any, ['raw.githubusercontent.com']);
    expect((await ok('https://raw.githubusercontent.com/x', { maxBytes: LISTING_MAX_BYTES })).bytes.length).toBe(big.length);
    // the default 9 MB cap is what used to refuse it
    await expect(ok('https://raw.githubusercontent.com/x')).rejects.toThrow(/too large/);
    const tooBig = makeRawFetcher((async () => new Response(Buffer.alloc(LISTING_MAX_BYTES + 10, 1))) as any, ['raw.githubusercontent.com']);
    const d = makeDeps({ lookupListing: async () => row(), fetchRaw: (u, o) => tooBig(u, o) });
    expect(await code(inspect(d, { listingId: 'money-3f9a2c' }, 'd'))).toBe('TOO_BIG');
  });
  it('the fetcher refuses a declared length over the cap before reading the body', async () => {
    let read = false;
    const f = makeRawFetcher((async () => { const r = new Response('x'); Object.defineProperty(r.headers, 'get', { value: () => '999999999' }); const orig = r.body!.getReader.bind(r.body); (r.body as any).getReader = () => { read = true; return orig(); }; return r; }) as any, ['h.com'], 1000);
    await expect(f('https://h.com/x')).rejects.toThrow(/too large/);
    expect(read).toBe(false);
  });
});
