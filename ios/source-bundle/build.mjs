// build.mjs — makes one iPhone build's "source bundle" (the exact source of every GPL/LGPL/MPL part in the app).
//
//   node ios/source-bundle/build.mjs --out <dir> --version 1.4.0 --build 57 --repo-sha <sha> [--repo-url <url>]
//
// Run by the `source` job of .github/workflows/ios-testflight.yml; the files it leaves in <dir> are attached to the
// GitHub release `ios-source-<version>-<build>`. Needs network, node 20+, tar, bash. `fsck.erofs` (erofs-utils) reads the shipped image; --require-image makes failing to read it fatal.
// WHY a script and not workflow YAML: the package list, recipe parsing and README are logic a test can check
// (lib.mjs, desktop/tests/ios-source-bundle.test.ts); the YAML only runs this and uploads.
// Every download is verified (a pinned checksum, the npm lockfile's integrity, the recipe's sha512 or the commit inside the
// archive) and any miss throws: a wrong bundle must fail loudly, never ship quietly.
import { createHash } from 'node:crypto';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import {
  commitOfGitArchive, expandPins, groupOrigins, MAX_ASSET_BYTES, oversizedAssets, parseApkbuildSources,
  parseApkDb, parseEnvFile, parsePkginfo, parseShellPins, reconcilePackages, renderReadme,
} from './lib.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const IOS = path.join(HERE, '..');
const arg = (name, dflt) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? process.argv[i + 1] : dflt; };
const OUT = path.resolve(arg('out', ''));
const VERSION = arg('version'); const BUILD = arg('build'); const REPO_SHA = arg('repo-sha', 'unknown');
const REPO_URL = arg('repo-url', 'https://github.com/itsdestin/youcoded');
if (!arg('out') || !VERSION || !BUILD) { console.error('usage: build.mjs --out <dir> --version <v> --build <n> --repo-sha <sha>'); process.exit(2); }
const log = (m) => console.log(`[source-bundle] ${m}`);
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ios-source-'));
fs.mkdirSync(OUT, { recursive: true });

