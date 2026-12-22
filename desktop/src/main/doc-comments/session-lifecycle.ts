// Starts and stops the Word/Excel request queue with each Claude Code chat. Done with listeners, not in
// SessionManager, so SessionManager tests (which share os.tmpdir() as cwd) start no real watcher.
//
// It hangs off `doc-comments-mcp-attached`, not `session-created`: only that private event carries the
// chat's secret token, and only after a successful deploy. Each chat's cwd and deploy folder are
// remembered here because `session-exit` can fire after getSession(id) is already empty.
import fs from 'fs';
import type { SessionManager } from '../session-manager';
import { log } from '../logger';
import { startPendingMutationQueue, stopPendingMutationQueue } from './pending-mutation-queue';

export function wireDocCommentsSessionLifecycle(sessionManager: SessionManager): void {
  const docCommentsQueueCwds = new Map<string, string>();
  const docCommentsDeployDirs = new Map<string, string>();
  sessionManager.on('doc-comments-mcp-attached', (sessionId: string, cwd: string, token: string, _serverId: string, deployDir: string) => {
    docCommentsQueueCwds.set(sessionId, cwd);
    docCommentsDeployDirs.set(sessionId, deployDir);
    // WHY asked again once the start is through: a chat closed in its first moments is stopped before the queue knows it, and its secret
    // would then work until the app quits. A chat opened again under the same id keeps its new one.
    void startPendingMutationQueue(sessionId, cwd, token).then(() => { if (!docCommentsQueueCwds.has(sessionId)) return stopPendingMutationQueue(sessionId, cwd); });
  });
  sessionManager.on('session-exit', (sessionId: string) => {
    const cwd = docCommentsQueueCwds.get(sessionId);
    if (cwd !== undefined) {
      docCommentsQueueCwds.delete(sessionId);
      void stopPendingMutationQueue(sessionId, cwd);
    }
    const deployDir = docCommentsDeployDirs.get(sessionId);
    if (deployDir !== undefined) {
      docCommentsDeployDirs.delete(sessionId);
      // Fire-and-forget, same shape as stopPendingMutationQueue above.
      fs.promises.rm(deployDir, { recursive: true, force: true })
        .catch((e) => log('WARN', 'IPC', 'doc-comments deploy dir cleanup failed', { sessionId, error: String(e) }));
    }
  });
}
