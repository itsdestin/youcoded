// Claude Code's Auto-Title hook writes each conversation's name to ~/.claude/topics/topic-<id>. This follows that
// file for every open chat: fs.watch, with a 2 s poll while the file does not exist yet.
import fs from 'fs';
import path from 'path';
import { mutateNamingRecord } from './conversations/service';
import type { SessionState } from './ipc/session-state';
import type { NativeRuntime } from './create-runtime';

export interface TopicWatchDeps {
  topicDir: string;
  /** Desktop session id -> its watcher or poll timer, and the last topic handled (session-state.ts). */
  topicWatchers: SessionState['topicWatchers'];
  lastTopics: SessionState['lastTopics'];
  applyAutomaticTitle: NativeRuntime['applyAutomaticTitle'];
}

export function createClaudeTopicWatch(deps: TopicWatchDeps) {
  const { topicDir, topicWatchers, lastTopics, applyAutomaticTitle } = deps;

  async function readTopicFile(claudeSessionId: string): Promise<string | null> {
    try {
      return (await fs.promises.readFile(path.join(topicDir, `topic-${claudeSessionId}`), 'utf8')).trim() || null;
    } catch {
      return null; // not written yet
    }
  }

  // The hook's name is free but still automatic: same ownership gate and persist-then-paint as other automatic names.
  async function applyTopic(desktopId: string, claudeId: string, topic: string): Promise<void> {
    try {
      const applied = await applyAutomaticTitle(desktopId, claudeId, 'claude', topic);
      // Recorded even when refused (the person named it), or the poll re-checks ownership every 2 s for good.
      lastTopics.set(desktopId, topic);
      if (!applied) return;
      // A topic that landed counts as a review: the next one is the next scheduled one.
      await mutateNamingRecord('claude', claudeId, (cur) => ({
        ...cur, reviewed: Math.max(cur.reviewed, cur.replies),
      }));
    } catch { /* best-effort: the next topic write retries */ }
  }

  const isNews = (desktopId: string, topic: string | null): topic is string =>
    !!topic && topic !== 'New Session' && topic !== lastTopics.get(desktopId);

  // Every read below re-checks that its watcher is still current: a /clear or exit may have replaced it meanwhile.
  function attachTopicWatch(desktopId: string, claudeId: string) {
    try {
      const watcher: fs.FSWatcher = fs.watch(path.join(topicDir, `topic-${claudeId}`), { persistent: false }, (eventType) => {
        // The hook's daily prune recreates old files on a new inode: Linux reports 'rename' and the watch goes dead
        // without an 'error'.
        if (eventType === 'rename') {
          watcher.close();
          if (topicWatchers.get(desktopId) === watcher) { topicWatchers.delete(desktopId); startPolling(desktopId, claudeId); }
          return;
        }
        void readTopicFile(claudeId).then((topic) => {
          if (topicWatchers.get(desktopId) !== watcher) return;
          if (isNews(desktopId, topic)) void applyTopic(desktopId, claudeId, topic);
        });
      });
      watcher.on('error', () => {
        watcher.close();
        if (topicWatchers.get(desktopId) === watcher) topicWatchers.delete(desktopId);
        startPolling(desktopId, claudeId);
      });
      topicWatchers.set(desktopId, watcher);
    } catch {
      startPolling(desktopId, claudeId); // no file yet, or fs.watch unavailable
    }
  }

  function startPolling(desktopId: string, claudeId: string) {
    if (topicWatchers.has(desktopId)) return;
    const interval = setInterval(() => {
      void readTopicFile(claudeId).then((topic) => {
        if (topicWatchers.get(desktopId) !== interval) return;
        if (isNews(desktopId, topic)) void applyTopic(desktopId, claudeId, topic);
        // The file exists now: hand back to fs.watch (which falls back here if it fails).
        if (topic !== null && topicWatchers.get(desktopId) === interval) {
          clearInterval(interval);
          topicWatchers.delete(desktopId);
          attachTopicWatch(desktopId, claudeId);
        }
      });
    }, 2000);
    topicWatchers.set(desktopId, interval);
  }

  return {
    start(desktopId: string, claudeId: string): void {
      if (topicWatchers.has(desktopId)) return;
      void readTopicFile(claudeId).then((initial) => {
        if (!topicWatchers.has(desktopId)) return;
        if (initial && initial !== 'New Session') void applyTopic(desktopId, claudeId, initial);
      });
      attachTopicWatch(desktopId, claudeId);
    },
    stop(desktopId: string): void {
      const watcher = topicWatchers.get(desktopId);
      if (!watcher) return;
      if (typeof (watcher as fs.FSWatcher).close === 'function') (watcher as fs.FSWatcher).close();
      else clearInterval(watcher as NodeJS.Timeout);
      topicWatchers.delete(desktopId);
      lastTopics.delete(desktopId);
    },
  };
}
