#!/usr/bin/env node
// Every app, installer, tray and Android icon, and the themes' icons, from ONE drawing
// (scripts/icons/brand-icons.html), so platforms cannot drift.
//   node scripts/build-icons.mjs [--linux-only] [--themes <wecoded-themes dir>] [--site docs/brand]
// Needs google-chrome-stable (or CHROME=), rsvg-convert, magick, python3 with Pillow. Chrome draws
// the glass effects; 16-48px use a drawing with bigger eyes. Outside desktop/, which ships its scripts.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PAGE = path.join(ROOT, 'scripts', 'icons', 'brand-icons.html');
const ASSETS = path.join(ROOT, 'desktop', 'assets');
const RES = path.join(ROOT, 'app', 'src', 'main', 'res');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'youcoded-icons-'));
const ALERT = '#E5484D';

// Marketplace themes that get their own icons. Cotton Candy Sky is left out on purpose: the default
// icon is drawn from its picture, so it simply wears the default (and keeps the Mac's Liquid Glass).
const THEMES = ['golden-sunbreak', 'meadow-mist', 'strawberry-kitty', 'kuromi-dreamer', 'devils-garden', 'halftone-dimension', 'morning-rounds'];

const CHROME = process.env.CHROME || ['google-chrome-stable', 'google-chrome', 'chromium', 'chromium-browser']
  .find((b) => { try { execFileSync('which', [b], { stdio: 'ignore' }); return true; } catch { return false; } });
if (!CHROME) throw new Error('no Chrome found — set CHROME=/path/to/chrome');

let shots = 0;
// Screenshot one icon. `small` draws the bigger eyes meant for 16–48px.
function shoot(icon, theme, px, small = false) {
  const out = path.join(TMP, `${icon}-${theme}-${px}${small ? '-s' : ''}-${shots++}.png`);
  const url = `file://${PAGE}?i=${icon}&t=${theme}&px=${px}${small ? '&small=1' : ''}`;
  execFileSync(CHROME, ['--headless=new', '--hide-scrollbars', '--force-device-scale-factor=1', `--window-size=${px},${px}`,
    '--default-background-color=00000000', '--virtual-time-budget=5000', '--allow-file-access-from-files',
    `--user-data-dir=${fs.mkdtempSync(path.join(TMP, 'chrome-'))}`, `--screenshot=${out}`, url], { stdio: 'ignore' });
  if (!fs.existsSync(out)) throw new Error(`Chrome wrote no picture for ${icon}/${theme}`);
  return out;
}
const resize = (src, px, out) => { execFileSync('magick', [src, '-filter', 'Lanczos', '-resize', `${px}x${px}`, out]); return out; };
// One icon at every size: big sizes shrunk from a 1024 drawing, ≤48px from the small drawing.
function sizes(icon, theme, list) {
  const big = shoot(icon, theme, 1024), small = shoot(icon, theme, 512, true);
  return Object.fromEntries(list.map((px) => [px, resize(px <= 48 ? small : big, px, path.join(TMP, `${icon}-${theme}-${px}-${shots++}.png`))]));
}
// Keep 1024 too: existing absolute launcher links must survive an upgrade.
const LINUX_SIZES = [16, 24, 32, 48, 64, 96, 128, 256, 512, 1024];
function linuxIcons(app) {
  // WHY explicit sizes: electron-builder passes a lone PNG through without making smaller
  // copies, and standard hicolor indexes do not include our 1024px window icon's directory.
  const dir = path.join(ASSETS, 'icons');
  fs.mkdirSync(dir, { recursive: true });
  for (const px of LINUX_SIZES) fs.copyFileSync(app[px], path.join(dir, `${px}x${px}.png`));
}
const ico = (pngs, out) => execFileSync('magick', [...pngs, out]);
function icns(pngs, out) {
  execFileSync('python3', ['-c',
    'import sys; from PIL import Image\n'
    + 'imgs = [Image.open(p) for p in sys.argv[2:]]\n'
    + 'imgs[0].save(sys.argv[1], format="ICNS", append_images=imgs[1:])', out, ...pngs]);
}
// Apple's grid: macOS draws no tile of its own, so an edge-to-edge square looks oversized in the Dock.
// 0.8047 matches desktop/src/main/app-icon.ts MAC_ICON_SCALE.
const onMacGrid = (src, px, out) => {
  execFileSync('magick', [src, '-filter', 'Lanczos', '-resize', `${Math.round(px * 0.8047)}x`, '-background', 'none', '-gravity', 'center', '-extent', `${px}x${px}`, out]);
  return out;
};
// The red "needs you" dot, top-right, with a white ring so it reads on dark and light bars.
const withDot = (src, px, out) => {
  const r = px * 0.17, cx = px - r - px * 0.02, cy = r + px * 0.02;
  execFileSync('magick', [src, '-fill', ALERT, '-stroke', 'white', '-strokewidth', String(Math.max(1, px * 0.045)),
    '-draw', `circle ${cx},${cy} ${cx + r},${cy}`, out]);
  return out;
};

