// lib.mjs — the pure parts of the iPhone "source bundle" (build.mjs fetches and packs; this reads and writes text).
//
// WHY this exists (legal review item 1, 2026-12-21): the iPhone app carries GPL software (the Linux kernel inside
// unkernel.wasm, BusyBox, and the Alpine packages in the box's image). The GPL makes us hand out the exact matching source
// for every build we distribute, TestFlight builds included. Everything that can be decided from text alone lives here so a
// unit test can prove it on a fixture without any network (desktop/tests/ios-source-bundle.test.ts).
import { createHash } from 'node:crypto';

/** The tag (and release name) of one build's source bundle. Keep in step with desktop/src/shared/ios-source.ts, which the
 *  About screen links with; desktop/tests/ios-release-workflows.test.ts pins the two together. */
export function sourceTag(version, build) {
  return `ios-source-${version}-${build}`;
}

/** KEY=value lines (pins.env). Comments and blanks are skipped; quotes around a value are removed. */
export function parseEnvFile(text) {
  const out = {};
  for (const line of text.split('\n')) {
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line.trim());
    if (!m) continue;
    out[m[1]] = m[2].replace(/^"(.*)"$/s, '$1');
  }
  return out;
}

/** The shell variables unkernel's pins.sh files set, including a quoted value that runs over several lines
 *  (ALPINE_APKS). Only plain NAME=value / NAME="..." lines are understood; anything cleverer throws, so a change in
 *  unkernel's recipe stops the bundle instead of silently producing a wrong one. */
export function parseShellPins(text) {
  const out = {};
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const m = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/.exec(line);
    if (!m) throw new Error(`pins.sh: cannot read the line "${line}"`);
    let v = m[2];
    if (v.startsWith('"') && !(v.length > 1 && v.endsWith('"'))) {
      // A quoted value that continues on the next lines, up to the closing quote.
      while (i + 1 < lines.length) { v += '\n' + lines[++i]; if (lines[i].trimEnd().endsWith('"')) break; }
    }
    out[m[1]] = v.replace(/^"([\s\S]*)"$/, '$1');
  }
  return out;
}

/** Expands the few variables unkernel's pins use inside a value: $NAME, ${NAME} and ${NAME%.*} (drop the last ".x"). */
export function expandPins(vars) {
  const out = { ...vars };
  const sub = (s) => s
    .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)%\.\*\}/g, (_, n) => String(out[n] ?? '').replace(/\.[^.]*$/, ''))
    .replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (_, a, b) => String(out[a ?? b] ?? ''));
  for (const k of Object.keys(out)) out[k] = sub(out[k]);
  return out;
}

/** An Alpine `/lib/apk/db/installed` file → one record per package. `commit` is the aports commit the package was built from. */
export function parseApkDb(text) {
  const pkgs = [];
  for (const block of text.split(/\n\n+/)) {
    const rec = {};
    for (const line of block.split('\n')) {
      const m = /^([A-Za-z]):(.*)$/.exec(line);
      if (m && !(m[1] in rec)) rec[m[1]] = m[2];
    }
    if (!rec.P) continue;
    pkgs.push({ name: rec.P, version: rec.V, origin: rec.o || rec.P, license: rec.L || '', commit: rec.c || '', url: rec.U || '' });
  }
  return pkgs;
}

/** An apk's `.PKGINFO` (key = value lines) → the same record shape as parseApkDb. */
export function parsePkginfo(text) {
  const f = {};
  for (const line of text.split('\n')) {
    const m = /^([a-z]+) = (.*)$/.exec(line);
    if (m && !(m[1] in f)) f[m[1]] = m[2];
  }
  if (!f.pkgname) throw new Error('.PKGINFO has no pkgname');
  return { name: f.pkgname, version: f.pkgver, origin: f.origin || f.pkgname, license: f.license || '', commit: f.commit || '', url: f.url || '' };
}

/** Which copyleft family an SPDX-style licence expression belongs to, if any ("MIT AND GPL-2.0-only" → ["GPL"]). */
export function copyleftFamilies(license) {
  const fam = new Set();
  if (/\bLGPL/i.test(license)) fam.add('LGPL');
  if (/(^|[^L])GPL/i.test(license)) fam.add('GPL');
  if (/\bMPL/i.test(license)) fam.add('MPL');
  return [...fam];
}

/** Packages → one entry per (origin, commit): the unit that has ONE aports recipe and ONE set of upstream sources.
 *  `copyleft` entries are the ones this bundle must carry source for. */
