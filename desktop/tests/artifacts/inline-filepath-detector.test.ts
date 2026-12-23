import { describe, expect, it } from 'vitest';
import { detectFilepaths } from '../../src/renderer/hooks/useInlineFilepathDetector';

describe('detectFilepaths', () => {
  it('matches an absolute Unix path with whitelisted extension', () => {
    const matches = detectFilepaths('See /home/user/docs/plan.md for details');
    expect(matches).toEqual([{ path: '/home/user/docs/plan.md', start: 4, end: 27 }]);
  });

  it.each([
    ['a Windows path', 'Wrote C:\\Users\\desti\\notes.md just now', 'C:\\Users\\desti\\notes.md'],
    ['a tilde path', 'saved to ~/Documents/foo.txt', '~/Documents/foo.txt'],
    ['a relative path', 'open ./docs/plan.md please', './docs/plan.md'],
  ])('matches %s', (_label, text, path) => {
    expect(detectFilepaths(text)[0].path).toBe(path);
  });

  // Every file type is clickable; the viewer says when it cannot display one.
  it('matches media, archives and source files, not just readable documents', () => {
    for (const [text, path] of [
      ['see /tmp/song.mp3', '/tmp/song.mp3'],
      ['see /tmp/clip.mp4', '/tmp/clip.mp4'],
      ['see /tmp/bundle.zip', '/tmp/bundle.zip'],
      ['see scripts/run.sh', 'scripts/run.sh'],
      ['see src/main.rs', 'src/main.rs'],
      ['see ~/logs/app.log', '~/logs/app.log'],
      ['see /tmp/x.exe', '/tmp/x.exe'],
    ] as const) {
      expect(detectFilepaths(text).map((m) => m.path), text).toEqual([path]);
    }
  });

  // `.bak` used to fail the whitelist, so the doubled-extension path was skipped whole.
  it.each([
    ['a doubled extension', 'abc/foo.md.bak', 'abc/foo.md.bak'],
    ['an all-caps extension', 'open docs/README.MD', 'docs/README.MD'],
  ])('matches %s', (_label, text, path) => {
    expect(detectFilepaths(text).map((m) => m.path)).toEqual([path]);
  });

  // A number after a slash ("3/4.5") needs a letter in its extension; a capitalised word after a missing space ("either/or.It's")
  // is a typo in prose, not a filename; domains and bare names with no folder are not paths.
  it.each([
    ['a ratio', 'a ratio of 3/4.5 here'],
    ['a step fraction', 'step 2/3.1 of the plan'],
    ['a capitalised word after a missing space', "either/or.It's the same"],
    ['an acronym slash capitalised word', 'TCP/IP.Then we continue'],
    ['an over-long extension', 'read/write.Nonetheless it works'],
    ['a bare filename without separator', 'see plan.md'],
  ])('does not match %s', (_label, text) => {
    expect(detectFilepaths(text)).toEqual([]);
  });

  // Claude commonly outputs `docs/foo.md` rather than `./docs/foo.md`; trailing sentence punctuation is prose, not path;
  // an interior `.md` followed by `.html` must not stop the match early.
  it.each([
    ['a bare relative path with one slash', 'I added a line to docs/knowledge-debt.md', 'docs/knowledge-debt.md'],
    ['a multi-segment bare relative path', 'see src/main/foo.ts', 'src/main/foo.ts'],
    ['a path followed by a full stop', 'The file is /docs/plan.md.', '/docs/plan.md'],
    ['a path followed by a question mark', 'Did you mean src/app.tsx?', 'src/app.tsx'],
    ['a path followed by an exclamation mark', 'Done — see docs/notes.md!', 'docs/notes.md'],
    ['a path followed by a full stop and more prose', 'See /docs/plan.md. Then continue.', '/docs/plan.md'],
    ['a path with an interior dot that looks like an extension', 'see src/x.md.html now', 'src/x.md.html'],
  ])('matches %s', (_label, text, path) => {
    expect(detectFilepaths(text).map((m) => m.path)).toEqual([path]);
  });

  it.each([
    ['w3.org/intro.html in prose', 'per w3.org/intro.html the spec says'],
    ['example.com/page.html', 'see example.com/page.html'],
  ])('rejects the protocol-less domain %s', (_label, text) => {
    expect(detectFilepaths(text)).toEqual([]);
  });

  it('keeps dotted directory names that are not domains', () => {
    expect(detectFilepaths('open docs.old/file.md').map((m) => m.path)).toEqual(['docs.old/file.md']);
  });

  it('finds a path ending in a well-known file that has no extension', () => {
    for (const [text, path] of [
      ['edit /repo/Dockerfile now', '/repo/Dockerfile'],
      ['run ./Makefile', './Makefile'],
      ['see docs/LICENSE.', 'docs/LICENSE'],
      ['in (~/proj/Procfile)', '~/proj/Procfile'],
      ['C:\\code\\app\\Jenkinsfile is new', 'C:\\code\\app\\Jenkinsfile'],
    ] as const) {
      expect(detectFilepaths(text).map((m) => m.path), text).toEqual([path]);
    }
  });

  it('keeps extensionless and ordinary paths in source order', () => {
    expect(detectFilepaths('see src/Makefile and src/main.ts').map((m) => m.path))
      .toEqual(['src/Makefile', 'src/main.ts']);
  });

  // Only known names count: "and/or", "input/output" and a path-like prose fragment stay text; a known name that is only the START
  // of a longer name is not that file; a bare known name with no folder needs a separator like a bare "plan.md".
  it.each([
    ['and/or', 'either and/or works'],
    ['input/output', 'the input/output layer'],
    ['a path ending in an ordinary word', 'see /usr/bin/python'],
    ['a longer name starting with a known one', 'open src/Makefiles now'],
    ['a bare known name with no folder', 'update the Dockerfile'],
  ])('does not make a chip of %s', (_label, text) => {
    expect(detectFilepaths(text)).toEqual([]);
  });

  it('prefers the extension match for a known name with an extension', () => {
    expect(detectFilepaths('see /repo/Dockerfile.dev now').map((m) => m.path)).toEqual(['/repo/Dockerfile.dev']);
  });

  describe('paths with spaces', () => {
    const paths = (text: string) => detectFilepaths(text).map((m) => m.path);

    it('makes one chip of a path with spaces that is the whole line', () => {
      const p = '/home/destin/Documents/White House Posts - Oct 13 2026.docx';
      expect(paths(p)).toEqual([p]);
      // On its own line under a lead-in, with the sentence's full stop after it.
      const text = `I made the Word file:\n\n${p}.`;
      const [m] = detectFilepaths(text);
      expect(m.path).toBe(p);
      expect(text.slice(m.start, m.end)).toBe(p);
    });

    it('covers home, Windows and relative starts', () => {
      expect(paths('~/My Documents/budget 2026.xlsx')).toEqual(['~/My Documents/budget 2026.xlsx']);
      expect(paths('C:\\Users\\Destin Moss\\Desktop\\Notes v2.md')).toEqual(['C:\\Users\\Destin Moss\\Desktop\\Notes v2.md']);
      expect(paths('./out/Final Report.pdf')).toEqual(['./out/Final Report.pdf']);
      // Filenames with parentheses and commas, as a download or a copy makes them.
      expect(paths('/home/d/Downloads/Smith, John (2).docx')).toEqual(['/home/d/Downloads/Smith, John (2).docx']);
    });

    it('never chips a meaningless tail of a spaced path', () => {
      // The right file or nothing.
      expect(paths('/home/d/White House Posts/plan.md')).toEqual(['/home/d/White House Posts/plan.md']);
    });

    it('leaves a spaced path inside a sentence alone', () => {
      // Where such a path starts is ambiguous mid-sentence, so nothing longer
      // is invented.
      expect(paths('see /home/d/White House Posts.docx today')).toEqual([]);
    });

    it('does not chip prose lines that merely start with a slash or a word/word', () => {
      expect(paths('/review the parser in src/a b.ts')).toEqual([]);
      expect(paths('Input/output is handled by main.ts')).toEqual([]);
      expect(paths('/compact keep the notes about config.json')).toEqual([]);
    });

    it('still needs an extension shape', () => {
      expect(paths('/home/d/My Folder/Some Words.It')).toEqual([]);
      expect(paths('/home/d/My Folder/no extension here')).toEqual([]);
    });

    it('handles each line of a multi-line run on its own', () => {
      const text = 'Files:\n/a/One File.md\n  /b/Two File.pdf\nand src/x.ts';
      expect(paths(text)).toEqual(['/a/One File.md', '/b/Two File.pdf', 'src/x.ts']);
    });
  });
});

