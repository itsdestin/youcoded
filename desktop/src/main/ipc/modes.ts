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
import { chatModesOf, deviceModes as readDevice, setChatModes, type ChatModes } from '../chat-modes';
import { chatKeysFor } from './session';
import { meshMoveHold } from './watched';
import { activeMeshUi } from '../mesh/active';
import { reportFailure } from '../report-failure';

const DEFAULT_MODES = { fast: false, effort: 'auto' };   // (the same pair chat-modes.ts deviceModes() falls back to)
// Resolved per call (not at load): the home folder is a test's to redirect.
const modesPath = () => path.join(os.homedir(), '.claude', 'youcoded-model-modes.json');

// Saves overlap, so read-merge-write is queued (or one erases the other) and the write is atomic.
let modesQueue: Promise<unknown> = Promise.resolve();
function updateModesFile<T>(job: () => Promise<T>): Promise<T> {
  const next = modesQueue.then(job, job);
  modesQueue = next.catch(() => {}); // benign: only the queue's copy is swallowed; the caller still gets its own failure
  return next;
}

/**
 * WHY per chat (Destin, 2026-12-18): with a `sessionId` the answer is THAT chat's own Fast mode and effort (chat-modes.ts); a field the chat never set starts from this device's last choice (the file above), which is what a new chat starts with.
 * A chat another device runs is only watched here: its value comes from the Mesh's copy (null while the Mesh has none, so the chip stays hidden rather than showing this device's own value for it).
 */
async function modesFor(sessionId: string): Promise<{ fast: boolean; effort: string } | null> {
  const { conversationId, meshChat, watched } = await chatKeysFor(sessionId);
  if (watched) {
    const s = meshChat ? await activeMeshUi()?.settingsOf(meshChat).catch(() => null /* benign: the Mesh cannot be read now: no chip rather than a wrong one */) : null;
    if (!s || (s.fast === undefined && s.effort === undefined)) return null;
    return { fast: s.fast === true, effort: typeof s.effort === 'string' ? s.effort : 'auto' };
  }
  const own = await chatModesOf(conversationId); const dev = await readDevice();
  return { fast: own.fast ?? dev.fast, effort: own.effort ?? dev.effort };
}

export const modesChannels: MainChannelDef[] = [
  defineChannel({
    name: IPC.MODES_GET, kind: 'handle',
    handler: async (payload) => {
      const sid = (payload as { sessionId?: unknown } | undefined)?.sessionId;
      if (typeof sid === 'string' && sid) { try { return await modesFor(sid); } catch { /* benign: the chip falls back to the device's last choice below */ } }
      try { return JSON.parse(await fs.promises.readFile(modesPath(), 'utf-8')); } catch { return { ...DEFAULT_MODES }; }
    },
  }),
  defineChannel({
    name: IPC.MODES_SET, kind: 'handle',
    handler: async (payload) => {
      // A failed write rejects: the screen then puts its switch back and says so.
      return updateModesFile(async () => {
        // WHY the tab id is taken out first: it names the chat the change was made in; the device file keeps only the values (the "last choice" a new chat starts from).
        const { sessionId, ...values } = (payload ?? {}) as { sessionId?: unknown } & ChatModes;
        // WHY refused while the chat is moving (rebuild step 3): effort and Fast mode go with it; null is this channel's existing "not saved"
        if (typeof sessionId === 'string' && (values.effort !== undefined || values.fast !== undefined) && meshMoveHold(sessionId) !== null) return null;
        const merged = { ...DEFAULT_MODES, ...await readStoreFileAsync(modesPath()), ...values };
        await atomicWrite(modesPath(), JSON.stringify(merged));
        // and the chat's own copy (and, through the Mesh bridge, the other devices'). A chat this window only watches is never written here: its device owns the value.
        if (typeof sessionId === 'string' && sessionId && (values.effort !== undefined || values.fast !== undefined)) {
          try {
            const k = await chatKeysFor(sessionId);
            if (!k.watched) await setChatModes(k.conversationId, values, k.meshChat?.startsWith('claude-code:') ? k.meshChat : null);
          } catch (cause) { reportFailure({ what: 'remember this chat\'s Fast mode and effort level', cause, where: 'modes.set' }); }
        }
        return merged;
      });
    },
  }),
];