export function groupOrigins(pkgs) {
  const map = new Map();
  for (const p of pkgs) {
    const key = `${p.origin}@${p.commit}`;
    if (!map.has(key)) map.set(key, { origin: p.origin, commit: p.commit, packages: [], licenses: new Set(), families: new Set() });
    const g = map.get(key);
    g.packages.push({ name: p.name, version: p.version });
    if (p.license) g.licenses.add(p.license);
    for (const f of copyleftFamilies(p.license)) g.families.add(f);
  }
  return [...map.values()]
    .map((g) => ({ ...g, licenses: [...g.licenses].sort(), families: [...g.families].sort(), copyleft: g.families.size > 0 }))
    .sort((a, b) => a.origin.localeCompare(b.origin) || a.commit.localeCompare(b.commit));
}

/** Names that are in one package list and not the other ("name-version"), for the image-versus-recipe cross-check. */
export function diffPackageSets(a, b) {
  const key = (p) => `${p.name}-${p.version}`;
  const ka = new Set(a.map(key)); const kb = new Set(b.map(key));
  return { onlyInFirst: [...ka].filter((k) => !kb.has(k)).sort(), onlyInSecond: [...kb].filter((k) => !ka.has(k)).sort() };
}

/** Image package list + recipe package list → the list to publish and whether they truly disagree.
 *  WHY busybox-static is set aside: it is the busybox in the base initramfs, never in the Alpine image's own apk database, so
 *  the image can never contain it. Comparing it would report a disagreement on every build; it is added to the list instead. */
export function reconcilePackages(fromImage, recipe) {
  const BASE_ONLY = 'busybox-static';
  const d = diffPackageSets(fromImage, recipe.filter((p) => p.name !== BASE_ONLY));
  const packages = [...fromImage, ...recipe.filter((p) => p.name === BASE_ONLY && !fromImage.some((q) => q.name === p.name && q.version === p.version))];
  const disagree = d.onlyInFirst.length > 0 || d.onlyInSecond.length > 0;
  return { packages, disagreement: disagree ? d : null };
}

/** An APKBUILD's `source` and `sha512sums` (already expanded by the shell) → what to download and what to check it against.
 *  Entries with "://" are upstream downloads (`name::url` renames the file); the rest are files of the aports folder. */
export function parseApkbuildSources(sourceText, sumsText) {
  const sums = new Map();
  for (const line of sumsText.split('\n')) {
    const m = /^([0-9a-f]{128})\s+(\S.*?)\s*$/.exec(line);
    if (m) sums.set(m[2], m[1]);
  }
  const out = [];
  for (const tok of sourceText.split(/\s+/).filter(Boolean)) {
    const renamed = /^([^:/\s]+)::(.+)$/.exec(tok);
    const url = renamed ? renamed[2] : tok;
    const remote = url.includes('://');
    const file = renamed ? renamed[1] : url.split('/').pop();
    const sha512 = sums.get(file);
    if (!sha512) throw new Error(`APKBUILD lists "${file}" with no sha512sums line`);
    out.push({ file, url: remote ? url : null, sha512 });
  }
  return out;
}

/** The first 1 KB of a gzipped git snapshot → the commit it was cut from (git writes it as the tar's pax comment).
 *  WHY: kernel.org builds the tarball on demand, so there is no published checksum to pin; the commit hash inside it is
 *  the proof that it is exactly the tree the kernel build names. */
export function commitOfGitArchive(tarHead) {
  const m = /comment=([0-9a-f]{40})/.exec(Buffer.from(tarHead).toString('latin1'));
  return m ? m[1] : null;
}

export function sha256Hex(buf) { return createHash('sha256').update(buf).digest('hex'); }

const GIB = 1024 ** 3;
/** GitHub refuses a release file over 2 GiB; stay under 1.9 GiB so a slightly larger file fails here, with a name, not there. */
export const MAX_ASSET_BYTES = Math.floor(1.9 * GIB);

/** Files bigger than one release asset may hold, by name. Empty means the bundle can be uploaded as it is. */
export function oversizedAssets(files) {
  return files.filter((f) => f.bytes > MAX_ASSET_BYTES).map((f) => f.name);
}

/** The README that goes in the release and beside the files.
 *  `model`: { version, build, repoSha, repoUrl, tag, unkernel: {version, commit, wasmSha256}, kernel: {version, commit, file},
 *  packages: groupOrigins(...) result with `files` added, packageSource: 'image'|'recipe', notes: [string], files: [{name, bytes, sha256, what}],
 *  pyodide: {version, file}|null, retention } */
