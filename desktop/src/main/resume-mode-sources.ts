// resume-mode-sources.ts — where a reopened chat's last mode is read from, for the launch AND for the Resume screen's switch.
// WHY one file for both (2026-12-21): the switch must show what will happen, so it asks the very records the launch reads, by the same rules (carried-start.ts).
import * as fs from 'fs';
import { resolveResumeMode, type ResumeModeSources } from './carried-start';
import { lastTranscriptMode } from './transcript-permission-mode';
import { findResumeBoundary } from './transcript-page-source';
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
}

export function resumeModeSources(q: ResumeSourceQuery, takeover: boolean): ResumeModeSources {
  const { ui, id } = q;
  // WHY through the alias (2026-12-19, review): a chat placed beside an older file resumes under a fresh id, so the plain id is not the chat's
  const chat = ui?.chatKeyFor(q.native ? 'native' : 'claude-code', id);
  return {
    takeover: async () => (takeover && ui && chat ? ui.carriedMode(chat) : null),
    recorded: async () => {
      if (!ui || !chat) return null;
      const mode = (await ui.settingsOf(chat)).permissionMode;
      return typeof mode === 'string' ? { mode, at: (await ui.settingTimesOf(chat)).permissionMode } : null;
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
  if (plan && 'talkOnly' in plan && plan.talkOnly) return false;   // chat-only never skips (session-manager.ts)
  // WHY no takeover source: that value is used once, by the start the takeover itself makes; reading it here would use it up.
  const from = resumeModeSources({ ui, native: false, id, folder: local, logOnly: !!(plan && 'note' in plan && plan.note) }, false);
  const deps = { setNativeMode: async () => {}, log: () => {} };
  // WHY run both ways through the launch's own function: equal answers mean the chat decides; different ones mean the caller's default does.
  const [off, on] = await Promise.all([false, true].map(async (skipPermissions) => !!(await resolveResumeMode({ provider: 'claude', resumeSessionId: id, skipPermissions }, from, deps)).skipPermissions));
  return off === on ? off : null;
}
