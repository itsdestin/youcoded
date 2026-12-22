// Fans the watcher's change report out to every window and phone. The request channels are in
// main/ipc/doc-comments.ts.
import { initDocCommentsWatcher } from './doc-comments-watcher';
import { IPC } from '../../shared/backend-contract';

export interface DocCommentsPushDeps {
  /** A window not showing the path ignores the push. */
  getAllWebContents: () => Array<{ isDestroyed(): boolean; send(channel: string, ...args: unknown[]): void }>;
  /** Absent when there is no remote server. */
  remoteBroadcast?: (msg: { type: string; payload: unknown }) => void;
}

export function wireDocCommentsPush(deps: DocCommentsPushDeps): void {
  initDocCommentsWatcher((sourcePath, projectRoot) => {
    // `projectRoot` tells apart two projects with the same relative path.
    const payload = { path: sourcePath, projectRoot };
    for (const wc of deps.getAllWebContents()) {
      if (!wc.isDestroyed()) wc.send(IPC.DOC_COMMENTS_CHANGED, payload);
    }
    deps.remoteBroadcast?.({ type: IPC.DOC_COMMENTS_CHANGED, payload });
  });
}