// Tray (Windows, Linux): the app icon itself, shrunk (round 27, pick C), plus its alert twin.
// 32px base + @2x: the OS downsizes for its bar, and Linux panels (22–24px) would blur a 16px base.
function trayIcons(theme, dir, prefix = 'tray') {
  const s = sizes('app', theme, [32, 64]);
  for (const [suffix, px] of [['', 32], ['@2x', 64]]) {
    fs.copyFileSync(s[px], path.join(dir, `${prefix}${suffix}.png`));
    withDot(s[px], px, path.join(dir, `${prefix}-alert${suffix}.png`));
  }
}

// Mac menu-bar icon, one colour. A name ending in "Template" makes macOS tint it.
function templateSvg(dot, ink = '#000') {
  const E = [[4.3, 5.2], [9.7, 4.9]];
  return `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="-0.5 -2.5 15 15">
  <defs><mask id="ring"><rect width="14" height="12" rx="4" fill="#fff"/><rect x="1.15" y="1.15" width="11.7" height="9.7" rx="2.95" fill="#000"/></mask>
  <mask id="spark"><rect x="-1" y="-3" width="16" height="16" fill="#fff"/>${E.map(([x, y]) => `<circle cx="${x + .55}" cy="${y - .9}" r=".62" fill="#000"/>`).join('')}</mask></defs>
  <rect width="14" height="12" rx="4" fill="${ink}" mask="url(#ring)"/>
  <g mask="url(#spark)">${E.map(([x, y]) => `<ellipse cx="${x}" cy="${y}" rx="1.6" ry="2.2" fill="${ink}"/>`).join('')}</g>
  <path d="M5.6 8.35 Q7 8 8.4 8.35 Q8.9 8.5 8.7 8.95 Q8 10.25 7 10.25 Q6 10.25 5.3 8.95 Q5.1 8.5 5.6 8.35Z" fill="${ink}"/>
  ${dot ? `<circle cx="12.6" cy="-0.6" r="2.1" fill="${ink}"/>` : ''}
</svg>`;
}
/**
 * Android themed icon: a solid face with features cut out, because One UI draws it light-on-colour
 * and an outline turns the eyes into pale blobs.
 */
function solidFaceSvg(ink = '#fff') {
  const E = [[4.3, 5.2], [9.7, 4.9]];
  return `<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="-0.5 -1.5 15 15">
  <defs><mask id="cut"><rect x="-1" y="-3" width="16" height="16" fill="#fff"/>
  ${E.map(([x, y]) => `<ellipse cx="${x}" cy="${y}" rx="1.6" ry="2.2" fill="#000"/>`).join('')}
  <path d="M5.6 8.35 Q7 8 8.4 8.35 Q8.9 8.5 8.7 8.95 Q8 10.25 7 10.25 Q6 10.25 5.3 8.95 Q5.1 8.5 5.6 8.35Z" fill="#000"/>
  ${E.map(([x, y]) => `<circle cx="${x + .55}" cy="${y - .9}" r=".62" fill="#fff"/>`).join('')}</mask></defs>
  <rect width="14" height="12" rx="4" fill="${ink}" mask="url(#cut)"/>
</svg>`;
}
function macTrayIcons() {
  for (const [name, dot] of [['tray-macTemplate', false], ['tray-alert-macTemplate', true]]) {
    const svgPath = path.join(TMP, `${name}.svg`);
    fs.writeFileSync(svgPath, templateSvg(dot));
    for (const [suffix, px] of [['', 18], ['@2x', 36]]) {
      execFileSync('rsvg-convert', ['-w', String(px), '-h', String(px), svgPath, '-o', path.join(ASSETS, `${name}${suffix}.png`)]);
    }
  }
}

