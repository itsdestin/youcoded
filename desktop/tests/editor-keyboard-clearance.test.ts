// The iPhone keyboard covered Save/Cancel (and the editor's last lines) while editing a file in the session drawer.
// The page learns the keyboard's height as --kb-offset (hooks/useVisualViewport.ts); the drawer's floating Save/Cancel
// row and its content pane must both account for it. Source pin: rendering an editing drawer in jsdom has no keyboard.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

const src = readFileSync(join(__dirname, '..', 'src', 'renderer', 'components', 'SessionDrawer.tsx'), 'utf8');

describe('session drawer editing keeps clear of the keyboard', () => {
  it('lifts the Save/Cancel row by --kb-offset', () => {
    // The row sits at least 2.25rem (36px) up, higher when a strip under the file is taller, plus any bar over the file's foot, then above the keyboard.
    expect(src).toMatch(/const floatBottom = Math\.max\(36, footerHeight\);/);
    expect(src).toMatch(/bottom: `calc\(\$\{floatBottom \+ bannerLift\}px \+ var\(--kb-offset, 0px\)\)`/);
  });
  it('pads the content pane by --kb-offset while editing', () => {
    expect(src).toMatch(/editState\.editing \? \{ paddingBottom: 'var\(--kb-offset, 0px\)' \}/);
  });
});
