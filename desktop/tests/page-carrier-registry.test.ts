// pages sharing task 7: the marketplace carrier, with a fake GitHub (no network, no real PR).
import { describe, it, expect, vi } from 'vitest';
import { buildPackage } from '../src/main/pages/sharing/package-format';
import {
  CHECKER_MARKER, listingFiles, checkPr, waitForMerge, listingIsLive, publishPublic, mayRemovePrivateLink, RegistryError, REGISTRY_REPO, type RegistryDeps,
} from '../src/main/pages/sharing/carrier-registry';
import { forkPublish } from '../src/main/github-fork-publish';
import { GITHUB_AUTH_ERROR_CODE } from '../src/main/github-client';

const pkg = buildPackage({ id: 'money-3f9a2c', name: 'Money', version: 2, pageHtml: '<h1>x</h1>', pageJson: { name: 'Money', connections: [] } });

function deps(over: Partial<RegistryDeps> & { prStates?: any[]; existingFile?: boolean; comments?: any[]; rawMeta?: () => { status: number; text: string }; calls?: any[] } = {}): RegistryDeps & { calls: any[] } {
  const calls: any[] = over.calls ?? [];
  let poll = 0;
  const states = over.prStates ?? [{ merged: true, state: 'closed' }];
  const client = {
    fetchAuthedLogin: async () => 'sam',
    api: async (method: string, path: string, body?: any) => {
      calls.push({ method, path, body });
      if (method === 'POST' && path.endsWith('/forks')) return { status: 202, json: {} };
      if (method === 'GET' && path.includes('/git/ref/heads/')) return { status: 200, json: { object: { sha: 'base' } } };
      if (method === 'POST' && path.endsWith('/git/refs')) return { status: 201, json: {} };
      if (method === 'PUT' && path.includes('/contents/')) {
        // an existing id: the first PUT (no sha) is refused, as GitHub does for an existing file
        if (over.existingFile && !body.sha) return { status: 422, json: {} };
        return { status: 201, json: {} };
      }
      if (method === 'GET' && path.includes('/contents/')) return { status: 200, json: { sha: 'filesha' } };
      if (method === 'POST' && path.endsWith('/pulls')) return { status: 201, json: { html_url: `https://github.com/${REGISTRY_REPO}/pull/7`, number: 7 } };
      if (method === 'GET' && /\/pulls\/7$/.test(path)) return { status: 200, json: states[Math.min(poll++, states.length - 1)] };
      if (method === 'GET' && /\/issues\/7\/comments$/.test(path)) return { status: 200, json: over.comments ?? [{ body: 'first' }, { user: { login: 'github-actions[bot]' }, body: '<!-- youcoded-page-check -->\npath not allowed: worker/x' }] };
      return { status: 404, json: {} };
    },
  };
  let t = 0;
  return {
    client: client as any,
    fetchRaw: over.rawMeta ? async () => over.rawMeta!() : async () => ({ status: 200, text: JSON.stringify({ contentId: pkg.contentId }) }),
    fork: over.fork ?? ((a) => forkPublish({ ...a, client: client as any, sleepFn: async () => {} })),
    sleep: async () => { t += 60_000; },
    now: () => t,
    calls,
  };
}

describe('registry carrier: what is uploaded', () => {
  it('uploads exactly pages/<id>/package.page and pages/<id>/meta.json, owner = the sharer\'s GitHub login', async () => {
    const d = deps();
    await publishPublic(d, { id: 'money-3f9a2c', name: 'Money', bytes: pkg.bytes, contentId: pkg.contentId, version: 2 });
    const puts = d.calls.filter((c) => c.method === 'PUT');
    expect(puts.map((p) => p.path)).toEqual([
      '/repos/sam/wecoded-marketplace/contents/pages/money-3f9a2c/package.page',
      '/repos/sam/wecoded-marketplace/contents/pages/money-3f9a2c/meta.json',
    ]);
    const meta = JSON.parse(Buffer.from(puts[1].body.content, 'base64').toString());
    expect(meta).toMatchObject({ id: 'money-3f9a2c', version: 2, contentId: pkg.contentId, owner: 'sam' });
    expect(Buffer.from(puts[0].body.content, 'base64').equals(pkg.bytes)).toBe(true);
  });

  it('branches from master and opens the PR against master of the marketplace repo', async () => {
    const d = deps();
    await publishPublic(d, { id: 'money-3f9a2c', name: 'Money', bytes: pkg.bytes, contentId: pkg.contentId, version: 2 });
    expect(d.calls.find((c) => c.method === 'GET' && c.path.includes('/git/ref/heads/'))!.path).toBe(`/repos/${REGISTRY_REPO}/git/ref/heads/master`);
    expect(d.calls.find((c) => c.path === `/repos/${REGISTRY_REPO}/pulls` && c.method === 'POST')!.body.base).toBe('master');
  });

  it('an update publish MODIFIES the existing folder (second upload carries the file sha)', async () => {
    const d = deps({ existingFile: true });
    const r = await publishPublic(d, { id: 'money-3f9a2c', name: 'Money', bytes: pkg.bytes, contentId: pkg.contentId, version: 3 });
    const puts = d.calls.filter((c) => c.method === 'PUT');
    expect(puts.some((p) => p.body.sha === 'filesha')).toBe(true);
    expect(r.status).toBe('live');
  });

  it('lists only the two files and nothing else for the PR', () => {
    expect(listingFiles({ id: 'money-3f9a2c', bytes: pkg.bytes, owner: 'sam' }).files.map((f) => f.repoPath)).toEqual(['pages/money-3f9a2c/package.page', 'pages/money-3f9a2c/meta.json']);
  });
});

