import { describe, expect, it } from 'vitest';
import { detectFilepaths } from '../../src/renderer/hooks/useInlineFilepathDetector';

describe('detectFilepaths', () => {
  it('matches an absolute Unix path with whitelisted extension', () => {
    const matches = detectFilepaths('See /home/user/docs/plan.md for details');
    expect(matches).toEqual([{ path: '/home/user/docs/plan.md', start: 4, end: 27 }]);
  });

  it('matches a Windows path', () => {
    const matches = detectFilepaths('Wrote C:\\Users\\desti\\notes.md just now');
    expect(matches[0].path).toBe('C:\\Users\\desti\\notes.md');
  });

  it('matches a tilde path', () => {
    const matches = detectFilepaths('saved to ~/Documents/foo.txt');
    expect(matches[0].path).toBe('~/Documents/foo.txt');
  });

  it('matches a relative path', () => {
    const matches = detectFilepaths('open ./docs/plan.md please');
    expect(matches[0].path).toBe('./docs/plan.md');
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

  it('matches a doubled extension', () => {
    expect(detectFilepaths('abc/foo.md.bak').map((m) => m.path)).toEqual(['abc/foo.md.bak']);
  });

  it('accepts an all-caps extension', () => {
    expect(detectFilepaths('open docs/README.MD').map((m) => m.path)).toEqual(['docs/README.MD']);
  });

  it('does not treat a number after a slash as a file', () => {
    // "a ratio of 3/4.5" and "step 2/3.1" must stay prose — an extension needs
    // at least one letter.
    expect(detectFilepaths('a ratio of 3/4.5 here')).toEqual([]);
    expect(detectFilepaths('step 2/3.1 of the plan')).toEqual([]);
  });

  it('does not treat a capitalised word after a missing space as a file', () => {
    // "either/or.It's" — a typo in prose, not a filename. Real extensions are
    // written all-lower or all-upper.
    expect(detectFilepaths("either/or.It's the same")).toEqual([]);
    expect(detectFilepaths('TCP/IP.Then we continue')).toEqual([]);
  });

  it('does not match an over-long extension', () => {
    expect(detectFilepaths('read/write.Nonetheless it works')).toEqual([]);
  });

  it('does not match a bare filename without separator', () => {
    expect(detectFilepaths('see plan.md')).toEqual([]);
  });

  it('matches a bare relative path with one slash (no ./ prefix)', () => {
    // Claude commonly outputs paths like `docs/foo.md` rather than `./docs/foo.md`.
    const matches = detectFilepaths('I added a line to docs/knowledge-debt.md');
    expect(matches).toHaveLength(1);
    expect(matches[0].path).toBe('docs/knowledge-debt.md');
  });

  it('matches a multi-segment bare relative path', () => {
    const matches = detectFilepaths('see src/main/foo.ts');
    expect(matches[0].path).toBe('src/main/foo.ts');
  });

  it('matches a path followed by sentence-final punctuation', () => {
    // The trailing period is prose, not path.
    expect(detectFilepaths('The file is /docs/plan.md.')[0].path).toBe('/docs/plan.md');
    expect(detectFilepaths('Did you mean src/app.tsx?')[0].path).toBe('src/app.tsx');
    expect(detectFilepaths('Done — see docs/notes.md!')[0].path).toBe('docs/notes.md');
    expect(detectFilepaths('See /docs/plan.md. Then continue.')[0].path).toBe('/docs/plan.md');
  });

  it('is not cut short by an interior dot that looks like an extension', () => {
    // `.md` here is mid-path (followed by `.html`, not whitespace) — the match
    // must be the FULL path, not a premature stop at `.md`.
    const matches = detectFilepaths('see src/x.md.html now');
    expect(matches).toHaveLength(1);
    expect(matches[0].path).toBe('src/x.md.html');
  });

  it('rejects protocol-less domains that look like bare relative paths', () => {
    expect(detectFilepaths('per w3.org/intro.html the spec says')).toEqual([]);
    expect(detectFilepaths('see example.com/page.html')).toEqual([]);
  });

  it('keeps dotted directory names that are not domains', () => {
    const matches = detectFilepaths('open docs.old/file.md');
    expect(matches).toHaveLength(1);
    expect(matches[0].path).toBe('docs.old/file.md');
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

  it('does not make a chip of an ordinary word after a slash', () => {
    // Only the known names count — "and/or", "input/output" and a path-like
    // prose fragment stay text.
    expect(detectFilepaths('either and/or works')).toEqual([]);
    expect(detectFilepaths('the input/output layer')).toEqual([]);
    expect(detectFilepaths('see /usr/bin/python')).toEqual([]);
    // A known name that is only the START of a longer name is not that file.
    expect(detectFilepaths('open src/Makefiles now')).toEqual([]);
  });

  it('does not make a chip of a bare known name with no folder', () => {
    expect(detectFilepaths('update the Dockerfile')).toEqual([]);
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
