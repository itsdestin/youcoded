// The iPhone source bundle (ios/source-bundle/): the pure parts, on fixtures taken from the real Alpine 3.24.4 image and
// unkernel 0.3.0-261211-8c60aa6. WHY: the GPL source offer depends on these reading the right packages and licences; a
// parser that quietly skipped BusyBox would leave a bundle that looks complete and is not (legal review 2026-12-21, item 1).
import { describe, expect, it } from 'vitest';
import {
  commitOfGitArchive, copyleftFamilies, diffPackageSets, expandPins, groupOrigins, MAX_ASSET_BYTES, oversizedAssets,
  parseApkbuildSources, parseApkDb, parseEnvFile, parsePkginfo, parseShellPins, reconcilePackages, renderReadme, sourceTag,
} from '../../ios/source-bundle/lib.mjs';
import { iosSourceTag } from '../src/shared/ios-source';

const DB = `C:Q1
P:busybox
V:1.37.0-r31
o:busybox
L:GPL-2.0-only
c:c3ef5d10e6ef6528852c51f0564963e2f8c1be19
F:bin
R:busybox

C:Q2
P:ssl_client
V:1.37.0-r31
o:busybox
L:GPL-2.0-only
c:c3ef5d10e6ef6528852c51f0564963e2f8c1be19

C:Q3
P:musl
V:1.2.6-r3
o:musl
L:MIT
c:8f79d39391b46d6dbf1800fb68b8212a21d5ee2e

C:Q4
P:ca-certificates-bundle
V:20261020-r0
o:ca-certificates
L:MPL-2.0 AND MIT
c:e78f5987166c6ffbe23f6472e2e8f040298fe2da
`;

describe('reading the image', () => {
  it('reads packages, origins, licences and the aports commit', () => {
    const p = parseApkDb(DB);
    expect(p.map((x) => x.name)).toEqual(['busybox', 'ssl_client', 'musl', 'ca-certificates-bundle']);
    expect(p[0]).toMatchObject({ version: '1.37.0-r31', origin: 'busybox', license: 'GPL-2.0-only', commit: 'c3ef5d10e6ef6528852c51f0564963e2f8c1be19' });
  });
  it('groups by origin and marks which need source', () => {
    const g = groupOrigins(parseApkDb(DB));
    expect(g.map((x) => [x.origin, x.copyleft, x.packages.length])).toEqual([['busybox', true, 2], ['ca-certificates', true, 1], ['musl', false, 1]]);
  });
  it('tells GPL, LGPL and MPL apart, and leaves permissive licences alone', () => {
    expect(copyleftFamilies('MIT AND BSD-2-Clause AND GPL-2.0-or-later')).toEqual(['GPL']);
    expect(copyleftFamilies('LGPL-2.1-or-later')).toEqual(['LGPL']);
    expect(copyleftFamilies('MPL-2.0 AND MIT')).toEqual(['MPL']);
    expect(copyleftFamilies('MIT')).toEqual([]);
    expect(copyleftFamilies('Apache-2.0')).toEqual([]);
  });
  it('reads an apk\'s own .PKGINFO', () => {
    expect(parsePkginfo('pkgname = busybox-static\npkgver = 1.37.0-r32\norigin = busybox\ncommit = b52c\nlicense = GPL-2.0-only\n')).toMatchObject({ name: 'busybox-static', origin: 'busybox', commit: 'b52c' });
  });
  it('shows what differs between the image and its recipe', () => {
    const a = parseApkDb(DB); const b = a.slice(1);
    expect(diffPackageSets(a, b)).toEqual({ onlyInFirst: ['busybox-1.37.0-r31'], onlyInSecond: [] });
  });
});

describe('image versus recipe', () => {
  const image = parseApkDb(DB);
  const bbStatic = { name: 'busybox-static', version: '1.37.0-r32', origin: 'busybox', license: 'GPL-2.0-only', commit: 'b52c', url: '' };
  it('busybox-static is never in the image, so it alone is no disagreement, and it is still listed', () => {
    const r = reconcilePackages(image, [...image, bbStatic]);
    expect(r.disagreement).toBeNull();
    expect(r.packages.map((p: any) => p.name)).toContain('busybox-static');
  });
  it('a real extra package on either side is reported', () => {
    const extra = { ...bbStatic, name: 'curl', version: '8.0-r0' };
    expect(reconcilePackages(image, [...image, bbStatic, extra]).disagreement).toEqual({ onlyInFirst: [], onlyInSecond: ['curl-8.0-r0'] });
    expect(reconcilePackages([...image, extra], [...image, bbStatic]).disagreement).toEqual({ onlyInFirst: ['curl-8.0-r0'], onlyInSecond: [] });
  });
});

