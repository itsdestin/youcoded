// The postinstall patch removing `gl.generateMipmap` from @xterm/addon-webgl (xterm.js PR
// #5987, unreleased in 0.19.0): on some Linux/Wayland GPU stacks the mip allocation fails and
// every glyph draws as a black box. Pins the transform on 0.19.0's CJS and ESM shapes, and
// the INSTALLED files, so a skipped postinstall or a changed bump fails CI.
// youcoded-dev/docs/archive/investigations/2026-08-27-terminal-black-glyphs-mipmap-driver.md
import { describe, expect, it } from 'vitest';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { patchXtermWebglSource, ADDON_LIB_FILES } = require('../scripts/patch-xterm-webgl-mipmap.js') as {
  patchXtermWebglSource: (text: string) => { text: string; status: 'patched' | 'already-patched' | 'not-found' };
  ADDON_LIB_FILES: string[];
};

// Verbatim from @xterm/addon-webgl@0.19.0 lib/addon-webgl.js (`_bindAtlasPageTexture`).
const CJS_SHAPE =
  'e.texParameteri(e.TEXTURE_2D,e.TEXTURE_WRAP_T,e.CLAMP_TO_EDGE),e.texImage2D(e.TEXTURE_2D,0,e.RGBA,e.RGBA,e.UNSIGNED_BYTE,t.pages[i].canvas),e.generateMipmap(e.TEXTURE_2D),this._atlasTextures[i].version=t.pages[i].version}';
// Verbatim from lib/addon-webgl.mjs — same code, different minified names.
const ESM_SHAPE =
  't.texParameteri(t.TEXTURE_2D,t.TEXTURE_WRAP_T,t.CLAMP_TO_EDGE),t.texImage2D(t.TEXTURE_2D,0,t.RGBA,t.RGBA,t.UNSIGNED_BYTE,n.pages[s].canvas),t.generateMipmap(t.TEXTURE_2D),this._atlasTextures[s].version=n.pages[s].version}';

describe('patchXtermWebglSource (upstream xterm.js #5987 applied to 0.19.0)', () => {
  it('drops generateMipmap and sets non-mipmapped LINEAR filters before the atlas upload (CJS names)', () => {
    const out = patchXtermWebglSource(CJS_SHAPE);
    expect(out.status).toBe('patched');
    expect(out.text).not.toContain('generateMipmap');
    // Filters must be set on the bound texture BEFORE texImage2D, exactly as upstream does.
    expect(out.text).toContain(
      'e.texParameteri(e.TEXTURE_2D,e.TEXTURE_MIN_FILTER,e.LINEAR),e.texParameteri(e.TEXTURE_2D,e.TEXTURE_MAG_FILTER,e.LINEAR),e.texImage2D(e.TEXTURE_2D,0,e.RGBA,e.RGBA,e.UNSIGNED_BYTE,t.pages[i].canvas),this._atlasTextures[i].version',
    );
  });

  it('handles the ESM build, whose minifier picked different variable names', () => {
    const out = patchXtermWebglSource(ESM_SHAPE);
    expect(out.status).toBe('patched');
    expect(out.text).not.toContain('generateMipmap');
    expect(out.text).toContain('t.texParameteri(t.TEXTURE_2D,t.TEXTURE_MIN_FILTER,t.LINEAR),t.texParameteri(t.TEXTURE_2D,t.TEXTURE_MAG_FILTER,t.LINEAR),t.texImage2D(');
  });

  it('is idempotent: a second run reports already-patched and changes nothing', () => {
    const once = patchXtermWebglSource(CJS_SHAPE);
    const twice = patchXtermWebglSource(once.text);
    expect(twice.status).toBe('already-patched');
    expect(twice.text).toBe(once.text);
  });

  it('leaves an unrecognised shape untouched and says so, rather than guessing', () => {
    const foreign = 'gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, page.canvas); gl.generateMipmap(gl.TEXTURE_2D);';
    const out = patchXtermWebglSource(foreign);
    expect(out.status).toBe('not-found');
    expect(out.text).toBe(foreign);
  });
});

describe('installed @xterm/addon-webgl is patched (postinstall ran)', () => {
  const addonDir = path.join(__dirname, '..', 'node_modules', '@xterm', 'addon-webgl');
  const version = (JSON.parse(fs.readFileSync(path.join(addonDir, 'package.json'), 'utf8')) as { version: string }).version;

  it('covers both entry points the bundlers can pick (main + module)', () => {
    expect(ADDON_LIB_FILES).toEqual(['lib/addon-webgl.js', 'lib/addon-webgl.mjs']);
  });

  for (const rel of ADDON_LIB_FILES) {
    it(`${rel} carries no generateMipmap and sets LINEAR filters on the atlas texture`, () => {
      const text = fs.readFileSync(path.join(addonDir, rel), 'utf8');
      expect(text, `${rel} still calls generateMipmap — run \`node scripts/patch-xterm-webgl-mipmap.js\` (postinstall)`).not.toContain('generateMipmap');
      expect(text).toMatch(/\.texParameteri\(\w+\.TEXTURE_2D,\w+\.TEXTURE_MIN_FILTER,\w+\.LINEAR\)/);
    });
  }

  it('the patch is retired the day a stable addon ≥ 0.20.0 ships (it carries the fix natively)', () => {
    // When a STABLE ≥ 0.20.0 is installed, delete the patch script, its postinstall hook and this
    // file; only this assertion will prompt you.
    const [major, minor] = version.split('.').map(Number);
    const isPrerelease = version.includes('-');
    expect(
      major === 0 && (minor < 20 || isPrerelease),
      `@xterm/addon-webgl ${version} contains upstream #5987 — remove the postinstall patch and this test`,
    ).toBe(true);
  });
});