export function renderReadme(m) {
  const mb = (n) => `${(n / 1048576).toFixed(1)} MB`;
  const L = [];
  L.push(`# YouCoded iPhone ${m.version} (build ${m.build}): source for the open-source parts`);
  L.push('');
  L.push(`This release holds the complete corresponding source, exactly as built, for every part of the YouCoded iPhone app version ${m.version} (build ${m.build}) that is under the GNU GPL, the GNU LGPL or the Mozilla Public License. It is free to download. We keep it available for at least three years after we last distribute this version. If you cannot download it, write to support@youcoded.ai and we will send you a copy for no more than the cost of sending it.`);
  L.push('');
  L.push(`The app's own code (MIT) is at ${m.repoUrl}, commit \`${m.repoSha}\`. The licence texts also travel inside the app, in its \`box/licenses\` folder.`);
  L.push('');
  L.push('## What is in this release');
  L.push('');
  L.push('| File | What it is | Size | SHA-256 |');
  L.push('|---|---|---|---|');
  for (const f of m.files) L.push(`| \`${f.name}\` | ${f.what} | ${mb(f.bytes)} | \`${f.sha256}\` |`);
  L.push('');
  L.push('## The Linux kernel (GPL-2.0)');
  L.push('');
  L.push(`The app runs a small Linux computer ("the box") with the \`unkernel\` engine, version \`${m.unkernel.version}\`. Its \`unkernel.wasm\` (SHA-256 \`${m.unkernel.wasmSha256}\`, the file inside the app) holds:`);
  L.push('');
  L.push(`- **Linux ${m.kernel.version}** (GPL-2.0-only), plus unkernel's patch series. Kernel source: \`${m.kernel.file}\`, the kernel.org tree at commit \`${m.kernel.commit}\`. The patches, the kernel settings (\`kw_defconfig\`), the build scripts and the emulator the kernel is linked with are in \`${m.unkernelFile}\` (unkernel, commit \`${m.unkernel.commit}\`, folders \`kernel/\` and \`guest/\`; steps in \`kernel/build.sh\`).`);
  L.push(`- **BusyBox** (GPL-2.0-only), the first program the kernel starts (Alpine's \`busybox-static\` package, listed below).`);
  L.push('- **unkernel itself** (GPL-2.0-or-later for its engine and guest tools, MIT for its page code): the same tarball.');
  L.push('');
  L.push('## The Alpine Linux image (GPL-2.0 and others)');
  L.push('');
  L.push(m.packageSource === 'image'
    ? 'The package list below was read from the Alpine image inside the app (its `/lib/apk/db/installed`).'
    : 'The package list below was rebuilt from the recipe that makes the image (Alpine\'s mini root filesystem plus the packages unkernel adds; see `pins.sh` in the unkernel source). It could not be read out of the image itself on the build machine.');
  L.push('');
  L.push('Each source file below is Alpine\'s recipe (`APKBUILD`, patches and settings, from Alpine\'s aports at the exact commit the package was built from) and the original upstream source, checked against the checksums in that recipe. Packages under permissive licences (MIT, BSD, ISC, Apache, zlib) need no source offer and are listed for completeness.');
  L.push('');
  L.push('| Source | Packages in the image | Licence | In this release |');
  L.push('|---|---|---|---|');
  for (const g of m.packages) {
    const pk = g.packages.map((p) => `${p.name} ${p.version}`).join(', ');
    L.push(`| ${g.origin} | ${pk} | ${g.licenses.join('; ') || 'unknown'} | ${g.copyleft ? `\`${g.file}\`` : 'not copyleft, not included'} |`);
  }
  if (m.notes.length) {
    L.push('');
    L.push('## Notes');
    L.push('');
    for (const n of m.notes) L.push(`- ${n}`);
  }
  if (m.pyodide) {
    L.push('');
    L.push('## Pyodide (MPL-2.0)');
    L.push('');
    L.push(`The Python runtime in the page is Pyodide ${m.pyodide.version} (MPL-2.0). Its source is \`${m.pyodide.file}\`.`);
  }
  L.push('');
  L.push('## Not in the app');
  L.push('');
  L.push('Programs the box downloads the first time you use them (Git, Node, Python and similar) come from Alpine Linux\'s own servers; their source is published by Alpine at https://gitlab.alpinelinux.org/alpine/aports and in its source mirrors. YouCoded does not host or ship them.');
  L.push('');
  return L.join('\n');
}
