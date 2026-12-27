// resume-mode-sources.ts — where a reopened chat's last mode is read from, for the launch AND for the Resume screen's switch.
// WHY one file for both (2026-12-21): the switch must show what will happen, so it asks the very records the launch reads, by the same rules (carried-start.ts).
import * as fs from 'fs';
import { applyCarriedMode, lastChatMode, newerRecord, type RecordedMode, type ResumeModeSources } from './carried-start';
import { lastModeOf } from './chat-modes';
import { lastTranscriptMode } from './transcript-permission-mode';
import { findResumeBoundary } from './transcript-page-source';
import { readableMode } from './mesh/carried-mode';
import type { MeshDevicesUi } from './mesh/devices-ui';

export interface ResumeSourceQuery {
  ui: MeshDevicesUi | null;
  native: boolean;
  id: string;
  /** The chat's project folder (never the chat-only scratch folder). */
  folder: string | undefined;
  /** The transcript already found for this start. */
  transcriptPath?: string;
  /** This start is chat-only, or the first one after it: what a chat-only stretch wrote into the transcript is not the chat's mode, so only the control log is read. */
  logOnly: boolean;
  /** The control log could not be read: the caller must not save what this start ends up with as the chat's mode. */
  failed?(cause: unknown): void;
}

/** `peek`: only look at a take-over's value; the start the take-over makes is what uses it up. */
export function resumeModeSources(q: ResumeSourceQuery, peek = false): ResumeModeSources {
  const { ui, id } = q;
  // WHY through the alias (2026-12-19, review): a chat placed beside an older file resumes under a fresh id, so the plain id is not the chat's
  const chat = ui?.chatKeyFor(q.native ? 'native' : 'claude-code', id);
  return {
    takeover: async () => { try { return ui && chat ? await ui.carriedMode(chat, peek) : null; } catch (cause) { q.failed?.(cause); return null; } },
    recorded: async () => {
      let log: RecordedMode | null = null;
      // WHY caught here (re-review N2): an unreadable control log must not stop the other records from deciding
      try {
        const mode = ui && chat ? (await ui.settingsOf(chat)).permissionMode : undefined;
        if (typeof mode === 'string') log = { mode: readableMode(q.native ? 'native' : 'claude', mode), at: (await ui!.settingTimesOf(chat!)).permissionMode };
      } catch (cause) { q.failed?.(cause); }
      // WHY this device's own record too (review F4): it works with the Mesh off and survives a session that was killed. Assistant chats have their own store.
      const own = q.native ? null : await lastModeOf((chat ?? `claude-code:${id}`).slice('claude-code:'.length));
      return newerRecord(q.native, log, own);
    },
    transcript: async () => {
      if (q.logOnly) return null;
      const file = q.transcriptPath ?? (q.folder ? (await findResumeBoundary(q.folder, id))?.jsonlPath : undefined);
      return file ? lastTranscriptMode(file) : null;
    },
  };
}

/** Will a resume of this Claude Code chat, with the Skip permissions switch left alone, start with skipping? null = no record, so the device's own default applies. */
export async function previewResumeSkip(ui: MeshDevicesUi | null, id: string, projectPath: string): Promise<boolean | null> {
  const local = (await ui?.localFolder(projectPath)) ?? projectPath;
  const here = await fs.promises.stat(local).then((st) => st.isDirectory(), () => false /* benign: no such folder = the project is not here */);
  const plan = await ui?.startPlanFor('claude-code', id, here);
  // chat-only never skips (session-manager.ts). `refuse` too: the project is not here, so the only way in is "Continue without project files".
  if (plan && ('refuse' in plan || plan.talkOnly)) return false;
  // WHY read ONCE and applied twice (review F7): equal answers mean the chat decides; different ones mean the caller's default does.
  const carried = await lastChatMode(false, resumeModeSources({ ui, native: false, id, folder: local, logOnly: !!(plan && 'note' in plan && plan.note) }, true));
  if (!carried) return null;
  const deps = { setNativeMode: async () => {}, log: () => {}, skipAllowed: async () => true };   // the preview asks about the chat only; the switch itself is hidden when off
  const [off, on] = await Promise.all([false, true].map(async (skipPermissions) => !!(await applyCarriedMode({ provider: 'claude', resumeSessionId: id, skipPermissions }, carried, deps)).skipPermissions));
  return off === on ? off : null;
}