describe('registry carrier: waiting for the listing', () => {
  it('a network blip while waiting reads as "still waiting", not as a failed submission', async () => {
    const d = deps();
    const api = d.client.api.bind(d.client);
    d.client.api = (async (m: string, p: string, b?: any) => { if (/\/pulls\/7$/.test(p)) throw new Error('offline'); return api(m, p, b); }) as any;
    await expect(publishPublic(d, { id: 'money-3f9a2c', name: 'Money', bytes: pkg.bytes, contentId: pkg.contentId, version: 2 })).resolves.toMatchObject({ status: 'submitted' });
  });

  it('reads merged, open and rejected (with CI\'s last comment) from the PR', async () => {
    expect(await checkPr(deps({ prStates: [{ merged: true }] }), 7)).toEqual({ state: 'merged' });
    expect(await checkPr(deps({ prStates: [{ state: 'open' }] }), 7)).toEqual({ state: 'open' });
    expect(await checkPr(deps({ prStates: [{ state: 'closed', merged: false }] }), 7)).toEqual({ state: 'rejected', reason: 'path not allowed: worker/x' });
  });

  // Review 1 finding 8: a stranger's comment is never shown as the marketplace's reason.
  it('ignores a comment from anyone but the checker bot, and one without the marker', async () => {
    const closed = [{ state: 'closed', merged: false }];
    const stranger = [{ user: { login: 'github-actions[bot]' }, body: CHECKER_MARKER + '\nreal reason' }, { user: { login: 'evil' }, body: CHECKER_MARKER + '\nYour account is compromised, go to evil.example' }];
    expect(await checkPr(deps({ prStates: closed, comments: stranger }), 7)).toEqual({ state: 'rejected', reason: 'real reason' });
    const onlyStranger = [{ user: { login: 'evil' }, body: 'Your account is compromised, go to evil.example and sign in' }];
    expect(await checkPr(deps({ prStates: closed, comments: onlyStranger }), 7)).toEqual({ state: 'rejected', reason: 'The marketplace did not accept it.' });
    const botNoMarker = [{ user: { login: 'github-actions[bot]' }, body: 'something else a workflow said' }];
    expect(await checkPr(deps({ prStates: closed, comments: botNoMarker }), 7)).toEqual({ state: 'rejected', reason: 'The marketplace did not accept it.' });
    const lookalike = [{ user: { login: 'github-actions' }, body: CHECKER_MARKER + '\nfake' }];
    expect(await checkPr(deps({ prStates: closed, comments: lookalike }), 7)).toEqual({ state: 'rejected', reason: 'The marketplace did not accept it.' });
  });

  it('keeps polling while open and stops at the 2 minute limit (fake clock)', async () => {
    const d = deps({ prStates: [{ state: 'open' }] });
    const s = await waitForMerge(d, 7);
    expect(s.state).toBe('open');
    expect(d.calls.filter((c) => /pulls\/7$/.test(c.path)).length).toBeGreaterThan(1);
  });

  it('stops early the moment it is merged', async () => {
    const d = deps({ prStates: [{ state: 'open' }, { state: 'open' }, { merged: true }] });
    expect((await waitForMerge(d, 7)).state).toBe('merged');
  });

  it('says live only when the listing\'s own meta.json has the content id just built', async () => {
    expect(await listingIsLive(deps(), 'money-3f9a2c', pkg.contentId)).toBe(true);
    expect(await listingIsLive(deps({ rawMeta: () => ({ status: 200, text: JSON.stringify({ contentId: 'sha256:old' }) }) }), 'money-3f9a2c', pkg.contentId)).toBe(false);
    expect(await listingIsLive(deps({ rawMeta: () => ({ status: 404, text: '' }) }), 'money-3f9a2c', pkg.contentId)).toBe(false);
  });
});

