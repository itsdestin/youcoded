// An extension is judged by SHAPE, not a list, so every file type is clickable: 1-8 letters or
// digits, at least one letter (else "3/4.5" is a file), all one case (else "either/or.It's" is).
const EXT_SHAPE_RE = /^[A-Za-z0-9]{1,8}$/;

export function looksLikeExtension(ext: string): boolean {
  if (!EXT_SHAPE_RE.test(ext)) return false;
  if (!/[A-Za-z]/.test(ext)) return false;
  return ext === ext.toLowerCase() || ext === ext.toUpperCase();
}

// Absolute, ~/, ./ ../, Windows drive, or bare relative with at least one folder (so a bare
// "plan.md" is not matched). Sentence-final ./!/? ends a path only before whitespace or end.
const PATH_RE = /(?:^|(?<=\s|[\(\[\{,'"\`>]))((?:[a-zA-Z]:[\\/]|~[\\/]|\.{1,2}[\\/]|\/|[\w\-.]+[\\/])[^\s\)\]\},'"\`<:;]*?\.([a-zA-Z0-9]+))(?=$|[\s\)\]\},'"\`<:;]|[.!?](?:\s|$))/g;

// Protocol-less domains would pill as bare-relative paths. A short TLD list, so dotted
// folders like `docs.old/` still work.
const DOMAIN_FIRST_SEGMENT_RE = /^(?:[\w-]+\.)+(?:com|org|net|io|dev|ai|co|app|edu|gov|me|us|uk)$/i;

// Extensionless files. A closed, case-sensitive list (an open rule pills `and/or`); same
// at-least-one-folder rule.
const KNOWN_EXTENSIONLESS_NAMES = [
  'Dockerfile', 'Containerfile', 'Makefile', 'GNUmakefile', 'makefile',
  'Justfile', 'justfile', 'Procfile', 'Gemfile', 'Rakefile', 'Podfile', 'Pipfile',
  'Brewfile', 'Vagrantfile', 'Jenkinsfile', 'Caddyfile', 'PKGBUILD',
  'LICENSE', 'LICENCE', 'COPYING', 'NOTICE', 'README', 'CHANGELOG', 'AUTHORS',
  'CONTRIBUTORS', 'CODEOWNERS',
];
// Same opening and terminators as PATH_RE.
const KNOWN_NAME_PATH_RE = new RegExp(
  String.raw`(?:^|(?<=\s|[\(\[\{,'"\x60>]))((?:[a-zA-Z]:[\\/]|~[\\/]|\.{1,2}[\\/]|\/|[\w\-.]+[\\/])(?:[^\s\)\]\},'"\x60<:;]*[\\/])?(?:`
    + KNOWN_EXTENSIONLESS_NAMES.join('|')
    + String.raw`))(?=$|[\s\)\]\},'"\x60<:;]|[.!?](?:\s|$))`,
  'g',
);

// Paths WITH SPACES, only when a line is nothing but the path: inside a sentence the start is
// ambiguous. Explicit start only, and for "/" no space in the first folder (a slash command
// stays text). One greedy run, so a long non-matching line stays linear.
const SPACED_LINE_RE = /^[ \t]*((?:[a-zA-Z]:[\\/]|~[\\/]|\.{1,2}[\\/]|\/)[^\t\r\n<>"|*?`:]*\.([a-zA-Z0-9]+))[.!?]?[ \t]*\r?$/gm;

function spacedLinePaths(text: string): FilepathMatch[] {
  // Cheap exit.
  if (!text.includes(' ')) return [];
  const out: FilepathMatch[] = [];
  SPACED_LINE_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = SPACED_LINE_RE.exec(text))) {
    const p = m[1];
    // No space: the ordinary rule handles it.
    if (!p.includes(' ')) continue;
    if (!looksLikeExtension(m[2])) continue;
    if (p.startsWith('/') && p.slice(1).split(/[\\/]/, 1)[0].includes(' ')) continue;
    // The pill spans only the path.
    const start = m.index + m[0].indexOf(p);
    out.push({ path: p, start, end: start + p.length });
  }
  return out;
}

export interface FilepathMatch {
  path: string;
  start: number;
  end: number;
}

export function detectFilepaths(text: string): FilepathMatch[] {
  // Spaced whole-line paths win overlaps, or the plain rule pills a tail of the line.
  const out: FilepathMatch[] = spacedLinePaths(text);
  // A forward pointer, not `out.some` per match (quadratic on a pasted log): every pass yields
  // increasing, non-overlapping matches.
  const spaced = out.slice();
  let sp = 0;
  const hitsSpaced = (start: number, end: number): boolean => {
    while (sp < spaced.length && spaced[sp].end <= start) sp++;
    return sp < spaced.length && spaced[sp].start < end;
  };
  PATH_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = PATH_RE.exec(text))) {
    if (!looksLikeExtension(m[2])) continue;
    const p = m[1];
    if (firstSegmentIsDomain(p)) continue;
    const start = m.index;
    const end = m.index + m[0].length;
    if (hitsSpaced(start, end)) continue;
    out.push({ path: p, start, end });
  }
  // Known extensionless names.
  KNOWN_NAME_PATH_RE.lastIndex = 0;
  // Pass 2 checks everything accepted so far, in start order.
  const earlier = out.slice().sort((a, b) => a.start - b.start);
  let ep = 0;
  let lastKnown: FilepathMatch | null = null;
  while ((m = KNOWN_NAME_PATH_RE.exec(text))) {
    const p = m[1];
    const start = m.index;
    const end = m.index + m[0].length;
    if (firstSegmentIsDomain(p)) continue;
    while (ep < earlier.length && earlier[ep].end <= start) ep++;
    if (ep < earlier.length && earlier[ep].start < end) continue;
    if (lastKnown && start < lastKnown.end && lastKnown.start < end) continue;
    lastKnown = { path: p, start, end };
    out.push(lastKnown);
  }
  return out.sort((a, b) => a.start - b.start);
}

// Only bare-relative candidates can be domains.
function firstSegmentIsDomain(p: string): boolean {
  if (!/^[\w\-.]/.test(p) || /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith('.')) return false;
  return DOMAIN_FIRST_SEGMENT_RE.test(p.split(/[\\/]/, 1)[0]);
}
