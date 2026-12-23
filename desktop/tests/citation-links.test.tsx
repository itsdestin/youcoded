// @vitest-environment jsdom
// A citation in an answer (`[label](<file.pdf#page=3>)`) is a button that opens the file at that page, and a path
// with spaces under the chat's folder is one chip, not a cut-off tail.
import { describe, it, expect } from 'vitest';
import { fileLinkTarget } from '../src/renderer/components/rehype-file-links';
import { detectFilepaths } from '../src/renderer/hooks/useInlineFilepathDetector';

describe('fileLinkTarget', () => {
  it('reads a relative file link and its page', () => {
    expect(fileLinkTarget('Alvarez%202019.pdf#page=3')).toEqual({ path: 'Alvarez 2019.pdf', page: 3 });
    expect(fileLinkTarget('Alvarez%202019.pdf')).toEqual({ path: 'Alvarez 2019.pdf' });
    expect(fileLinkTarget('/home/me/Sleep%20thesis/a.pdf#page=12')).toEqual({ path: '/home/me/Sleep thesis/a.pdf', page: 12 });
    expect(fileLinkTarget('C:%5CUsers%5Cme%5Ca.pdf')).toEqual({ path: 'C:\\Users\\me\\a.pdf' });
    expect(fileLinkTarget('C#%20notes.md')).toEqual({ path: 'C# notes.md' });
    expect(fileLinkTarget('file:///p/a.pdf#page=2')).toEqual({ path: '/p/a.pdf', page: 2 });
  });
  it('leaves web addresses, anchors and network shares alone', () => {
    for (const href of ['https://a.com/x.pdf', 'mailto:a@b.co', 'javascript:alert(1).js', '#section', '//server/share/a.pdf',
      '%5C%5Cserver%5Cshare%5Ca.pdf', 'example.com/page.html', 'www.example.com', 'some-anchor', '']) {
      expect(fileLinkTarget(href), href).toBeNull();
    }
  });
});

describe('paths with spaces under the chat folder', () => {
  const root = '/home/me/Projects/Sleep thesis';
  const found = (text: string) => detectFilepaths(text, root).map((m) => m.path);
  it('takes the whole path mid-sentence', () => {
    expect(found(`I read ${root}/Chen2018.pdf today.`)).toEqual([`${root}/Chen2018.pdf`]);
    expect(found(`${root}/Old Papers/Alvarez 2019 (2).pdf, then ${root}/b.md`)).toEqual([`${root}/Old Papers/Alvarez 2019 (2).pdf`, `${root}/b.md`]);
  });
  it('does not run on past the folder into the sentence', () => {
    expect(found(`${root}/ has the file Chen2018.pdf in it`)).toEqual([]);
    expect(found(`see ${root}/Chen2018.pdf and notes/other.md`)).toEqual([`${root}/Chen2018.pdf`, 'notes/other.md']);
  });
  it('does not swallow a sentence that names the folder and then a file', () => {
    for (const text of [`I saved it to ${root}/src and updated package.json.`, `Look in ${root}/docs for the plan, then edit main.ts`,
      `${root}/Downloads has your file report.pdf today`, `It is in ${root}/docs, README.md says so`, `${root}/docs (README.md) explains`,
      `Done in ${root}/src. Then run app.py`]) {
      expect(found(text).filter((p) => p.includes(' ') && p.length > root.length + 1 && p.slice(root.length + 1).includes(' ')), text).toEqual([]);
    }
  });
  it('does not start in the middle of a longer path', () => {
    expect(detectFilepaths('see /mnt/w/My Docs/a.txt', '/w/My Docs').map((m) => m.path)).not.toContain('/w/My Docs/a.txt');
  });
  it('works with Windows separators', () => {
    expect(detectFilepaths('open C:\\My Work\\A B.txt now', 'C:\\My Work').map((m) => m.path)).toEqual(['C:\\My Work\\A B.txt']);
  });
});
