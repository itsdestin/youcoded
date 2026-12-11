// A page that comes inside a Plugin (pages sharing task 15, design 3.6 "A page inside a Plugin").
//
// A plugin lists pages as `pages/<slug>/{page.html, page.json, ...}`. The folder is NOT copied raw: it goes through
// the same prepare step and package builder as a page someone shares, so the same rules hold for every route into
// the library: only plain files (never a link, which could point outside the plugin), only the declared programs
// (no dot-files, a size limit, none missing), a page.html under 5 MB. WHY: one code path validates every carrier,
// and the content id of a plugin's page equals the id of the same files shared on their own.
//
// Pages only ever READS the plugin's folder. Everything this file writes goes to a staging folder it removes again.
// Taking the page then goes through the ordinary Add (page-install.ts), with the plugin as the record's source.
import { promises as fs } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { buildPackage, parsePackage, PackageError } from './package-format';
import { prepareCopy, removeStaging, PrepareError } from './prepare-copy';
import { slugify } from './page-install';
import type { CapabilityStore, StagedInspection } from './page-inspect';

type PartErrorCode = 'NO_PAGE' | 'NOT_PLAIN' | 'PROGRAM_FILES' | 'BAD_PAGE';
export type PartFailure = { ok: false; code: PartErrorCode; message: string };
export interface PluginPageBuild { ok: true; bytes: Buffer; contentId: string; packageId: string; name: string }

const SAFE_PART = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

async function isPlainDir(p: string): Promise<boolean> { try { const st = await fs.lstat(p); return st.isDirectory(); } catch { return false; } } // benign: absent or unreadable is "not a folder"
async function isPlainFile(p: string): Promise<boolean> { try { const st = await fs.lstat(p); return st.isFile(); } catch { return false; } } // benign: absent or unreadable is "not a file"

/** A plugin's identity: the name in its manifest. WHY not the folder name (code review, finding 7): the plugin lives in one of
 *  two roots, so two different plugins can share a folder name and an update could be read from the wrong one. */
export async function pluginIdentity(dir: string): Promise<string> {
  for (const f of [path.join(dir, 'plugin.json'), path.join(dir, '.claude-plugin', 'plugin.json')]) {
    try { const n = JSON.parse(await fs.readFile(f, 'utf8'))?.name; if (typeof n === 'string' && n.trim()) return n.trim(); } catch { /* benign: no readable manifest here; try the next, then the folder name */ }
  }
  return path.basename(dir);
}

/** The one installed plugin folder with this identity, or null when none or more than one has it (never a guess). */
export async function pickPluginDir(dirs: string[], pluginId: string): Promise<string | null> {
  const hits: string[] = [];
  for (const d of dirs) if ((await pluginIdentity(d)) === pluginId) hits.push(d);
  return hits.length === 1 ? hits[0] : null;
}

/** Every page folder inside the given installed plugin folders. */
export async function findPluginPages(pluginDirs: string[]): Promise<Array<{ pluginId: string; part: string }>> {
  const out: Array<{ pluginId: string; part: string }> = [];
  for (const dir of pluginDirs) {
    const pages = path.join(dir, 'pages');
    // WHY lstat: a plugin whose `pages` is a link could make Pages read somewhere else entirely.
    if (!(await isPlainDir(pages))) continue;
    let entries: import('node:fs').Dirent[] = [];
    try { entries = await fs.readdir(pages, { withFileTypes: true }); } catch { continue; } // benign: an unreadable pages folder offers nothing
    for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!e.isDirectory() || e.name.startsWith('.') || !SAFE_PART.test(e.name)) continue;
      const f = path.join(pages, e.name);
      if ((await isPlainFile(path.join(f, 'page.html'))) && (await isPlainFile(path.join(f, 'page.json')))) out.push({ pluginId: await pluginIdentity(dir), part: e.name });
    }
  }
  return out;
}

/** The same plugin page always gets the same package id, so updates and "already added" recognise it.
 *  WHY the id is built from the folder name and a hash, never the page's display name (code review, finding 7): renaming the
 *  page changed the id, and the update was then refused for good as "a different page". */
