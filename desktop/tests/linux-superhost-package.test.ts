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

  // WHY: naming our own install scripts REPLACES electron-builder's, which link /usr/bin/youcoded, load the AppArmor
  // profile (without it Ubuntu 24.04+ cannot start the app) and set up the sandbox. Ours must keep all of theirs.
  it.each([['after-install.sh', 'after-install.tpl'], ['after-remove.sh', 'after-remove.tpl']])('%s keeps every line of electron-builder\'s own %s', (ours, theirs) => {
    const code = (text: string) => text.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    const mine = code(read('linux', ours));
    expect(code(read('node_modules', 'app-builder-lib', 'templates', 'linux', theirs)).filter((l) => !mine.includes(l))).toEqual([]);
  });
  it('an upgrade removes nothing: rpm runs the old package\'s removal after the new install', () => {
    const first = read('linux', 'after-remove.sh').split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('#'));
    expect(first).toBe('case "$1" in 1|upgrade) exit 0 ;; esac');
  });
});
