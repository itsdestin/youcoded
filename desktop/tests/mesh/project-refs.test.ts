// A chat's folder is a path on the computer that recorded it. Which folder that is HERE goes through the shared project id the chat's summary names (files/project-refs.ts),
// whatever the other computer's home folder and path style (Windows, macOS, Linux). Old records with only a path still use the alias a copy recorded.
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ProjectIds } from '../../src/main/mesh/files/project-ids';
import { ProjectRefs, placeInside } from '../../src/main/mesh/files/project-refs';
import { tmp } from './helpers';

const make = () => { const dir = tmp('refs-'); const refs = new ProjectRefs(); return { dir, refs, ids: new ProjectIds(path.join(dir, 'ids.json'), undefined, refs) }; };
const WIN = 'C:\\Users\\kim\\Projects\\Garden'; const MAC = '/Users/kim/Projects/Garden';

describe('where a chat recorded elsewhere lives here', () => {
  it('the project it names, from any computer; a subfolder; after the folder was moved', async () => {
    const { dir, refs, ids } = make(); const here = path.join(dir, 'Garden');
    await ids.adopt('p1', here);
    refs.add(WIN, 'p1', ''); refs.add(`${WIN}\\web\\src`, 'p1', 'web/src'); refs.add(MAC, 'p1', '');
    expect(await ids.resolve(WIN)).toBe(here); expect(await ids.resolve(MAC)).toBe(here);
    expect(await ids.resolve(`${WIN}\\web\\src`)).toBe(path.join(here, 'web', 'src'));
    const moved = path.join(dir, 'Elsewhere'); await ids.move('p1', moved);
    expect(await ids.resolve(MAC)).toBe(moved);
  });
  it('a folder inside a project here is itself; a project not kept here, or two at one path, is not guessed', async () => {
    const { dir, refs, ids } = make(); const a = path.join(dir, 'a'); const b = path.join(dir, 'b');
    await ids.adopt('p1', a); refs.add(path.join(a, 'sub'), 'p9', '');
    expect(await ids.resolve(path.join(a, 'sub'))).toBe(path.join(a, 'sub'));
    refs.add(MAC, 'p2', ''); expect(await ids.resolve(MAC)).toBe(MAC);
    await ids.adopt('p2', b); expect(await ids.resolve(MAC)).toBe(b);
    refs.add(MAC, 'p1', ''); expect(await ids.resolve(MAC)).toBe(MAC);
  });
  it('a record with only a path uses the alias the copy recorded', async () => {
    const { dir, ids } = make(); const here = path.join(dir, 'Garden');
    await ids.adopt('p1', here); await ids.alias(WIN, here);
    expect(await ids.resolve(WIN)).toBe(here); expect(await ids.resolve(`${WIN}\\web`)).toBe(path.join(here, 'web'));
  });
  it('knows what is inside a folder', () => {
    const root = path.resolve('/x/y');
    expect(placeInside(root, root)).toBe(''); expect(placeInside(root, path.join(root, 'a', 'b'))).toBe('a/b');
    expect(placeInside(root, path.resolve('/x/yz'))).toBeNull(); expect(placeInside(root, 'relative')).toBeNull(); expect(placeInside(root, WIN)).toBeNull();
  });
});