function packageIdFor(pluginId: string, part: string): string {
  return `${slugify(part)}-${crypto.createHash('sha1').update(`${pluginId}\0${part}`).digest('hex').slice(0, 6)}`;
}

export async function buildPluginPage(input: { pluginId: string; pluginDir: string; part: string; stagingRoot: string }): Promise<PluginPageBuild | PartFailure> {
  if (!SAFE_PART.test(input.part)) return { ok: false, code: 'NO_PAGE', message: 'This plugin has no such page.' };
  const pageDir = path.join(input.pluginDir, 'pages', input.part);
  if (!(await isPlainDir(path.join(input.pluginDir, 'pages'))) || !(await isPlainDir(pageDir))) return { ok: false, code: 'NO_PAGE', message: 'This plugin has no such page.' };
  const prepId = `parts-${crypto.randomBytes(8).toString('hex')}`;
  try {
    // Same prepare step as Share: allow-list, links refused, program checks, device addresses neutralised.
    const prep = await prepareCopy({ pageDir, stagingRoot: input.stagingRoot, prepId, sharer: {} });
    const read = (rel: string) => fs.readFile(path.join(prep.stagingDir, rel));
    const md = await read('page.md').catch(() => undefined); // benign: notes are optional
    const programs: Record<string, Buffer> = {};
    for (const p of prep.programFiles) programs[p] = await read(p);
    const name = typeof prep.pageJson.name === 'string' && prep.pageJson.name.trim() ? prep.pageJson.name : input.part;
    const id = packageIdFor(input.pluginId, input.part);
    const built = buildPackage({
      id, name, description: typeof prep.pageJson.description === 'string' ? prep.pageJson.description : '', version: 1,
      pageHtml: await read('page.html'), pageJson: prep.pageJson, pageMd: md, programs,
    });
    return { ok: true, bytes: built.bytes, contentId: built.contentId, packageId: id, name };
  } catch (e) {
    if (e instanceof PrepareError) {
      const code: PartErrorCode = e.code === 'FILE_NOT_PLAIN' ? 'NOT_PLAIN' : e.code === 'PROGRAM_FILES' ? 'PROGRAM_FILES' : e.code === 'NO_PAGE' ? 'NO_PAGE' : 'BAD_PAGE';
      return { ok: false, code, message: 'This plugin\'s page cannot be added.' };
    }
    if (e instanceof PackageError) return { ok: false, code: e.code === 'PROGRAM_FILES' || e.code === 'PROGRAM_TYPE' ? 'PROGRAM_FILES' : 'BAD_PAGE', message: 'This plugin\'s page cannot be added.' };
    throw e;
  } finally {
    await removeStaging(input.stagingRoot, prepId).catch(() => {}); // benign: a leftover staging folder is removed at app start
  }
}

/** Hold the plugin's page as an inspection, so the ordinary Add can take it. */
export async function stagePluginPage(input: { inspections: CapabilityStore<StagedInspection>; pluginId: string; pluginDir: string; part: string; stagingRoot: string; owner: string }): Promise<{ ok: true; inspectId: string; packageId: string; contentId: string } | PartFailure> {
  const built = await buildPluginPage(input);
  if (!built.ok) return built;
  const validated = parsePackage(built.bytes);
  const inspectId = input.inspections.issue(input.owner, { validated, bytes: built.bytes, source: { kind: 'plugin', pluginId: input.pluginId, part: input.part }, author: null });
  return { ok: true, inspectId, packageId: built.packageId, contentId: built.contentId };
}

/** What the update check asks after a plugin update: the page's content id as the plugin has it now (null: gone). */
export async function pluginPageContentId(input: { pluginDir: string; part: string; stagingRoot: string }): Promise<string | null> {
  const built = await buildPluginPage({ pluginId: await pluginIdentity(input.pluginDir), ...input });
  return built.ok ? built.contentId : null;
}
