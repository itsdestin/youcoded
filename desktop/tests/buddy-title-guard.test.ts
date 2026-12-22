import { readFileSync, readdirSync, statSync } from 'fs';
import { join } from 'path';
import { describe, it, expect } from 'vitest';

/** The buddy window's NAME is a control channel: on Wayland the app renames it ("YC:mascot@480,900") and a
 *  desktop helper moves it. So the page's <title> must not overwrite it, and the title block must be
 *  registered BEFORE we set our own name. */

const MAIN = 'src/main/main.ts';
const WINDOW = 'src/main/app-window.ts'; // where every window is built
const RENDERER = 'src/renderer';

function src(rel: string): string {
  // Normalised to '\n': a Windows checkout has CRLF endings, and any line split or
  // multi-line comparison below silently stops matching without this.
  return readFileSync(join(__dirname, '..', rel), 'utf8').replace(/\r\n/g, '\n');
}

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const full = join(dir, entry);
    if (statSync(full).isDirectory()) return walk(full);
    return /\.tsx?$/.test(entry) ? [full] : [];
  });
}

describe('the buddy window’s name', () => {
  describe('nothing in the app renames a window from the page side', () => {
    const files = walk(join(__dirname, '..', RENDERER));

    it('scans a populated set of renderer files', () => {
      // A scan over an empty list passes silently and proves nothing.
      expect(files.length).toBeGreaterThan(100);
    });

    it('no screen anywhere sets document.title', () => {
      const offenders = files.flatMap((file) =>
        readFileSync(file, 'utf8').replace(/\r\n/g, '\n')
          .split('\n')
          .map((line, i) => ({ line, n: i + 1 }))
          .filter(({ line }) => /\bdocument\.title\s*=/.test(line))
          .map(({ line, n }) => `${file.split('/desktop/')[1]}:${n}  ${line.trim()}`),
      );
      expect(
        offenders,
        'setting document.title in a buddy window would overwrite the coordinates that move it',
      ).toEqual([]);
    });
  });

  describe('every buddy window blocks the page from renaming it', () => {
    const text = src(WINDOW);
    const lines = text.split('\n');

    it('the guard covers buddy windows, and no longer excludes them', () => {
      // The shape this replaced was `if (DEV_WINDOW_TITLE && !opts?.buddy)` —
      // dev-only, and explicitly NOT for the buddy, which is exactly backwards
      // for a window whose name is how it moves.
      expect(text).not.toContain('DEV_WINDOW_TITLE && !opts?.buddy');
      expect(text).toContain("if (opts?.buddy) {\n    win.on('page-title-updated', (e) => e.preventDefault());");
    });

    it('blocks the page BEFORE setting the name, in every branch', () => {
      const blocks = lines
        .map((line, i) => ({ line, i }))
        .filter(({ line }) => line.includes("win.on('page-title-updated'"));
      const sets = lines
        .map((line, i) => ({ line, i }))
        .filter(({ line }) => /^\s*win\.setTitle\(/.test(line));
      // One of each per branch: the buddy branch and the dev-window branch.
      expect(blocks).toHaveLength(2);
      expect(sets).toHaveLength(2);
      for (let k = 0; k < blocks.length; k++) {
        expect(sets[k].i, 'preventDefault must be registered before setTitle').toBeGreaterThan(blocks[k].i);
      }
    });

    it('a buddy window is born with its name, not given one later', () => {
      // The helper decides whether to watch a window the instant it appears. A
      // window born nameless is never watched — the buddy would show up and
      // then refuse to move, which is the whole bug this feature removes.
      expect(text).toContain('title: opts?.buddy ? (opts.buddyTitle ?? BUDDY_WINDOW_TITLE) : DEV_WINDOW_TITLE,');
    });

    it('the caption reaches the constructor from the window manager', () => {
      expect(src(MAIN)).toContain(
        'createBuddyWindow: (variant, { x, y, title }) => createAppWindow({ x, y, buddy: variant, buddyTitle: title }),',
      );
    });

    it('off Wayland the pinned name is exactly what the page would have set', () => {
      // So freezing it changes nothing anybody can see on Windows, macOS or X11.
      expect(text).toContain("const BUDDY_WINDOW_TITLE = 'YouCoded';");
      expect(src('src/renderer/index.html')).toContain('<title>YouCoded</title>');
    });
  });
});
