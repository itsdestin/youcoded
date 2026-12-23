// ProjectFiles: large files of a synced project that are not on this device, and fetching one (main/mesh/files/large-fetch.ts). Offered only while devices are synced.
import fs from 'fs';
import path from 'path';
import { z } from 'zod';
import { defineTool } from './registry';
import { activeMeshUi } from '../../mesh/active';
import { sizeWords } from '../../mesh/files/missing-words';

const PROJECT_FILES_TOOL = 'ProjectFiles';
const DESCRIPTION = "Files in this project that are on the user's other devices but not on this one (large files are not copied to phones until needed). "
  + 'Without arguments, lists them. With get, fetches one and waits for it.';
const WAIT_MS = 90_000;
const sizeOf = (file: string): Promise<number | null> => fs.promises.stat(file).then((s) => s.size, () => null /* benign: not there */);

export const ProjectFilesTool = defineTool({
  name: PROJECT_FILES_TOOL,
  description: DESCRIPTION,
  shortDescription: "List or fetch (get) this project's files that are not on this device yet.",
  inputSchema: z.object({ get: z.string().optional().describe('Path of one file to fetch, relative to the project folder') }).strict(),
  permissionSubject: (a) => a.get,
  async execute(args, ctx) {
    const ui = activeMeshUi();
    let at = ui ? await ui.missingAt(ctx.cwd) : null;
    if (!ui || !at) return { text: 'This folder is not synced between devices: every file of it is here.' };
    const line = (r: { path: string; size: number; state: string; done: number; refused?: boolean }): string => `- ${r.path} (${sizeWords(r.size)}, ${r.state === 'downloading' ? `downloading, ${Math.floor((r.done / r.size) * 100)}%` : r.state === 'cant-now' && r.refused ? 'this device could not save it there yet; it tries again by itself' : r.state === 'cant-now' ? 'no device that has it is reachable right now' : r.state === 'no-room' ? 'not enough room on this device' : 'not downloaded'})`;
    if (!args.get) return { text: at.rows.length ? `Not on this device yet:\n${at.rows.map(line).join('\n')}` : 'Every file of this project is on this device.' };
    const rel = args.get.replace(/^\.\//, '');
    const want = at.rows.find((r) => r.path === rel)?.size;
    if (want === undefined || !(await ui.projectFile('get', at.folder, rel)).ok) return { text: `ProjectFiles: ${args.get} is not one of the files waiting to be fetched.`, isError: true };
    const until = Date.now() + WAIT_MS;
    while (Date.now() < until && !ctx.signal?.aborted) {
      await new Promise((r) => setTimeout(r, 1000));
      at = await ui.missingAt(ctx.cwd);
      const row = at?.rows.find((r) => r.path === rel);
      // (a row also goes when no device has the file any more, so the disk is what says it arrived)
      if (!row) return (await sizeOf(path.join(at?.folder ?? '', rel))) === want ? { text: `${rel} is now on this device.` } : { text: `ProjectFiles: ${rel} was not fetched: no other device can send it now. It was not deleted; do not recreate it.`, isError: true };
      if (row.state === 'cant-now' || row.state === 'no-room') return { text: `Not fetched yet:\n${line(row)}\nIt continues by itself when it can.`, isError: true };
    }
    const row = at?.rows.find((r) => r.path === rel);
    return { text: `Still on its way:\n${row ? line(row) : rel}\nCall ProjectFiles again later to check.` };
  },
});