const ghHeaders = process.env.GITHUB_TOKEN ? { Authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {};

/** Download to a file with curl, returning size and hashes. WHY curl and not fetch: gitlab.alpinelinux.org answers Node's
 *  fetch with "406 Not Acceptable" (a bot filter) and curl with the file; curl also streams a 270 MB kernel without holding it. */
async function download(url, dest) {
  // WHY match the exact host (CodeQL, 2026-12-21): a substring test would hand the token to any upstream URL that merely
  // contains "github.com" (e.g. https://evil.example/github.com/x), and recipe URLs come from the internet.
  const host = new URL(url).hostname;
  const toGitHub = host === 'github.com' || host === 'api.github.com' || host === 'codeload.github.com';
  const headers = toGitHub && process.env.GITHUB_TOKEN ? ['-H', `Authorization: Bearer ${process.env.GITHUB_TOKEN}`] : [];
  const r = spawnSync('curl', ['-fsSL', '--retry', '3', '--retry-delay', '3', '--retry-all-errors', ...headers, '-o', dest, url], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`could not download ${url}: ${(r.stderr || '').trim() || `curl exit ${r.status}`}`);
  const h256 = createHash('sha256'); const h512 = createHash('sha512'); let bytes = 0;
  await pipeline(fs.createReadStream(dest), async function* (src) { for await (const c of src) { h256.update(c); h512.update(c); bytes += c.length; yield c; } }, fs.createWriteStream(os.devNull));
  return { bytes, sha256: h256.digest('hex'), sha512: h512.digest('hex') };
}
const text = async (url) => { const r = await fetch(url, { headers: url.includes('github') ? ghHeaders : {} }); if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`); return r.text(); };
const tarOut = (archive, member) => execFileSync('tar', ['-xzOf', archive, member], { maxBuffer: 1 << 28 });
const sha256File = (f) => createHash('sha256').update(fs.readFileSync(f)).digest('hex');

const files = []; // {name, bytes, sha256, what}
function keep(src, name, what) {
  const dest = path.join(OUT, name);
  fs.copyFileSync(src, dest);
  const st = fs.statSync(dest);
  files.push({ name, bytes: st.size, sha256: sha256File(dest), what });
}

// --- what this build pins --------------------------------------------------------------------------------------------
const pins = parseEnvFile(fs.readFileSync(path.join(IOS, 'runtime/pins.env'), 'utf8'));
const lock = JSON.parse(fs.readFileSync(path.join(IOS, 'runtime/package-lock.json'), 'utf8')).packages;
const uk = lock['node_modules/unkernel'];
if (!uk) throw new Error('ios/runtime/package-lock.json has no unkernel');
// The Alpine image is downloaded from the same unkernel release as the npm package (pins.env says they must match).
if (!pins.UNKERNEL_ALPINE_URL.includes(`/v${uk.version}/`)) throw new Error(`pins.env's Alpine image is not from unkernel ${uk.version}`);

// --- unkernel: the kernel, its patches and config, the emulator, the guest scripts -----------------------------------
const tag = await (async () => {
  const r = await fetch(`https://api.github.com/repos/pithings/unkernel/git/ref/tags/v${uk.version}`, { headers: ghHeaders });
  if (!r.ok) throw new Error(`unkernel tag v${uk.version}: HTTP ${r.status}`);
  let o = (await r.json()).object;
  if (o.type === 'tag') o = (await (await fetch(o.url, { headers: ghHeaders })).json()).object;
  return o.sha;
})();
if (!tag.startsWith(uk.version.split('-').pop())) throw new Error(`unkernel tag commit ${tag} does not match version ${uk.version}`);
log(`unkernel ${uk.version} = commit ${tag}`);
const UK_FILE = `unkernel-${uk.version}-source.tar.gz`;
{
  const dest = path.join(TMP, 'uk.tgz');
  await download(`https://codeload.github.com/pithings/unkernel/tar.gz/${tag}`, dest);
  keep(dest, UK_FILE, 'unkernel: the kernel patch series and settings, the CPU emulator it is linked with, the guest tools and the scripts that build `unkernel.wasm` and the Alpine image');
}
const raw = (p) => text(`https://raw.githubusercontent.com/pithings/unkernel/${tag}/${p}`);
const kbuild = await raw('kernel/build.sh');
const kernelCommit = /^LINUX_BASE=([0-9a-f]{40})/m.exec(kbuild)?.[1];
if (!kernelCommit) throw new Error("kernel/build.sh no longer names LINUX_BASE");
const kernelVersion = /Linux (v\d+\.\d+\.\d+)/.exec(await raw('kernel/README.md'))?.[1] ?? 'unknown version';
const KERNEL_FILE = `linux-${kernelCommit}.tar.gz`;
{
  const dest = path.join(TMP, 'linux.tgz');
  await download(`https://git.kernel.org/pub/scm/linux/kernel/git/stable/linux.git/snapshot/${KERNEL_FILE}`, dest);
  const head = execFileSync('sh', ['-c', 'gunzip -c "$1" 2>/dev/null | head -c 1024 || true', 'sh', dest]);
  if (commitOfGitArchive(head) !== kernelCommit) throw new Error('the kernel.org snapshot is not the commit unkernel builds');
  keep(dest, KERNEL_FILE, `the Linux kernel ${kernelVersion} source from kernel.org (commit ${kernelCommit}); unkernel's patches are applied on top`);
}
// The file in the app is the one inside the npm package; record its hash so a reader can match it to the app's copy.
let wasmSha256;
{
  const dest = path.join(TMP, 'uk-npm.tgz');
  const got = await download(uk.resolved, dest);
  const want = /^sha512-(.+)$/.exec(uk.integrity)?.[1];
  if (createHash('sha512').update(fs.readFileSync(dest)).digest('base64') !== want || !got.bytes) throw new Error('the unkernel npm package does not match package-lock.json');
  wasmSha256 = createHash('sha256').update(tarOut(dest, 'package/dist/unkernel.wasm')).digest('hex');
}

// --- the Alpine image: which packages are in it ---------------------------------------------------------------------
const alpine = expandPins(parseShellPins(await raw('guest/distro/alpine/pins.sh')));
const basePins = expandPins(parseShellPins(await raw('guest/base/pins.sh')));
const notes = [];
async function verified(url, sha256, name) {
  const dest = path.join(TMP, name);
  const got = await download(url, dest);
  if (got.sha256 !== sha256) throw new Error(`${name}: checksum ${got.sha256}, expected ${sha256}`);
  return dest;
}
// (a) from the recipe: the mini root filesystem's own package list, plus the packages unkernel adds.
const recipe = [];
{
  const mini = await verified(alpine.ALPINE_URL, alpine.ALPINE_SHA256, 'minirootfs.tgz');
  recipe.push(...parseApkDb(tarOut(mini, './lib/apk/db/installed').toString('utf8')));
  const adds = [];
  for (const line of alpine.ALPINE_APKS.split('\n').map((l) => l.trim()).filter(Boolean)) { const [f, s] = line.split(/\s+/); adds.push([`${alpine.ALPINE_APKS_URL}/${f}`, s, f]); }
  adds.push([basePins.BUSYBOX_STATIC_URL, basePins.BUSYBOX_STATIC_SHA256, basePins.BUSYBOX_STATIC_APK]);
  for (const [u, s, f] of adds) recipe.push(parsePkginfo(tarOut(await verified(u, s, f), '.PKGINFO').toString('utf8')));
}
// (b) from the image itself, when erofs-utils is here. The image is what ships, so it wins when it can be read.
// WHY --require-image (release builds): quietly falling back to the recipe would publish a list that was never checked
// against what is actually inside the app, and the run would stay green.
const REQUIRE_IMAGE = process.argv.includes('--require-image');
let packages = recipe; let packageSource = 'recipe';
{
  const img = await verified(pins.UNKERNEL_ALPINE_URL, pins.UNKERNEL_ALPINE_SHA256, 'alpine.erofs');
  const dir = path.join(TMP, 'erofs'); fs.mkdirSync(dir);
  const db = path.join(dir, 'lib/apk/db/installed');
  // Plain first; sudo second, because extracting the files' owners can fail for a normal user.
  let r = spawnSync('fsck.erofs', [`--extract=${dir}`, img], { encoding: 'utf8' });
  if ((r.status !== 0 || !fs.existsSync(db)) && REQUIRE_IMAGE) r = spawnSync('sudo', ['-n', 'fsck.erofs', `--extract=${dir}`, img], { encoding: 'utf8' });
  if (r.status === 0 && fs.existsSync(db)) {
    const rec = reconcilePackages(parseApkDb(fs.readFileSync(db, 'utf8')), recipe);
    if (rec.disagreement) {
      const d = rec.disagreement;
      console.log(`::warning::the Alpine image and its build recipe disagree: only in image ${d.onlyInFirst.join(', ') || '-'}; only in recipe ${d.onlyInSecond.join(', ') || '-'}`);
      notes.push(`The image and its build recipe disagree (only in the image: ${d.onlyInFirst.join(', ') || 'none'}; only in the recipe: ${d.onlyInSecond.join(', ') || 'none'}). This list follows the image.`);
    }
    packages = rec.packages; packageSource = 'image';
  } else if (REQUIRE_IMAGE) {
    throw new Error(`could not read the Alpine image with fsck.erofs (${r.error?.message || (r.stderr || "").trim() || `exit ${r.status}`}); the package list would be unverified. Fix the erofs-utils install and re-run this job.`);
  } else {
    console.log('::warning::could not read the Alpine image (fsck.erofs missing or failed); the package list comes from its build recipe');
  }
}

// --- each copyleft origin: Alpine's recipe folder + the upstream source it names -----------------------------------
const groups = groupOrigins(packages);
for (const g of groups) {
  if (!g.copyleft) continue;
  const work = path.join(TMP, `aports-${g.origin}-${g.commit.slice(0, 7)}`); fs.mkdirSync(work, { recursive: true });
  let dir = null;
  for (const repo of ['main', 'community']) {
    const arch = path.join(work, `${repo}.tgz`);
    try { await download(`https://gitlab.alpinelinux.org/alpine/aports/-/archive/${g.commit}/aports-${g.commit}.tar.gz?path=${repo}/${g.origin}`, arch); } catch { continue; }
    execFileSync('tar', ['-xzf', arch, '-C', work]);
    const found = fs.readdirSync(work).map((n) => path.join(work, n, repo, g.origin)).find((p) => fs.existsSync(path.join(p, 'APKBUILD')));
    if (found) { dir = found; break; }
  }
  if (!dir) throw new Error(`no aports recipe for ${g.origin} at ${g.commit}`);
  // Alpine's own tool reads an APKBUILD by running it as shell; do the same, with output ignored.
  // WHY a bare environment: the recipe is shell code fetched from the internet, so it must not see GH_TOKEN or any other credential.
  const sh = execFileSync('bash', ['-c', 'set +e; cd "$1"; . ./APKBUILD >/dev/null 2>&1; printf "%s-r%s\\n@@@\\n%s\\n@@@\\n%s" "$pkgver" "$pkgrel" "$source" "$sha512sums"', 'bash', dir], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: TMP } });
  const [ver, src, sums] = sh.split('\n@@@\n');
  if (!g.packages.some((p) => p.version === ver)) throw new Error(`${g.origin}: the recipe at ${g.commit} is version ${ver}, the image has ${g.packages.map((p) => p.version).join(', ')}`);
  const dist = path.join(dir, 'upstream-source'); fs.mkdirSync(dist);
  const minor = alpine.ALPINE_VERSION.split('.').slice(0, 2).join('.');
  for (const s of parseApkbuildSources(src, sums)) {
    if (!s.url) continue;
    const dest = path.join(dist, s.file);
    // Upstream first; Alpine keeps its own copy of every distfile as a fallback when a project's site goes away.
    let ok = false;
    for (const u of [s.url, `https://distfiles.alpinelinux.org/distfiles/v${minor}/${s.file}`]) {
      try { const got = await download(u, dest); if (got.sha512 === s.sha512) { ok = true; break; } log(`${s.file} from ${u} has the wrong checksum`); } catch (e) { log(`${u}: ${e.message}`); }
    }
    if (!ok) throw new Error(`could not fetch ${s.file} for ${g.origin} with the checksum its recipe names`);
  }
  g.file = `${g.origin}-${ver}-alpine-source.tar.gz`;
  const out = path.join(TMP, g.file);
  execFileSync('tar', ['-czf', out, '-C', path.dirname(dir), path.basename(dir)]);
  keep(out, g.file, `Alpine recipe (APKBUILD, patches, settings) and upstream source for ${g.origin} ${ver}`);
}

