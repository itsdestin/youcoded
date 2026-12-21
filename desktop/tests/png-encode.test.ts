// Pictures become PNG files off the engine's thread (card #378): the encoder must give back exactly the same picture, a failed
// worker must fall back to the old route, and no new code may compress a picture on the engine.
import { describe, it, expect, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import { PNG } from 'pngjs';
import { encodePng } from '../src/main/png-encode-worker';
import { colourChunks, imageToPng } from '../src/main/png-encode';

// The real worker thread runs in these tests: the only stand-in is the compiled file, built here from the source next to the
// name the app asks for, so a renamed or broken worker fails instead of quietly using the slow route.
vi.mock('worker_threads', async (orig) => {
  const real: any = await orig();
  const f = await import('fs'), o = await import('os'), p = await import('path');
  const ts = (await import('typescript')).default;
  class Worker extends real.Worker {
    constructor(file: string, opts: any) {
      const js = ts.transpileModule(f.readFileSync(file.replace(/\.js$/, '.ts'), 'utf8'), { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
      const dir = f.mkdtempSync(p.join(o.tmpdir(), 'png-worker-'));
      const out = p.join(dir, 'w.cjs');
      f.writeFileSync(out, js);
      super(out, opts);
      this.once('exit', () => f.rmSync(dir, { recursive: true, force: true }));
    }
  }
  return { ...real, default: { ...real, Worker }, Worker };
});

const picture = (w: number, h: number, alpha: (i: number) => number) => {
  const bgra = new Uint8Array(w * h * 4);
  for (let p = 0; p < w * h; p++) {
    const a = alpha(p);
    // colours never exceed the opacity: that is what "multiplied by opacity" means
    bgra[p * 4] = (p * 7) % (a + 1); bgra[p * 4 + 1] = (p * 13) % (a + 1); bgra[p * 4 + 2] = (p * p) % (a + 1); bgra[p * 4 + 3] = a;
  }
  return bgra;
};

describe('encodePng', () => {
  it('gives back every pixel of a solid picture, red and blue the right way round', () => {
    const bgra = picture(37, 23, () => 255);
    const out = PNG.sync.read(encodePng({ bgra, width: 37, height: 23 }));
    expect([out.width, out.height]).toEqual([37, 23]);
    for (let i = 0; i < bgra.length; i += 4) expect([...out.data.subarray(i, i + 4)]).toEqual([bgra[i + 2], bgra[i + 1], bgra[i], 255]);
  });
  it('keeps see-through pixels, undoing the multiplication by opacity', () => {
    const alphas = [0, 1, 128, 200, 255];
    const bgra = picture(20, 10, (p) => alphas[p % 5]);
    const out = PNG.sync.read(encodePng({ bgra, width: 20, height: 10 }));
    for (let i = 0; i < bgra.length; i += 4) {
      const a = bgra[i + 3];
      const plain = (v: number) => (a === 0 ? 0 : Math.min(255, Math.round((v * 255) / a)));
      expect([...out.data.subarray(i, i + 4)]).toEqual([plain(bgra[i + 2]), plain(bgra[i + 1]), plain(bgra[i]), a]);
    }
  });
  it('refuses a size that does not match the pixels', () => {
    expect(() => encodePng({ bgra: new Uint8Array(16), width: 3, height: 2 })).toThrow();
  });
});

describe('imageToPng', () => {
  const image = (over = {}) => ({ toBitmap: () => Buffer.alloc(16, 255), getSize: () => ({ width: 2, height: 2 }), toPNG: vi.fn(() => Buffer.from('old')), crop: () => ({ toPNG: () => Buffer.alloc(0) }), ...over }) as any;
  it('really runs in a worker thread', async () => {
    const img = image();
    const out = PNG.sync.read(await imageToPng(img));
    expect([out.width, out.height, out.data[0]]).toEqual([2, 2, 255]);
    expect(img.toPNG).not.toHaveBeenCalled();
  });
  it('carries the colour description over, and nothing else', async () => {
    const piece = (type: string, n: number) => { const b = Buffer.alloc(12 + n, 7); b.writeUInt32BE(n, 0); b.write(type, 4, 'latin1'); return b; };
    const small = Buffer.concat([Buffer.alloc(8), piece('IHDR', 13), piece('iCCP', 30), piece('tEXt', 9), piece('IDAT', 5), piece('sRGB', 1)]);
    expect(colourChunks(small).equals(piece('iCCP', 30))).toBe(true);
    const png = encodePng({ bgra: new Uint8Array(4).fill(255), width: 1, height: 1, colour: colourChunks(small) });
    expect(png.indexOf('iCCP')).toBeLessThan(png.indexOf('IDAT'));
    expect(png.indexOf('iCCP')).toBeGreaterThan(0);
  });
  it('uses the background route and never the slow one', async () => {
    const img = image();
    expect((await imageToPng(img, async () => Buffer.from('new'))).toString()).toBe('new');
    expect(img.toPNG).not.toHaveBeenCalled();
  });
  it('still gives a picture when the background route fails or the size does not match', async () => {
    expect((await imageToPng(image(), async () => { throw new Error('x'); })).toString()).toBe('old');
    const encode = vi.fn();
    expect((await imageToPng(image({ getSize: () => ({ width: 1, height: 1 }) }), encode)).toString()).toBe('old');
    expect(encode).not.toHaveBeenCalled();
  });
});

it('nothing else in the engine compresses a picture on its own thread', () => {
  const root = path.join(__dirname, '../src/main');
  const callers = (fs.readdirSync(root, { recursive: true }) as string[])
    .filter((f) => f.endsWith('.ts') && /\.(toPNG|toDataURL)\(/.test(fs.readFileSync(path.join(root, f), 'utf8').replace(/\/\/.*$/gm, '')))
    .map((f) => f.split(path.sep).join('/'));
  expect(callers).toEqual(['png-encode.ts']); // (its own calls: a one-pixel picture, and the fallback)
  // use imageToPng() instead
});
