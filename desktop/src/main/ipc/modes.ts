// modes.ts — fast mode + effort level (~/.claude/youcoded-model-modes.json).
//
// WHY (2026-09-30 one-core R3-1): identical bodies on both doors except sync vs async file
// calls; one body now, async (a phone's call must not freeze the computer's windows). These are not verified from transcripts (Claude Code does not
// record them there): local state is trusted, and the ModelPickerPopup is the source of truth.
import fs from 'fs';
import os from 'os';
import path from 'path';
import { IPC } from '../../shared/backend-contract';
import { atomicWrite } from '../atomic-write';
import { defineChannel, type MainChannelDef } from './channel-def';

const DEFAULT_MODES = { fast: false, effort: 'auto' };
// Resolved per call (not at load): the home folder is a test's to redirect.
const modesPath = () => path.join(os.homedir(), '.claude', 'youcoded-model-modes.json');

// WHY: the fast-mode toggle and the effort picker each save without waiting, so two saves can overlap. Each reads the
// file, merges and writes; side by side they both read the OLD file and the later write erased the earlier change. The
// read-merge-write now runs one at a time, and the write is temp-file-and-rename so a reader never sees half a file.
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
      return updateModesFile(async () => { try {
        let current = { ...DEFAULT_MODES };
        try { current = { ...current, ...JSON.parse(await fs.promises.readFile(modesPath(), 'utf-8')) }; } catch { /* no file yet */ }
        const merged = { ...current, ...payload };
        await fs.promises.mkdir(path.dirname(modesPath()), { recursive: true });
        await atomicWrite(modesPath(), JSON.stringify(merged));
        return merged;
      } catch {
        return null;
      } });
    },
  }),
];