// --- Pyodide (MPL-2.0) -----------------------------------------------------------------------------------------------
const py = lock['node_modules/pyodide'];
let pyodide = null;
if (py) {
  const f = `pyodide-${py.version}-source.tar.gz`;
  const dest = path.join(TMP, f);
  await download(`https://codeload.github.com/pyodide/pyodide/tar.gz/refs/tags/${py.version}`, dest);
  keep(dest, f, 'Pyodide (Python for the page), MPL-2.0');
  pyodide = { version: py.version, file: f };
}

// --- finish ----------------------------------------------------------------------------------------------------------
const tooBig = oversizedAssets(files);
if (tooBig.length) throw new Error(`over GitHub's per-file limit (${MAX_ASSET_BYTES} bytes): ${tooBig.join(', ')}; split before uploading`);
const readme = renderReadme({
  version: VERSION, build: BUILD, repoSha: REPO_SHA, repoUrl: REPO_URL,
  unkernel: { version: uk.version, commit: tag, wasmSha256 }, unkernelFile: UK_FILE, kernel: { version: kernelVersion, commit: kernelCommit, file: KERNEL_FILE },
  packages: groups, packageSource, notes, files, pyodide,
});
fs.writeFileSync(path.join(OUT, 'README.md'), readme);
fs.writeFileSync(path.join(OUT, 'SHA256SUMS'), files.map((f) => `${f.sha256}  ${f.name}`).join('\n') + '\n');
log(`done: ${files.length} source files, ${(files.reduce((a, f) => a + f.bytes, 0) / 1048576).toFixed(0)} MB, in ${OUT}`);
fs.rmSync(TMP, { recursive: true, force: true });
