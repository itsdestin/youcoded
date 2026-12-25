// Task 19 (design 4.5): the frame inventory guard. Every place the renderer makes a frame is named here. A new one fails this
// test until someone decides which kind it is: a wall frame (untrusted script from its own address), Office (its own
// scheme), or the card thumbnail (scripts off). A plain `srcDoc=` scan would miss `iframe.srcdoc = ...`, so both are looked for.
import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src/renderer');
function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = path.join(dir, name);
    if (statSync(p).isDirectory()) { if (name !== 'dev') walk(p, out); }   // dev/ is the workbench, never shipped
    else if (/\.(tsx?|jsx?)$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(p);
  }
  return out;
}
const stripComments = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/([^:])\/\/.*$/gm, '$1');
const FRAME = /<iframe\b|\.srcdoc\b|\bsrcDoc\s*[=:]|createElement\(\s*['"]iframe|\.src\s*=\s*['"`]?(?:blob|data):|\bsrc=\{?['"`](?:blob|data):/i;

/** The ONLY files that may make a frame, and what each one is. */
const ALLOWED: Record<string, string> = {
  'components/pages/PageHost.tsx': 'wall: pages',
  'components/artifact-views/HtmlView.tsx': 'wall: HTML previews',
  'components/office/EditorFrame.tsx': 'office: its own scheme; on a phone its own port (office-phone-door.ts)',
  'components/office/office-availability.ts': 'office: fetches the editor\'s program files ahead, on a phone',
  'components/ArtifactThumbnail.tsx': 'thumbnail: sandbox="" (scripts off), its own policy',
};

describe('the renderer\'s frames', () => {
  const found = walk(root).filter((f) => FRAME.test(stripComments(readFileSync(f, 'utf8')))).map((f) => path.relative(root, f).split(path.sep).join('/'));
  it('are exactly the named ones', () => {
    expect(found.sort()).toEqual(Object.keys(ALLOWED).sort());
  });
  it('the two that frame untrusted script go through the wall hook (no frame of theirs is built straight from srcdoc)', () => {
    for (const f of ['components/pages/PageHost.tsx', 'components/artifact-views/HtmlView.tsx']) {
      const src = readFileSync(path.join(root, f), 'utf8');
      expect(src, f).toContain('useWallFrame(');
      expect(src, f).toContain('src: ');
    }
  });
  it('the thumbnail stays scripts-off (sandbox="" with no allow-scripts), the reason it may keep srcdoc', () => {
    const src = stripComments(readFileSync(path.join(root, 'components/ArtifactThumbnail.tsx'), 'utf8'));
    expect(src).toMatch(/sandbox=""/);
    expect(src).not.toMatch(/allow-scripts/);
  });
  it('the frames that run script never carry allow-same-origin', () => {
    for (const f of ['components/pages/PageHost.tsx', 'components/artifact-views/HtmlView.tsx']) expect(readFileSync(path.join(root, f), 'utf8'), f).not.toMatch(/sandbox="[^"]*allow-same-origin/);
  });
});
