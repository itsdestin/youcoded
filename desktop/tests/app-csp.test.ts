// Pins audit F4: the main page carries a Content-Security-Policy, stamped in by the build.
import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { ANDROID_WALL_PROVEN } from '../src/shared/android-wall';
import { buildAppCsp } from '../src/shared/app-csp';

const dir = (name: string) => buildAppCsp().split(';').map((d) => d.trim()).find((d) => d.startsWith(name + ' ')) ?? '';

describe('app Content-Security-Policy', () => {
  it('shuts the doors that only exist to send data or run plugins', () => {
    expect(dir('object-src')).toBe("object-src 'none'");
    expect(dir('form-action')).toBe("form-action 'none'");
    expect(dir('default-src')).toBe("default-src 'self'");
  });
  it('lets the page call only itself, its local files, a phone/second-computer socket and the Worker', () => {
    const c = dir('connect-src');
    expect(c).toContain("'self'");
    expect(c).toContain('https://api.youcoded.ai');
    expect(c).toContain('ws:');
    expect(c).toContain('wss:');
    // No blanket web access for fetch/XHR.
    expect(c.split(/\s+/)).not.toContain('https:');
    expect(c.split(/\s+/)).not.toContain('http:');
    expect(c).not.toContain('*');
  });
  it('only the workbench (never shipped) may reach local practice servers', () => {
    // The shipped page may FRAME the phone's own loopback (the Android app's wall, task 20) but never fetch from it, and never names localhost.
    expect(dir('connect-src')).not.toMatch(/127\.0\.0\.1|localhost/);
    expect(buildAppCsp()).not.toMatch(/localhost/);
    expect(buildAppCsp({ workbench: true })).toMatch(/connect-src [^;]*http:\/\/127\.0\.0\.1:\*/);
    expect(buildAppCsp({ workbench: true })).toMatch(/frame-src [^;]*http:\/\/127\.0\.0\.1:\*/);
  });
  it('keeps what theme backgrounds, chat pictures, sounds and previews need', () => {
    expect(dir('img-src')).toMatch(/theme-asset:/);
    expect(dir('img-src')).toMatch(/\bhttps:/);
    expect(dir('img-src')).toMatch(/\bfile:/);       // attachment chips
    expect(dir('img-src')).toMatch(/\bdata:/);
    expect(dir('media-src')).toMatch(/\bfile:/);     // custom sounds
    expect(dir('frame-src')).toMatch(/\boffice:/);   // the document editor
    expect(dir('worker-src')).toMatch(/blob:/);
  });
  it('documents why script-src is still open (srcdoc frames inherit it)', () => {
    // If someone tightens script-src without moving the preview/Pages frames off srcdoc, every preview and page dies silently.
    const src = fs.readFileSync(path.resolve(__dirname, '../src/shared/app-csp.ts'), 'utf8');
    expect(src).toMatch(/INHERITS/);
    expect(dir('script-src')).toContain("'unsafe-inline'");
  });
  it('is stamped into index.html by the build, except in the public landing-page demo', () => {
    const cfg = fs.readFileSync(path.resolve(__dirname, '../vite.config.ts'), 'utf8');
    expect(cfg).toContain("import { buildAppCsp } from './src/shared/app-csp'");
    expect(cfg).toMatch(/plugins: \[[^\]]*appContentSecurityPolicy/);
    expect(cfg).toMatch(/VITE_WORKBENCH === '1'/);
    // The source page itself must not carry a second, hand-edited copy that could drift.
    const html = fs.readFileSync(path.resolve(__dirname, '../src/renderer/index.html'), 'utf8');
    expect(html).not.toMatch(/Content-Security-Policy/i);
  });
});

describe('the wall origin (pages sharing task 20)', () => {
  it('a phone browser\'s header names exactly one wall origin and the bundled page names the loopback only', () => {
    const header = buildAppCsp({ wallOrigin: 'http://100.64.0.9:10900' });
    expect(header).toMatch(/frame-src [^;]*http:\/\/100\.64\.0\.9:10900/);
    expect(header).not.toMatch(/127\.0\.0\.1/);
    // Review 3, finding 8: the default (desktop window, a phone's browser with its wall down) names no loopback frame source at all.
    expect(buildAppCsp()).not.toMatch(/127\.0\.0\.1/);
  });
  it('the loopback frame source belongs to the Android build only, and only once the Android wall is proven', () => {
    // While ANDROID_WALL_PROVEN is false even the Android build names none. (When it is flipped, this test must say so: that is the point.)
    expect(ANDROID_WALL_PROVEN).toBe(false);
    expect(buildAppCsp({ androidWall: true })).not.toMatch(/127\.0\.0\.1/);
  });
  // Review 3, finding 3: a walled page can navigate its OWN frame, and the browser checks that navigation against the frame-src of the page
  // that holds the frame. With `https:` in that list a hostile page sends what it read to any https address; with only the wall origin it cannot.
  it('a phone may show the Office editor: a browser at the exact addresses, the phone apps at any http one (they reach only Tailscale)', () => {
    const frames = (o: Parameters<typeof buildAppCsp>[0]) => buildAppCsp(o).split(';').map((d) => d.trim()).find((d) => d.startsWith('frame-src'))!.split(/\s+/);
    const browser = frames({ wallOrigin: 'http://100.64.0.9:10900', officeOrigins: ['http://100.64.0.9:9920'] });
    expect(browser).toContain('http://100.64.0.9:9920');
    expect(browser).not.toContain('http:');
    expect(frames({ phoneApp: true })).toContain('http:');
    expect(frames({})).not.toContain('http:');
    for (const script of ['../../scripts/build-web-ui.sh', '../../ios/build-resources.sh']) expect(fs.readFileSync(path.resolve(__dirname, script), 'utf8')).toMatch(/YC_CSP_PHONE_APP=1 .*npm run build:web/);
  });

  it('a phone browser\'s header lets its frames go ONLY to the wall origin (no https:, no other scheme but the app\'s own)', () => {
    const fs = buildAppCsp({ wallOrigin: 'http://100.64.0.9:10900' }).split(';').map((d) => d.trim()).find((d) => d.startsWith('frame-src'))!;
    expect(fs.split(/\s+/)).not.toContain('https:');
    expect(fs.split(/\s+/)).not.toContain('http:');
    expect(fs).toContain('http://100.64.0.9:10900');
  });
});

describe('the candidate policy (pages sharing task 21: report-only, not enforced)', () => {
  const parts = (s: string) => s.split(';').map((d) => d.trim());
  it('differs from the shipped policy in script-src ONLY, and shipped script-src stays wide until Android and the workbench stop inheriting it', () => {
    const a = parts(buildAppCsp()), b = parts(buildAppCsp({ candidate: true }));
    expect(b.filter((d) => !a.includes(d))).toEqual(["script-src 'self'"]);
    expect(a.filter((d) => !b.includes(d))).toHaveLength(1);
    expect(a.find((d) => d.startsWith('script-src'))).toMatch(/'unsafe-inline' 'unsafe-eval'/);
  });
});
