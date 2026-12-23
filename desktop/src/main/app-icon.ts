// app-icon.ts — which icon the RUNNING app hands the OS for its taskbar / Dock button.
// Runtime icon swaps (themes) must match what electron-builder.yml ships: macOS draws no
// tile, so an edge-to-edge image looks bigger than every other Dock icon.
import path from 'path';
import { nativeImage, type NativeImage } from 'electron';

// The share of the canvas Apple's grid gives the icon body; matches build-icons.mjs's
// icon-mac.svg, so a scaled theme icon sits exactly where the shipped one does.
export const MAC_ICON_SCALE = 0.8047;

/** The bundled default icon file for each platform. Mirrors electron-builder.yml. */
export function defaultAppIconFile(platform: NodeJS.Platform): string {
  // .ico on Windows: each small size is drawn from the vector; a shrunk PNG blurs.
  if (platform === 'win32') return 'icon.ico';
  if (platform === 'darwin') return 'icon-mac.png';
  return 'icon.png';
}

/** The default icon, loaded. Falls back to icon.png if the platform file will not load
 *  (e.g. an Electron build that cannot read .ico), so the app never ends up iconless. */
export function loadDefaultAppIcon(assetsDir: string, platform: NodeJS.Platform = process.platform): NativeImage {
  const img = nativeImage.createFromPath(path.join(assetsDir, defaultAppIconFile(platform)));
  return img.isEmpty() ? nativeImage.createFromPath(path.join(assetsDir, 'icon.png')) : img;
}

/** True when any visible pixel sits in the outer `band` of the canvas — i.e. the art runs
 *  edge to edge rather than already leaving Apple's margin. Works on raw 4-byte-per-pixel
 *  bitmaps; alpha is byte 3 in both BGRA and RGBA, so the channel order does not matter. */
export function reachesEdge(bitmap: Uint8Array, width: number, height: number, band = 0.05, alphaMin = 16): boolean {
  const bx = Math.max(1, Math.round(width * band));
  const by = Math.max(1, Math.round(height * band));
  for (let y = 0; y < height; y++) {
    const edgeRow = y < by || y >= height - by;
    for (let x = 0; x < width; x++) {
      if (!edgeRow && x >= bx && x < width - bx) { x = width - bx - 1; continue; } // skip the interior
      if (bitmap[(y * width + x) * 4 + 3] >= alphaMin) return true;
    }
  }
  return false;
}

/** Copy a smaller bitmap into the centre of a transparent canvas. */
export function centerOnCanvas(src: Uint8Array, sw: number, sh: number, cw: number, ch: number): Buffer {
  const out = Buffer.alloc(cw * ch * 4); // zero = fully transparent
  const ox = Math.floor((cw - sw) / 2);
  const oy = Math.floor((ch - sh) / 2);
  for (let y = 0; y < sh; y++) {
    out.set(src.subarray(y * sw * 4, (y + 1) * sw * 4), ((oy + y) * cw + ox) * 4);
  }
  return out;
}

/** The icon as the Mac Dock should show it. Art that runs edge to edge (the Windows tile, or a
 *  theme's square) is shrunk onto Apple's grid; art that already leaves the margin — like
 *  icon-mac.png — is returned untouched, so nothing is ever shrunk twice. */
export function fitForMacDock(img: NativeImage): NativeImage {
  const { width, height } = img.getSize();
  const bitmap = img.toBitmap();
  // A multi-resolution image can return a bitmap that is not width×height×4.
  if (!width || !height || bitmap.length !== width * height * 4) return img;
  if (!reachesEdge(bitmap, width, height)) return img;
  const scaled = img.resize({ width: Math.round(width * MAC_ICON_SCALE), height: Math.round(height * MAC_ICON_SCALE), quality: 'best' });
  const s = scaled.getSize();
  const sBitmap = scaled.toBitmap();
  if (sBitmap.length !== s.width * s.height * 4) return img;
  return nativeImage.createFromBitmap(centerOnCanvas(sBitmap, s.width, s.height, width, height), { width, height });
}

// ── The Mac Dock while a theme is on ──
// macOS 26 recolours only the bundled Liquid Glass icon; a swapped-in picture is flat. So per
// icon look, Tinted or unreadable leaves the bundled icon. Older Macs have no looks.
export type MacIconLook = 'default' | 'dark' | 'clear' | 'tinted' | 'unknown';
export type DockChoice = 'bundle' | 'app' | 'glass';

export function chooseDockIcon(look: MacIconLook, hasTheme: boolean, hasGlass: boolean): DockChoice {
  if (!hasTheme) return 'bundle';
  if (look === 'default') return 'app';
  if (look === 'dark' || look === 'clear') return hasGlass ? 'glass' : 'app';
  return 'bundle';
}

/** macOS 26 is Darwin 25. `os.release()` gives the Darwin version. */
export function hasLiquidGlass(darwinRelease: string): boolean {
  return parseInt(darwinRelease, 10) >= 25;
}
