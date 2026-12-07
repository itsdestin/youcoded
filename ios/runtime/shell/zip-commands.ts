// zip-commands.ts — `zip` and `unzip` for the iPhone's built-in shell.
//
// WHY (2026-12-07, card #89, "closer desktop/android parity"): the built-in shell had tar and gzip but no zip, and a
// zip is what people are actually sent (and what Word, Excel and PowerPoint files are inside). JSZip is already one
// of the app's own dependencies and is plain JavaScript, so nothing new is shipped. Files are read and written
// through the shell's own file layer, so the same folders and the same credential rule apply as to every command.
import JSZip from 'jszip';
import { defineCommand } from 'just-bash';

type Result = { stdout: string; stderr: string; exitCode: number };
const fail = (stderr: string, exitCode = 1): Result => ({ stdout: '', stderr: stderr + '\n', exitCode });
/** Everything in one archive is held in memory while it is made or read; past this it is refused, not attempted. */
const MAX_BYTES = 512 * 1024 * 1024;

const zip = defineCommand('zip', async (args, ctx) => {
  let recurse = false;
  let quiet = false;
  const words: string[] = [];
  for (const a of args) {
    if (/^-[a-zA-Z0-9]+$/.test(a)) {
      if (a.includes('r')) recurse = true;
      if (a.includes('q')) quiet = true;
      if (/[^rq0-9jX]/.test(a.slice(1))) return fail(`zip: the option ${a} is not available in the built-in zip (-r and -q are)`, 2);
    } else words.push(a);
  }
  const [archiveArg, ...inputs] = words;
  if (!archiveArg || !inputs.length) return fail('usage: zip [-r] [-q] ARCHIVE.zip FILE-or-FOLDER...', 2);
  const archive = ctx.fs.resolvePath(ctx.cwd, /\.[^/.]+$/.test(archiveArg) ? archiveArg : archiveArg + '.zip');
  const jz = (await ctx.fs.exists(archive)) ? await JSZip.loadAsync(await ctx.fs.readFileBuffer(archive)) : new JSZip();
  const lines: string[] = [];
  let total = 0;
  const add = async (name: string): Promise<string | null> => {
    const full = ctx.fs.resolvePath(ctx.cwd, name);
    let st;
    try { st = await ctx.fs.stat(full); } catch { return `zip: ${name}: no such file or folder`; }
    const inZip = name.replace(/^(\.\/)+/, '').replace(/^\/+/, '');
    if (st.isDirectory) {
      if (!recurse) { lines.push(`  skipping folder ${name} (use -r to include what is inside)`); return null; }
      jz.folder(inZip);
      for (const child of await ctx.fs.readdir(full)) { const e = await add(`${name.replace(/\/$/, '')}/${child}`); if (e) return e; }
      return null;
    }
    total += st.size;
    if (total > MAX_BYTES) return 'zip: more than 512 MB in one archive is too much for this phone; make several smaller ones';
    jz.file(inZip, await ctx.fs.readFileBuffer(full), { date: st.mtime });
    lines.push(`  adding: ${inZip}`);
    return null;
  };
  for (const input of inputs) { const e = await add(input); if (e) return fail(e); }
  await ctx.fs.writeFile(archive, await jz.generateAsync({ type: 'uint8array', compression: 'DEFLATE', compressionOptions: { level: 6 } }));
  return { stdout: quiet ? '' : lines.join('\n') + '\n', stderr: '', exitCode: 0 };
});

const unzip = defineCommand('unzip', async (args, ctx) => {
  let list = false;
  let quiet = false;
  let overwrite = false;
  let dest = '.';
  const words: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-d') dest = args[++i] ?? '.';
    else if (/^-[a-zA-Z]+$/.test(a)) {
      if (a.includes('l')) list = true;
      if (a.includes('q')) quiet = true;
      if (a.includes('o')) overwrite = true;
      if (/[^lqon]/.test(a.slice(1))) return fail(`unzip: the option ${a} is not available in the built-in unzip (-l, -o, -q and -d FOLDER are)`, 2);
    } else words.push(a);
  }
  const [archiveArg, ...only] = words;
  if (!archiveArg) return fail('usage: unzip [-l] [-o] [-q] ARCHIVE.zip [FILE...] [-d FOLDER]', 2);
  const archive = ctx.fs.resolvePath(ctx.cwd, archiveArg);
  let st;
  try { st = await ctx.fs.stat(archive); } catch { return fail(`unzip: cannot find ${archiveArg}`, 9); }
  if (st.size > MAX_BYTES) return fail('unzip: an archive over 512 MB is too much for this phone', 1);
  let jz: JSZip;
  try { jz = await JSZip.loadAsync(await ctx.fs.readFileBuffer(archive)); } catch (e) { return fail(`unzip: ${archiveArg} is not a zip file this can read (${(e as Error)?.message ?? e})`, 9); }
  const entries = Object.values(jz.files).filter((f) => !only.length || only.includes(f.name));
  if (list) {
    const rows = entries.map((f) => `${f.dir ? '      (folder)' : String((f as unknown as { _data?: { uncompressedSize?: number } })._data?.uncompressedSize ?? '').padStart(14)}  ${f.date.toISOString().slice(0, 16).replace('T', ' ')}  ${f.name}`);
    return { stdout: `Archive: ${archiveArg}\n${rows.join('\n')}\n${entries.filter((f) => !f.dir).length} files\n`, stderr: '', exitCode: 0 };
  }
  const root = ctx.fs.resolvePath(ctx.cwd, dest);
  const lines: string[] = [];
  let skipped = 0;
  for (const f of entries) {
    // WHY: a name such as "../../x" inside an archive must never write outside the chosen folder.
    const target = ctx.fs.resolvePath(root, f.name);
    if (target !== root && !target.startsWith(root.replace(/\/$/, '') + '/')) { lines.push(`  refused: ${f.name} (it points outside the folder)`); skipped++; continue; }
    if (f.dir) { await ctx.fs.mkdir(target, { recursive: true }); continue; }
    if (!overwrite && await ctx.fs.exists(target)) { lines.push(`  kept the existing ${f.name} (use -o to replace)`); skipped++; continue; }
    await ctx.fs.mkdir(target.slice(0, target.lastIndexOf('/')) || '/', { recursive: true });
    await ctx.fs.writeFile(target, await f.async('uint8array'));
    lines.push(`  inflating: ${f.name}`);
  }
  return { stdout: quiet ? '' : `Archive: ${archiveArg}\n${lines.join('\n')}\n`, stderr: '', exitCode: skipped && !lines.some((l) => l.startsWith('  inflating')) ? 1 : 0 };
});

export const zipCommands = [zip, unzip];
