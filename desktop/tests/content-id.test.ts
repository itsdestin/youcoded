// Content fingerprint of a shared page (pages sharing, task 1). The vectors are shared with the
// marketplace repo's CI twin (wecoded-marketplace/scripts/pages/content-id.mjs): if the two
// disagree, CI would reject honest pages, so the fixture must stay byte-identical in both repos.
import { describe, it, expect } from 'vitest';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { contentId, pathProblem } from '../src/main/content-id';

const HERE = fileURLToPath(new URL('.', import.meta.url));
const FIXTURE = fileURLToPath(new URL('./fixtures/pages-sharing/content-id-vectors.json', import.meta.url));
const vectors = JSON.parse(readFileSync(FIXTURE, 'utf8')) as {
  cases: { name: string; files: { path: string; text: string }[]; contentId: string }[];
};
const toFiles = (fs: { path: string; text: string }[]) => fs.map((f) => ({ path: f.path, bytes: Buffer.from(f.text, 'utf8') }));

describe('content id', () => {
  for (const c of vectors.cases) {
    it(`matches the shared golden vector: ${c.name}`, () => expect(contentId(toFiles(c.files))).toBe(c.contentId));
  }

  it('gives the same id whatever order the files are listed in', () => {
    const f = toFiles(vectors.cases[0].files);
    expect(contentId([...f].reverse())).toBe(contentId(f));
  });

  it('gives different ids for CRLF and LF (bytes are never normalised)', () => {
    expect(vectors.cases[0].contentId).not.toBe(vectors.cases[1].contentId);
  });

  it('leaves data.json and dot-files out of the id', () => {
    const f = toFiles(vectors.cases[0].files);
    const extra = [...f, { path: 'data.json', bytes: Buffer.from('{}') }, { path: '.share/record.json', bytes: Buffer.from('{}') }];
    expect(contentId(extra)).toBe(contentId(f));
  });

  it('refuses Unicode, trailing-dot, absolute, climbing and reserved paths', () => {
    for (const p of ['pagé.html', 'page.html.', 'a/b./c', '../x', '/abs', 'a//b', 'CON.txt', 'a\\b']) {
      expect(() => contentId([{ path: p, bytes: Buffer.from('x') }]), p).toThrow(/content id/);
    }
    expect(pathProblem('run/helper.mjs')).toBeNull();
  });

  it('stays byte-identical with the marketplace twin\'s fixtures when this is the workspace checkout', () => {
    // WHY conditional: the app repo alone has no sibling marketplace checkout; the workspace does.
    for (const name of ['content-id-vectors.json', 'package-cases.json']) {
      const twin = fileURLToPath(new URL(`../../../wecoded-marketplace/scripts/pages/test/fixtures/${name}`, import.meta.url));
      if (!existsSync(twin)) continue;
      expect(readFileSync(twin, 'utf8'), name).toBe(readFileSync(`${HERE}fixtures/pages-sharing/${name}`, 'utf8'));
    }
  });
});