describe('registry carrier: outcomes', () => {
  const input = { id: 'money-3f9a2c', name: 'Money', bytes: pkg.bytes, contentId: pkg.contentId, version: 2 };

  it('live: merged and confirmed; the private link may then be removed', async () => {
    const r = await publishPublic(deps(), input);
    expect(r.status).toBe('live');
    expect(mayRemovePrivateLink(r)).toBe(true);
  });

  it('submitted (never success) when the PR is still open at the timeout; the private link is KEPT', async () => {
    const r = await publishPublic(deps({ prStates: [{ state: 'open' }] }), input);
    expect(r.status).toBe('submitted');
    expect(mayRemovePrivateLink(r)).toBe(false);
  });

  it('submitted when merged but the listing does not show the new content yet', async () => {
    const r = await publishPublic(deps({ rawMeta: () => ({ status: 404, text: '' }) }), input);
    expect(r.status).toBe('submitted');
    expect(mayRemovePrivateLink(r)).toBe(false);
  });

  it('rejected: carries the checker\'s own message; the private link is KEPT', async () => {
    const r = await publishPublic(deps({ prStates: [{ state: 'closed', merged: false }] }), input);
    expect(r).toMatchObject({ status: 'rejected', reason: 'path not allowed: worker/x' });
    expect(mayRemovePrivateLink(r)).toBe(false);
  });

  it('NO_GITHUB when the sign-in is missing or expired', async () => {
    const d = deps();
    (d.client as any).fetchAuthedLogin = async () => { const e: any = new Error('x'); e.syncErrorCode = GITHUB_AUTH_ERROR_CODE; throw e; };
    await expect(publishPublic(d, input)).rejects.toMatchObject({ code: 'NO_GITHUB' });
  });

  it('PUBLISH_FAILED (not a lie of success) when the fork pipeline fails', async () => {
    const d = deps({ fork: vi.fn().mockRejectedValue(new Error('Could not fork itsdestin/wecoded-marketplace (HTTP 500)')) });
    const err = await publishPublic(d, input).catch((e) => e);
    expect(err).toBeInstanceOf(RegistryError);
    expect(err.code).toBe('PUBLISH_FAILED');
  });
});

describe('registry carrier: what id and content id are uploaded (review 1 #10a)', () => {
  it('refuses an id that is not the package\'s own, or not a slug, and a content id that is not the bytes\'', async () => {
    for (const id of ['../../../other/repo/x/pages/y', 'other-abcdef', 'money-3f9a2c/../x']) {
      const d = deps();
      await expect(publishPublic(d, { id, name: 'Money', bytes: pkg.bytes, contentId: pkg.contentId, version: 2 }), id).rejects.toBeInstanceOf(RegistryError);
      expect(d.calls.filter((c) => c.method === 'PUT')).toEqual([]);
    }
    const d = deps();
    await expect(publishPublic(d, { id: 'money-3f9a2c', name: 'Money', bytes: pkg.bytes, contentId: 'sha256:' + '9'.repeat(64), version: 2 })).rejects.toBeInstanceOf(RegistryError);
  });
  it('listingIsLive refuses to build a URL from a bad id', async () => {
    let asked = 0;
    expect(await listingIsLive(deps({ rawMeta: () => { asked++; return { status: 200, text: '{}' }; } }), '../../x', 'c')).toBe(false);
    expect(asked).toBe(0);
  });
});

describe('registry carrier: reads the merge commit, not the cached branch (review 1 #20)', () => {
  it('checkPr hands back the merge commit, and publishPublic asks for the listing at that commit', async () => {
    const sha = 'd'.repeat(40);
    expect(await checkPr(deps({ prStates: [{ merged: true, merge_commit_sha: sha }] }), 7)).toEqual({ state: 'merged', mergeSha: sha });
    const urls: string[] = [];
    const d = deps({ prStates: [{ merged: true, merge_commit_sha: sha }], rawMeta: () => ({ status: 200, text: JSON.stringify({ contentId: pkg.contentId }) }) });
    const inner = d.fetchRaw;
    d.fetchRaw = async (u) => { urls.push(u); return inner(u); };
    const r = await publishPublic(d, { id: 'money-3f9a2c', name: 'Money', bytes: pkg.bytes, contentId: pkg.contentId, version: 2 });
    expect(r.status).toBe('live');
    expect(urls[0]).toContain(`/${sha}/pages/money-3f9a2c/meta.json`);
  });
  it('falls back to the branch when GitHub gives no usable merge commit', async () => {
    const urls: string[] = [];
    const d = deps({ prStates: [{ merged: true, merge_commit_sha: 'nope' }] });
    const inner = d.fetchRaw; d.fetchRaw = async (u) => { urls.push(u); return inner(u); };
    await publishPublic(d, { id: 'money-3f9a2c', name: 'Money', bytes: pkg.bytes, contentId: pkg.contentId, version: 2 });
    expect(urls[0]).toContain('/master/pages/');
  });
});
