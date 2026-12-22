// What a wildcard in a command could stand for, among the files the floors protect.
//
// WHY (2026-12-16): `rm ~/.youcoded/permissions.json` asked, `rm ~/.youcode?/permissions.json` did not, because the floors compared the
// text as typed. This gives back the plain paths such a word could turn into, and each floor runs its OWN plain check on them. So there
// is still one answer to "is this file protected", and a wildcard is judged exactly like the path it could name.
//
// WHAT COUNTS: a wildcard says something about the name it could match: a typed dot (`.e*`), or letters (`*.pem`, `id_*`). `cat *` or
// `src/*` names nothing, so it is not read as naming every secret there is. It is not looked up on disk, for the same reason the plain
// check is not: the answer must not change between the question and the run.
import { namePiecesMatch, readPieces, type NamePiece } from '../../../shared/wildcard-match';
import * as path from 'node:path';
import { expandHome, fromHere, knownFolder, type Word } from '../../../shared/shell-words';
import { spend } from '../../../shared/work-limit';

/** A list of names one below the other: `['.git', 'config']`. */
export type Place = readonly string[];

export interface WildcardPlaces {
  /** Anywhere in the word. `last`: only as its end. `letters`: how many typed letters and digits it takes to count. */
  anywhere?: ReadonlyArray<{ place: Place; last?: boolean; letters?: number }>;
  /** Full paths, from the top of the disk. No letters needed: the folders above say which file it is. */
  fixed?: readonly Place[];
  /** The same for single files: not for a word that ends in a slash, which only fits folders. */
  files?: readonly Place[];
  /** Files that count only somewhere below these folders (a browser's passwords). Folder and file may both hold the wildcard. */
  inside?: { folders: readonly Place[]; names: readonly string[] };
  /** Any file whose name ends this way (`.pem`). */
  endings?: readonly string[];
  /** Any file whose name starts this way (`id_rsa`), once three of its characters are typed. */
  beginnings?: readonly string[];
}

interface Segment { text: string; pieces: NamePiece[]; wild: boolean; /** Typed letters and digits. */ letters: number; dot: boolean }

const isWild = (piece: NamePiece): boolean => !('lit' in piece);

function segment(text: string, glob: readonly boolean[], bare: readonly boolean[] | undefined): Segment {
  const pieces = readPieces(text, glob, bare);
  return {
    text, pieces, wild: pieces.some(isWild), dot: 'lit' in (pieces[0] ?? {}) && text[0] === '.',
    letters: pieces.filter((p) => 'lit' in p && /[\p{L}\p{N}]/u.test(p.lit)).length,
  };
}

/** The word cut at its slashes, `.` and `..` worked out, from the top of the disk when that is known. */
function segmentsOf(word: Word, base: string | null, home: string): { list: Segment[]; fromTop: boolean } {
  const slash = process.platform === 'win32' ? /[\\/]/ : /\//;
  const here = fromHere(word.value, word.tilde);
  const full = expandHome(here, word.tilde, home);
  const added = full.length - word.value.length;
  spend(4 * full.length + 20);
  // The home folder replaced the start of the word: those characters are no wildcards.
  const kept = full === word.value ? 0 : here === word.value ? home.length : 1;
  const flag = (flags: readonly boolean[] | undefined, i: number, or: boolean) => (i < kept ? or : flags?.[i - added] ?? or);
  const list: Segment[] = [];
  const add = (text: string, glob: boolean[], bare: boolean[] | undefined) => {
    if (text === '' || text === '.') return;
    if (text === '..') list.pop();
    else list.push(segment(text, glob, bare));
  };
  const fromTop = slash.test(full[0] ?? '') || /^[A-Za-z]:[\\/]/.test(full) || base !== null;
  if (fromTop && !slash.test(full[0] ?? '') && !/^[A-Za-z]:[\\/]/.test(full)) for (const part of base!.split(slash)) add(part, [], undefined);
  let from = 0;
  for (let i = 0; i <= full.length; i++) {
    if (i < full.length && !slash.test(full[i])) continue;
    const at = Array.from({ length: i - from }, (_, k) => from + k);
    add(full.slice(from, i), at.map((k) => flag(word.glob, k, false)), word.bare && at.map((k) => flag(word.bare, k, true)));
    from = i + 1;
  }
  return { list, fromTop };
}

/** When a wildcard may stand for a leading dot: never, only next to typed letters (PowerShell, `shopt -s dotglob`), or always. */
type Dots = 'no' | 'near-letters' | 'yes';

function couldBe(seg: Segment, name: string, dots: Dots): boolean {
  const first = seg.pieces[0];
  const last = seg.pieces.at(-1);
  // Two quick answers for most words, before the full comparison.
  if (first && 'lit' in first && first.lit.toLowerCase() !== name[0]?.toLowerCase()) return false;
  if (last && 'lit' in last && last.lit.toLowerCase() !== name.at(-1)?.toLowerCase()) return false;
  if (name[0] === '.' && !seg.dot && !(dots === 'yes' || (dots === 'near-letters' && seg.letters > 0))) return false;
  return namePiecesMatch(seg.pieces, name);
}

