// What the Linux packages must give a bare server so `youcoded-superhost` starts at all.
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const read = (...p: string[]) => fs.readFileSync(path.join(__dirname, '..', ...p), 'utf8').replace(/\r/g, '');

describe('the Linux package on a server with no desktop', () => {
  it('the deb asks for every library the program needs, including the two electron-builder leaves out', () => {
    const deb = /\ndeb:\n((?: .*\n)+)/.exec(read('electron-builder.yml'))![1];
    for (const dep of ['libgtk-3-0', 'libnss3', 'libgbm1', 'libasound2t64 | libasound2']) expect(deb).toContain(`- ${dep}\n`);
  });
  it.each([['rpm', ['(mesa-libgbm or libgbm1)', '(alsa-lib or libasound2)', 'nss', 'gtk3']], ['pacman', ['mesa', 'alsa-lib', 'nss', 'gtk3']]])('the %s package asks for the graphics-buffer and sound libraries by that distribution\'s names', (kind, deps) => {
    const block = new RegExp(`\\n${kind}:\\n((?: .*\\n)+)`).exec(read('electron-builder.yml'))![1];
    for (const dep of deps) expect(block).toContain(`- ${dep}\n`);
  });
  it('the youcoded-superhost command drops an APPIMAGE left by some other program, so setup never copies that program', () => {
    expect(read('linux', 'youcoded-superhost')).toContain('exec env -u APPIMAGE ELECTRON_RUN_AS_NODE=1');
  });
});
