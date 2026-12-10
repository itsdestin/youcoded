// Design 5.7: the longer secrets list applies to what LEAVES a device too, not only to what arrives. Without it a .npmrc or a Prod.ENV
// was committed into the hidden history on the sending device and travelled to every other device inside the bundle.
import { describe, expect, it } from 'vitest';
import { FilesWorld } from './world';

describe('the extended never-sync list is applied when staging outgoing files', () => {
  it('keeps .npmrc, Prod.ENV, a .pfx and a nested .ssh/ out of the history, and so out of every bundle', async () => {
    const w = new FilesWorld(['A', 'B']); await w.all();
    for (const f of ['.npmrc', 'Prod.ENV', 'certs/sign.pfx', '.ssh/config', 'infra/prod.tfvars']) w.write('A', f, 'secret');
    w.write('A', 'readme.md', 'hello');
    expect(await w.quiesce()).not.toBeNull();
    const tree = w.git('A', ['ls-tree', '-r', '--name-only', 'main']).split('\n');
    expect(tree).toEqual(['readme.md']);
    expect(w.files('B')).toEqual(['readme.md']);
    expect(w.read('A', '.npmrc')).toBe('secret');   // the sender's own copy is untouched
  });
});
