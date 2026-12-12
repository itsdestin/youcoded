// Item 2: where the copied project goes on this device, and what is already there.
import fs from 'fs';
import path from 'path';
import { describe, expect, it } from 'vitest';
import { bytesNeeded, destinationFor, destinationState, freeBytesNear } from '../../../src/main/mesh/files/fetch-place';
import { tmp } from '../helpers';

const HOME = path.join(path.sep, 'home', 'me');
const j = (...p: string[]): string => path.join(HOME, ...p);

describe('destinationFor: the same place relative to the home folder', () => {
  it('a project under the other device home goes to the same relative place here', () => {
    expect(destinationFor('/Users/ann/Documents/Thesis', '/Users/ann', HOME, 'Thesis')).toBe(j('Documents', 'Thesis'));
    expect(destinationFor('/home/ann/code/a/b', '/home/ann', HOME, 'b')).toBe(j('code', 'a', 'b'));
  });
  it('works across platforms: a Windows source, with either kind of slash and any letter case in the home part', () => {
    expect(destinationFor('C:\\Users\\Ann\\Documents\\Thesis', 'C:\\Users\\Ann', HOME, 'Thesis')).toBe(j('Documents', 'Thesis'));
    expect(destinationFor('c:\\users\\ann\\Documents\\Thesis', 'C:\\Users\\Ann', HOME, 'Thesis')).toBe(j('Documents', 'Thesis'));
  });
  it('a folder outside the other home goes under "YouCoded Projects/<name>"', () => {
    expect(destinationFor('/mnt/data/Thesis', '/home/ann', HOME, 'Thesis')).toBe(j('YouCoded Projects', 'Thesis'));
    expect(destinationFor('/home/annabel/Thesis', '/home/ann', HOME, 'Thesis')).toBe(j('YouCoded Projects', 'Thesis'));   // a longer name is not "inside" ann
  });
  it('the home folder itself is never the destination', () => {
    expect(destinationFor('/home/ann', '/home/ann', HOME, 'ann')).toBe(j('YouCoded Projects', 'ann'));
  });
  it('whatever the other device sends, the answer is inside this home and never names git, this app, or ".."', () => {
    const hostile = ['/home/ann/../../etc/x', '/home/ann/a/../b', '/home/ann/.git/x', '/home/ann/.youcoded', '/home/ann/GIT~1/x', '/home/ann/a:b/c', '/home/ann/con/x', '/home/ann/ends.', '/home/ann/' + 'x'.repeat(200), ''];
    for (const f of hostile) {
      const d = destinationFor(f, '/home/ann', HOME, 'proj');
      expect(path.relative(HOME, d).startsWith('..')).toBe(false);
      expect(d.split(path.sep)).not.toContain('..');
      expect(d.startsWith(HOME + path.sep)).toBe(true);
    }
  });
});

describe('destinationState: nothing is ever written into something that is there', () => {
  it('free, an empty folder, and everything else is "exists"', async () => {
    const root = tmp();
    expect(await destinationState(path.join(root, 'nope'))).toBe('free');
    fs.mkdirSync(path.join(root, 'empty')); expect(await destinationState(path.join(root, 'empty'))).toBe('empty-folder');
    fs.mkdirSync(path.join(root, 'full')); fs.writeFileSync(path.join(root, 'full', 'x'), 'x'); expect(await destinationState(path.join(root, 'full'))).toBe('exists');
    fs.writeFileSync(path.join(root, 'file'), 'x'); expect(await destinationState(path.join(root, 'file'))).toBe('exists');
    fs.symlinkSync(path.join(root, 'empty'), path.join(root, 'link')); expect(await destinationState(path.join(root, 'link'))).toBe('exists');
  });
});

describe('space', () => {
  it('asks the nearest folder that exists, with the async call', async () => {
    const root = tmp();
    expect(await freeBytesNear(path.join(root, 'a', 'b', 'c'))).toBeGreaterThan(0);
  });
  it('the room needed is the files, the history twice (kept, and the download while it unpacks) and a margin', () => {
    expect(bytesNeeded({ bytes: 100, historyBytes: 50 })).toBe(Math.ceil(150 * 1.1));   // files + one history is the larger moment
    expect(bytesNeeded({ bytes: 10, historyBytes: 50 })).toBe(Math.ceil(100 * 1.1));   // a small project with a big history: two histories at once
  });
});