/** Plain paths the word's wildcards could stand for, as far as `places` goes. Empty for a word without a wildcard. */
export function wildcardPaths(word: Word, base: string | null, home: string, places: WildcardPlaces, dotglob = false): string[] {
  if (!word.glob.includes(true)) return [];
  const dots: Dots = word.loose ? 'yes' : dotglob || process.platform === 'win32' ? 'near-letters' : 'no';
  // With the whole folder known, `~/*/permissions.json` says enough once `*` may be a dot name.
  const fullDots: Dots = dots === 'no' ? 'no' : 'yes';
  const { list, fromTop } = segmentsOf(word, base, home);
  const found = new Set<string>();
  const spell = (segs: Segment[], at: number, names: Place): void => {
    spend(5 * segs.length);
    found.add((fromTop && !/^[A-Za-z]:$/.test(segs[0]?.text ?? '') ? '/' : '') + [...segs.slice(0, at).map((s) => s.text), ...names, ...segs.slice(at + names.length).map((s) => s.text)].join('/'));
  };
  /** `letters` null: a full path. */
  const fits = (segs: Segment[], at: number, place: Place, letters: number | null): boolean => {
    const here = segs.slice(at, at + place.length);
    spend(10);
    return here.some((s) => s.wild) && here.every((s, i) => couldBe(s, place[i], letters === null ? fullDots : dots))
      && (dots === 'yes' || letters === null || (letters > 0 ? here.reduce((n, s) => n + s.letters, 0) >= letters : here.some((s) => s.letters > 0 || s.dot)));
  };
  // `**` can also stand for no folder at all.
  const stars = list.filter((s) => !(s.wild && /^\*\*+$/.test(s.text)));
  for (const segs of stars.length === list.length ? [list] : [list, stars]) {
    const folder = /[\\/]$/.test(word.value);
    const wildAt = segs.flatMap((s, i) => (s.wild ? [i] : []));
    for (const { place, last, letters = 0 } of places.anywhere ?? []) {
      if (last && folder) continue;
      const starts = new Set(last ? [segs.length - place.length] : wildAt.flatMap((i) => place.map((_, k) => i - k)));
      for (const at of starts) if (at >= 0 && at + place.length <= segs.length && fits(segs, at, place, letters)) spell(segs, at, place);
    }
    if (fromTop) for (const place of [...(places.fixed ?? []), ...(folder ? [] : places.files ?? [])]) if (place.length <= segs.length && fits(segs, 0, place, null)) spell(segs, 0, place);
    const end = segs.at(-1);
    if (folder || end === undefined) continue;
    if (fromTop && places.inside) for (const place of places.inside.folders) {
      const below = segs.slice(0, place.length);
      if (segs.length <= place.length || !(end.wild || below.some((s) => s.wild)) || !below.every((s, i) => couldBe(s, place[i], fullDots))) continue;
      const name = places.inside.names.find((n) => couldBe(end, n, fullDots));
      if (name !== undefined) spell([...place.map((text) => ({ ...end, text })), ...segs.slice(place.length)], segs.length - 1, [name]);
    }
    if (!end.wild) continue;
    const dot = end.pieces.map((p) => 'lit' in p && p.lit === '.').lastIndexOf(true);
    for (const ending of places.endings ?? []) {
      // From the last typed dot (`*.p?m`), or the last few characters when the dot itself is a wildcard (`server?pem`).
      const tail = end.pieces.slice(dot === -1 ? -ending.length : dot);
      if (tail.some((p) => 'lit' in p && p.lit !== '.') && (dot !== -1 || !tail.some((p) => 'star' in p && !('set' in p))) && namePiecesMatch(tail, ending)) spell(segs, segs.length - 1, [`x${ending}`]);
    }
    for (const start of places.beginnings ?? []) if ((start[0] !== '.' || end.dot || dots !== 'no') && beginsLike(end, start)) spell(segs, segs.length - 1, [`${start}x`]);
  }
  return [...found];
}

/** These places and every folder on the way to one: `cd ~/.claud?` protects nothing yet, but the next relative name may. */
/** Worked out once per check, not once per `cd`. */
export const onTheWayTo = (places: readonly Place[]): Place[] =>
  [...new Map(places.flatMap((place) => place.map((_, i) => [place.slice(0, i + 1).join('/'), place.slice(0, i + 1)] as const))).values()];

/** The folders `cd` may lead to from any of `from` (none = unknown): the path as typed, and what a wildcard in it could stand for. */
export function foldersAfter(dest: Word, from: readonly string[], home: string, places: WildcardPlaces, dotglob: boolean, P: path.PlatformPath = path): string[] {
  const typed = expandHome(fromHere(dest.value, dest.tilde), dest.tilde, home);
  if (/[$`]/.test(typed)) return [];
  // On Windows `cd \x` starts at the top of the drive the command is on, so it still needs the folder it came from.
  const onThisDrive = P.sep === '\\' && from.length > 0 && /^[\\/](?![\\/])/.test(typed);
  const bases = P.isAbsolute(typed) && !onThisDrive ? ['/'] : from;
  for (const base of bases) spend(60 + (base.length + typed.length) / 2);
  const all = bases.flatMap((base) => [P.resolve(base, typed), ...wildcardPaths(dest, base, home, places, dotglob).map((p) => P.resolve(p))]);
  return [...new Set(all)].filter((folder) => knownFolder(folder) !== null);
}

/** Can this name be `start` with more after it, with at least three characters of `start` settled before the first `*`? */
function beginsLike(seg: Segment, start: string): boolean {
  if (/\.pub$/i.test(seg.text) && !isWild(seg.pieces.at(-1)!)) return false; // a public key holds no secret
  const star = seg.pieces.findIndex((p) => 'star' in p);
  const head = seg.pieces.slice(0, star === -1 ? undefined : star);
  const length = Math.min(head.length, start.length);
  return (star !== -1 ? length >= 3 : head.length > start.length) && seg.letters > 0 && namePiecesMatch(head.slice(0, length), start.slice(0, length));
}
