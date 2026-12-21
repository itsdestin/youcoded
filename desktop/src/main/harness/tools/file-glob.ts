// The Glob tool's pattern matcher: each path is read once, left to right, whatever the pattern.
//
// WHY not a regular expression: the assistant writes the pattern, and one with several `*` (`*a*a*a*b`) made a regular expression try every
// way to share a name out between them. On one long file name that held the whole app for minutes (2026-12-16).
import { spend } from '../../../shared/work-limit';
import { foldChar } from '../../../shared/wildcard-match';

/** Longer patterns are refused by the tool: far past any real one, even a long {a,b,c} list. */
export const MAX_GLOB_PATTERN = 4_000;
/** Remembered reading positions before starting afresh, so one search cannot fill the memory. */
const MAX_KEPT = 2_000;

type Edge = [takes: (c: string) => boolean, to: number];
const inName = (c: string): boolean => c !== '/';
const inLine = (c: string): boolean => c !== '\n' && c !== '\r' && c !== ' ' && c !== ' ';

/** All the places in the pattern a path can be at after some characters, and where each next character leads. */
interface Position { places: number[]; done: boolean; next: Map<string, Position> }

/**
 * A test for whole paths, capitals ignored:
 *   `**` + `/`  any folders, or none      `**`  any text      `*`  any text inside one name      `?`  one character of a name
 *   `{a,b}`     one of these, each read like a pattern of its own; a `{` without its `}` is a plain character
 */
export function fileGlobMatcher(glob: string): (path: string) => boolean {
  const edges: Edge[][] = [[]];
  const free: number[][] = [[]]; // steps that take no character
  const place = (): number => { free.push([]); return edges.push([]) - 1; };
  /** Adds `text` after place `at`; returns the place it ends in. */
  const add = (text: string, at: number, lists: boolean): number => {
    for (let i = 0; i < text.length; i++) {
      const c = text[i];
      const end = place();
      const close = c === '{' && lists ? text.indexOf('}', i + 1) : -1;
      if (c === '*') {
        const deep = text[i + 1] === '*';
        if (deep) i++;
        if (deep && text[i + 1] === '/') {
          i++;
          const folders = place();
          free[at].push(folders, end);
          edges[folders].push([inLine, folders], [(x) => x === '/', end]);
        } else {
          free[at].push(end);
          edges[end].push([deep ? inLine : inName, end]);
        }
      } else if (c === '?') edges[at].push([inName, end]);
      else if (close !== -1 && !text.slice(i + 1, close).includes('{')) {
        for (const part of text.slice(i + 1, close).split(',')) {
          const start = place();
          free[at].push(start);
          free[add(part, start, false)].push(end);
        }
        i = close;
      } else {
        const typed = foldChar(c);
        edges[at].push([(x) => foldChar(x) === typed, end]);
      }
      at = end;
    }
    return at;
  };
  const last = add(glob, 0, true);

  const kept = new Map<string, Position>();
  const position = (from: number[]): Position => {
    const seen = new Set(from);
    for (const p of seen) for (const q of free[p]) seen.add(q); // a Set also visits what is added on the way
    const places = [...seen].sort((a, b) => a - b);
    spend(4 * places.length + 4);
    const key = places.join();
    let found = kept.get(key);
    if (!found) {
      if (kept.size >= MAX_KEPT) { kept.clear(); start.next.clear(); }
      found = { places, done: seen.has(last), next: new Map() };
      kept.set(key, found);
    }
    return found;
  };
  let start: Position = { places: [], done: false, next: new Map() };
  start = position([0]);

  return (path) => {
    let here = start;
    spend(path.length);
    for (let i = 0; i < path.length; i++) {
      const c = path[i];
      let next = here.next.get(c);
      if (!next) {
        next = position(here.places.flatMap((p) => edges[p].filter(([takes]) => takes(c)).map(([, to]) => to)));
        here.next.set(c, next);
      }
      if (next.places.length === 0) return false;
      here = next;
    }
    return here.done;
  };
}