// macOS 26 Icon Composer layers; macOS draws the glass and tints it.
function liquidGlass() {
  const dir = path.join(ASSETS, 'icon.icon');
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.join(dir, 'Assets'), { recursive: true });
  fs.copyFileSync(shoot('features', 'default', 1024), path.join(dir, 'Assets', 'features.png'));
  fs.copyFileSync(shoot('panel', 'default', 1024), path.join(dir, 'Assets', 'face.png'));
  const layer = (name, glass) => ({ glass, hidden: false, 'image-name': `${name}.png`, name, position: { scale: 1, 'translation-in-points': [0, 0] } });
  const group = (l) => ({ 'blur-material': null, layers: [l], lighting: 'individual', shadow: { kind: 'neutral', opacity: 0.5 }, specular: true, translucency: { enabled: false, value: 0 } });
  const json = {
    // The white-lavender tile, the middle of the approved frost gradient (#FBF6FD → #E9DCF2).
    fill: { solid: 'srgb:0.95294,0.92157,0.97255,1.00000' },
    // First group is drawn in front: the eyes and smile sit on the face.
    groups: [group(layer('features', false)), group(layer('face', true))],
    'supported-platforms': { squares: ['macOS'] },
  };
  fs.writeFileSync(path.join(dir, 'icon.json'), JSON.stringify(json, null, 2) + '\n');
}

// Android adaptive icon: only the centre 66dp of 108 is safe, so the panel is 60dp wide.
const MONO_DP = 50;
function android() {
  const DENSITIES = { mdpi: 1, hdpi: 1.5, xhdpi: 2, xxhdpi: 3, xxxhdpi: 4 };
  const face = shoot('face', 'default', 1024);
  // Monochrome (Android 13 themed icons) reads ALPHA only: the solid face (solidFaceSvg — why there).
  const monoSvg = path.join(TMP, 'mono.svg');
  fs.writeFileSync(monoSvg, solidFaceSvg('#fff'));
  for (const [bucket, scale] of Object.entries(DENSITIES)) {
    const dir = path.join(RES, `mipmap-${bucket}`), px = Math.round(108 * scale), facePx = Math.round(64 * scale);
    fs.mkdirSync(dir, { recursive: true });
    execFileSync('magick', [face, '-filter', 'Lanczos', '-resize', `${facePx}x${facePx}`, '-background', 'none', '-gravity', 'center', '-extent', `${px}x${px}`,
      path.join(dir, 'ic_launcher_foreground.png')]);
    const mono = path.join(TMP, `mono-${bucket}.png`);
    // 50dp, not the full 66dp safe zone: themed glyphs on a home screen sit at about half the tile (Destin,
    // 2026-10-15: at 66dp the face's outline nearly touched the tile's edge).
    execFileSync('rsvg-convert', ['-w', String(Math.round(MONO_DP * scale)), '-h', String(Math.round(MONO_DP * scale)), monoSvg, '-o', mono]);
    execFileSync('magick', [mono, '-background', 'none', '-gravity', 'center', '-extent', `${px}x${px}`, path.join(dir, 'ic_launcher_monochrome.png')]);
  }
}

