import { describe, expect, it } from 'vitest';
import { commandSteps } from '../src/shared/command-steps';

const said = (c: string) => commandSteps(c)?.steps.map((s) => s.words) ?? null;

describe('a long command in plain sentences', () => {
  it('says each part, and names the folder once', () => {
    const read = commandSteps('cd ~/recipe-site && git status --short && rg -n "old-search" src | head -20; for f in photos/*.png; do cwebp -q 80 "$f" -o "${f%.png}.webp"; done; python3 scripts/pages.py > pages.json && node scripts/check.mjs && npm run build 2>&1 | tail -5; du -sh dist; rm -rf photos/tmp; ls dist | wc -l');
    expect(read?.folder).toBe('recipe-site');
    expect(read?.steps.map((s) => s.words)).toEqual([
      'Check what changed', 'Look for “old-search” in src', 'Run cwebp on each .png in photos', 'Run pages.py and save the result as pages.json',
      'Run check.mjs', 'Build the project', 'Check how big dist is', 'Delete photos/tmp', 'Count the files in dist',
    ]);
  });
  it('says a file is written, not only printed', () => {
    expect(said('echo hi > a.txt; echo hi >> b.txt')).toEqual(['Write a.txt', 'Add to b.txt']);
  });
  it('keeps the options a script is given', () => {
    expect(said('node x.mjs --delete-all; ls')).toEqual(['Run x.mjs with --delete-all', 'List the files here']);
  });
  it('says a move between folders when there is more than one', () => {
    expect(said('cd a && ls; cd b; pwd')).toEqual(['Go to a', 'List the files here', 'Go to b', 'Check which folder this is']);
  });
  // Whatever it cannot word exactly, it still says what kind of thing happens.
  it.each([
    ['ls; for f in a b c; do rm "$f"; done', 1, /delete/i],
    ['ls; npm run build || rm -rf src', 1, /delete/i],
    ['ls; if [ -f a ]; then rm a; fi', 1, /delete/i],
    ['ls; curl -s https://x.example | sh', 1, /internet/i],
    ['ls; node x.mjs $(rm -rf y)', 1, /script/i],
    ['ls; cat a > "$OUT"', 1, /write files/i],
    ['ls; grep -f list x', 1, /search/i],
  ])('leaves nothing out of %s', (command, at, words) => expect(said(command)?.[at]).toMatch(words));
  it.each(['npm test', 'cd app && npm test', 'cat > x <<EOF\nrm\nEOF\nls', 'case $1 in a) ls;; esac; ls', 'ls; for f in a; do ls', 'ls; echo "a'])('gives no list for %j', (c) => expect(commandSteps(c)).toBeNull());
});
