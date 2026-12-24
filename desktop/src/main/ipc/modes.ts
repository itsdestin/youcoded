// modes.ts — fast mode + effort level (~/.claude/youcoded-model-modes.json).
//
// Claude Code does not record these in transcripts, so local state is trusted (ModelPickerPopup is the source
// of truth).
import fs from 'fs';
import os from 'os';
import path from 'path';
import { IPC } from '../../shared/backend-contract';
import { atomicWrite } from '../atomic-write';
import { readStoreFileAsync } from '../store-file';
import { defineChannel, type MainChannelDef } from './channel-def';

const DEFAULT_MODES = { fast: false, effort: 'auto' };
// Resolved per call (not at load): the home folder is a test's to redirect.
const modesPath = () => path.join(os.homedir(), '.claude', 'youcoded-model-modes.json');

// Saves overlap, so read-merge-write is queued (or one erases the other) and the write is atomic.
let modesQueue: Promise<unknown> = Promise.resolve();
function updateModesFile<T>(job: () => Promise<T>): Promise<T> {
  const next = modesQueue.then(job, job);
  modesQueue = next.catch(() => {}); // benign: only the queue's copy is swallowed; the caller still gets its own failure
  return next;
}

export const modesChannels: MainChannelDef[] = [
  defineChannel({
    name: IPC.MODES_GET, kind: 'handle',
    handler: async () => {
      try { return JSON.parse(await fs.promises.readFile(modesPath(), 'utf-8')); } catch { return { ...DEFAULT_MODES }; }
    },
  }),
  defineChannel({
    name: IPC.MODES_SET, kind: 'handle',
    handler: async (payload) => {
      // A failed write rejects: the screen then puts its switch back and says so.
      return updateModesFile(async () => {
        const merged = { ...DEFAULT_MODES, ...await readStoreFileAsync(modesPath()), ...payload };
        await atomicWrite(modesPath(), JSON.stringify(merged));
        return merged;
      });
    },
  }),
];
