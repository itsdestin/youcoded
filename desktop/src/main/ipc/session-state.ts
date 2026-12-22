// Per-session maps shared by several handler groups. The runtime owns ONE copy; a copy per file would split
// the state (one group starts a topic watcher another must stop).
import type * as fs from 'fs';
import { createProvisionalTitles } from '../native-resume-title';

export interface SessionState {
  /** desktop session id -> Claude Code (or native, identity-mapped) conversation id. */
  sessionIdMap: Map<string, string>;
  /** Last model id written per CLAUDE session id, to skip repeats. */
  lastModelSeen: Map<string, string>;
  /** Auto-title topic-file watchers (fs watcher, or the polling interval fallback), by desktop id. */
  topicWatchers: Map<string, fs.FSWatcher | NodeJS.Timeout>;
  /** Last topic APPLIED as a title per desktop id (only set when the title was really applied). */
  lastTopics: Map<string, string>;
  /** Opening-words names for resumed, never-titled native sessions (native-resume-title.ts). */
  provisionalResumeTitles: ReturnType<typeof createProvisionalTitles>;
  /** Quit teardown: close every topic watcher and forget all mappings. */
  dispose(): void;
}

export function createSessionState(): SessionState {
  const state: SessionState = {
    sessionIdMap: new Map(),
    lastModelSeen: new Map(),
    topicWatchers: new Map(),
    lastTopics: new Map(),
    provisionalResumeTitles: createProvisionalTitles(),
    dispose() {
      for (const watcher of state.topicWatchers.values()) {
        if (typeof (watcher as fs.FSWatcher).close === 'function') {
          (watcher as fs.FSWatcher).close();
        } else {
          clearInterval(watcher as NodeJS.Timeout);
        }
      }
      state.topicWatchers.clear();
      state.lastTopics.clear();
      state.sessionIdMap.clear();
    },
  };
  return state;
}