describe('reading unkernel\'s pins', () => {
  const PINS = `# comment
ALPINE_VERSION=3.24.4
ALPINE_TARBALL_NAME="alpine-minirootfs-$ALPINE_VERSION-aarch64.tar.gz"
ALPINE_URL="https://dl-cdn.alpinelinux.org/alpine/v\${ALPINE_VERSION%.*}/releases/aarch64/$ALPINE_TARBALL_NAME"
ALPINE_APKS="
doas-6.8.2-r8.apk 7d35
doas-sudo-shim-0.2.0-r0.apk 731e
"
`;
  it('expands the variables and keeps the multi-line list', () => {
    const v = expandPins(parseShellPins(PINS));
    expect(v.ALPINE_URL).toBe('https://dl-cdn.alpinelinux.org/alpine/v3.24/releases/aarch64/alpine-minirootfs-3.24.4-aarch64.tar.gz');
    expect(v.ALPINE_APKS.split('\n').filter((l: string) => l.trim())).toEqual(['doas-6.8.2-r8.apk 7d35', 'doas-sudo-shim-0.2.0-r0.apk 731e']);
  });
  it('refuses a line it does not understand, so a changed recipe stops the bundle', () => {
    expect(() => parseShellPins('if true; then X=1; fi')).toThrow(/cannot read/);
  });
  it('reads pins.env', () => {
    expect(parseEnvFile('# x\nA=1\nB="two"\n')).toEqual({ A: '1', B: 'two' });
  });
});

describe('reading an APKBUILD', () => {
  const sums = `${'a'.repeat(128)}  busybox-1.37.0.tar.bz2\n${'b'.repeat(128)}  0001-fix.patch\n${'c'.repeat(128)}  renamed.tar.gz\n`;
  it('splits upstream downloads from recipe files, and honours name::url', () => {
    const r = parseApkbuildSources('https://busybox.net/downloads/busybox-1.37.0.tar.bz2\n\t0001-fix.patch\n\trenamed.tar.gz::https://x.example/v1.tar.gz', sums);
    expect(r).toEqual([
      { file: 'busybox-1.37.0.tar.bz2', url: 'https://busybox.net/downloads/busybox-1.37.0.tar.bz2', sha512: 'a'.repeat(128) },
      { file: '0001-fix.patch', url: null, sha512: 'b'.repeat(128) },
      { file: 'renamed.tar.gz', url: 'https://x.example/v1.tar.gz', sha512: 'c'.repeat(128) },
    ]);
  });
  it('fails when a source has no checksum', () => {
    expect(() => parseApkbuildSources('https://x.example/a.tar.gz', '')).toThrow(/no sha512sums/);
  });
});

describe('the kernel tarball and the size limit', () => {
  it('reads the commit git writes into a snapshot', () => {
    const head = `pax_global_header\x0052 comment=5c986616994475d0e5f56f22dfddd2fadcd2c07b\n`;
    expect(commitOfGitArchive(Buffer.from(head))).toBe('5c986616994475d0e5f56f22dfddd2fadcd2c07b');
    expect(commitOfGitArchive(Buffer.from('nothing here'))).toBeNull();
  });
  it('names any file too big for one GitHub release asset', () => {
    expect(oversizedAssets([{ name: 'a', bytes: 5 }, { name: 'big', bytes: MAX_ASSET_BYTES + 1 }])).toEqual(['big']);
    expect(MAX_ASSET_BYTES).toBeLessThan(2 * 1024 ** 3);
  });
});

describe('the README', () => {
  const groups = groupOrigins(parseApkDb(DB)).map((g) => ({ ...g, file: `alpine-${g.origin}-source.tar.gz` }));
  const readme = renderReadme({
    version: '1.4.0', build: '57', repoSha: 'abc', repoUrl: 'https://github.com/itsdestin/youcoded', unkernelFile: 'unkernel-src.tar.gz',
    unkernel: { version: '0.3.0-261211-8c60aa6', commit: '8c60aa6', wasmSha256: 'f00d' }, kernel: { version: 'v7.3.8', commit: '5c98', file: 'linux-5c98.tar.gz' },
    packages: groups, packageSource: 'recipe', notes: [], pyodide: { version: '314.0.8', file: 'pyodide.tar.gz' },
    files: [{ name: 'linux-5c98.tar.gz', bytes: 1048576, sha256: 'ab', what: 'kernel' }],
  });
  it('names every part, its licence, its file and the three-year promise', () => {
    for (const s of ['Linux v7.3.8', 'linux-5c98.tar.gz', 'f00d', 'busybox 1.37.0-r31, ssl_client 1.37.0-r31', 'MPL-2.0 AND MIT', 'alpine-busybox-source.tar.gz', 'at least three years', 'Pyodide 314.0.8', 'rebuilt from the recipe']) expect(readme).toContain(s);
    expect(readme).toMatch(/musl.*not copyleft, not included/);
  });
});

describe('the release name', () => {
  it('is the same in the script and the About screen\'s link', () => {
    expect(sourceTag('1.4.0', '57')).toBe('ios-source-1.4.0-57');
    expect(iosSourceTag('1.4.0', '57')).toBe(sourceTag('1.4.0', '57'));
  });
});