// ── Each marketplace theme's icon set ──
// Written into the theme's own folder so it ships with a normal theme update; the theme's
// manifest.json names them (appIcon + appIconVariants — see desktop/src/renderer/themes/theme-types.ts).
function themeIcons(themesDir) {
  for (const slug of THEMES) {
    const dir = path.join(themesDir, 'themes', slug, 'assets', 'app-icon');
    if (!fs.existsSync(path.dirname(dir))) throw new Error(`no theme folder for ${slug} in ${themesDir}`);
    fs.mkdirSync(dir, { recursive: true });
    const s = sizes('app', slug, [16, 20, 24, 32, 40, 48, 64, 128, 256, 512]);
    fs.copyFileSync(s[512], path.join(dir, 'app.png'));
    ico([16, 20, 24, 32, 40, 48, 64, 128, 256].map((px) => s[px]), path.join(dir, 'app.ico'));
    resize(shoot('glass', slug, 1024), 512, path.join(dir, 'glass.png'));
    trayIcons(slug, dir);
    process.stdout.write(`${slug} `);
  }
  console.log();
}

// The website's per-theme icons, <slug>-<px>.png ("default" covers the built-ins).
function siteIcons(dir) {
  fs.mkdirSync(dir, { recursive: true });
  // Morning Rounds is not one of the site's themes (docs/index.html THEMES), so it gets no files.
  for (const slug of ['default', ...THEMES.filter((t) => t !== 'morning-rounds')]) {
    const s = sizes('app', slug, [32, 128, 180]);
    for (const px of [32, 128]) fs.copyFileSync(s[px], path.join(dir, `${slug}-${px}.png`));
    if (slug === 'default') fs.copyFileSync(s[180], path.join(dir, 'apple-touch-icon.png'));
    process.stdout.write(`${slug} `);
  }
  console.log();
}

const themesArg = process.argv.indexOf('--themes');
const siteArg = process.argv.indexOf('--site');
const themesOnly = process.argv.includes('--themes-only') || siteArg > 0;
const linuxOnly = process.argv.includes('--linux-only');
if (linuxOnly) {
  // WHY a narrow mode: fixing Linux packaging must not regenerate other platforms' assets.
  linuxIcons(sizes('app', 'default', LINUX_SIZES));
  console.log('icons written: desktop/assets/icons (Linux only)');
}
if (!themesOnly && !linuxOnly) {
  const app = sizes('app', 'default', [16, 20, 24, 32, 40, 48, 64, 96, 128, 256, 512, 1024]);
  linuxIcons(app);
  fs.copyFileSync(app[1024], path.join(ASSETS, 'icon.png'));
  ico([16, 20, 24, 32, 40, 48, 64, 128, 256].map((px) => app[px]), path.join(ASSETS, 'icon.ico'));
  // WHY a PNG twin of the Mac icon: on macOS before 26 the running app swaps the Dock icon per theme
  // and needs a Dock-sized default it can read; nativeImage reads PNG everywhere, not .icns.
  onMacGrid(app[1024], 1024, path.join(ASSETS, 'icon-mac.png'));
  icns([1024, 512, 256, 128, 64, 32, 16].map((px) => onMacGrid(app[px], px, path.join(TMP, `mac-${px}.png`))), path.join(ASSETS, 'icon-mac.icns'));
  const inst = sizes('installer', 'default', [16, 20, 24, 32, 40, 48, 64, 128, 256, 512, 1024]);
  ico([16, 20, 24, 32, 40, 48, 64, 128, 256].map((px) => inst[px]), path.join(ASSETS, 'installer-icon.ico'));
  icns([1024, 512, 256, 128, 64, 32, 16].map((px) => onMacGrid(inst[px], px, path.join(TMP, `imac-${px}.png`))), path.join(ASSETS, 'installer-icon.icns'));
  trayIcons('default', ASSETS);
  macTrayIcons();
  liquidGlass();
  android();
  console.log('icons written: desktop/assets + app/src/main/res/mipmap-*');
}
if (themesArg > 0) themeIcons(path.resolve(process.argv[themesArg + 1]));
if (siteArg > 0) siteIcons(path.resolve(process.argv[siteArg + 1]));
fs.rmSync(TMP, { recursive: true, force: true });