describe('the tail of a path with spaces', () => {
  const found = (text: string) => detectFilepaths(text).map((m) => m.path);
  it('is not linked: it would open a different file', () => {
    expect(found('Saved to ~/My Documents/report.pdf for you')).toEqual([]);
    expect(found('Saved to "~/My Documents/report.pdf" for you')).toEqual([]);
    expect(found('Installed C:\\Program Files\\Tool\\run.exe today')).toEqual([]);
    expect(found('See /home/me/Tax Papers 2024/w2.pdf now')).toEqual([]);
    expect(found('See ~/Music - Old/a.mp3 now')).toEqual([]);
    expect(found('Built ~/My Projects/app/Dockerfile for you')).toEqual([]);
  });
  it('leaves a separate path after another one alone', () => {
    expect(found('copied /etc/hosts to backup/hosts.txt')).toEqual(['backup/hosts.txt']);
    expect(found('Compare ~/a/notes.md Docs/notes.md')).toEqual(['~/a/notes.md', 'Docs/notes.md']);
    expect(found('Look in ~/projects/ Docs/readme.md')).toEqual(['Docs/readme.md']);
    expect(found('Done with ~/work. Next src/app.ts')).toEqual(['src/app.ts']);
    expect(found('Run /review Src/app.ts')).toEqual(['Src/app.ts']);
    expect(found('~/work\nThen Src/app.ts')).toEqual(['Src/app.ts']);
    expect(found('I edited Src/app.ts')).toEqual(['Src/app.ts']);
    expect(found('Config (/etc/app) Docs/x.md')).toEqual(['Docs/x.md']);
    expect(found('Moved /home/me/My Docs/a.md Other/b.md')).toEqual(['Other/b.md']);
  });
});
