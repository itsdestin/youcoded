// The remembered model choice and a transcript's last model (model:*), served to windows and phones.
// The plural `models:*` channels (local-model downloader) are a different family.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { IPC } from '../../shared/backend-contract';
import { atomicWrite } from '../atomic-write';
import { defineChannel, type MainChannelDef } from './channel-def';

// Resolved per call, so a changed home folder in a test is honoured.
const modelPrefPath = () => path.join(os.homedir(), '.claude', 'youcoded-model.json');

// set-preference is fired without waiting: write atomically and one at a time per file, so a read never
// sees half a file and two quick sets never leave the older choice on disk.
const writeChains = new Map<string, Promise<unknown>>();
function writeFileAtomicQueued(file: string, content: string): Promise<void> {
  const run = () => atomicWrite(file, content);
  const next = (writeChains.get(file) ?? Promise.resolve()).then(run, run);
  // The chain must keep going after a failed write, and must not hold a finished file in the map forever.
  const settled = next.catch(() => {});
  writeChains.set(file, settled);
  void settled.then(() => { if (writeChains.get(file) === settled) writeChains.delete(file); });
  return next;
}

export const modelChannels: MainChannelDef[] = [
  defineChannel({
    name: IPC.MODEL_GET_PREFERENCE, kind: 'handle',
    handler: async () => {
      try { return JSON.parse(await fs.promises.readFile(modelPrefPath(), 'utf8')).model || 'sonnet'; }
      catch { return 'sonnet'; }
    },
  }),
  defineChannel({
    name: IPC.MODEL_SET_PREFERENCE, kind: 'handle',
    handler: async ({ model }) => {
      try {
        await writeFileAtomicQueued(modelPrefPath(), JSON.stringify({ model }));
        return true;
      } catch { return false; }
    },
  }),
  // Accepts { transcriptPath } or a raw string (callers wrap it differently). Anything outside
  // ~/.claude/projects is rejected BEFORE reading.
  defineChannel({
    name: IPC.MODEL_READ_LAST, kind: 'handle',
    handler: async (payload) => {
      const transcriptPath = (payload && typeof payload === 'object' && 'transcriptPath' in payload)
        ? (payload as { transcriptPath: unknown }).transcriptPath
        : payload;
      if (typeof transcriptPath !== 'string') return null;
      try {
        const claudeProjects = path.join(os.homedir(), '.claude', 'projects');
        const resolved = path.resolve(transcriptPath);
        // + path.sep so a sibling like ~/.claude/projects-evil cannot pass the prefix check
        if (!resolved.startsWith(claudeProjects + path.sep)) return null;
        const lines = (await fs.promises.readFile(transcriptPath, 'utf-8')).trim().split('\n');
        for (let i = lines.length - 1; i >= 0; i--) {
          try {
            const entry = JSON.parse(lines[i]);
            if (entry.type === 'assistant' && entry.message?.model) return entry.message.model;
          } catch { continue; }
        }
        return null;
      } catch { return null; }
    },
  }),
];
