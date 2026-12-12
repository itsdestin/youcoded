// The Restart-to-update question can sit in any window; that window going away must forget it.
import { describe, it, expect } from 'vitest';
import { createCloseRequestManager, createUpdatePromptTracker, UPDATE_REQUEST_KEY } from '../src/main/close-request-manager';

describe('createUpdatePromptTracker', () => {
  it('forgets the update question when the window showing it goes away, so the next ask prompts again', async () => {
    const manager = createCloseRequestManager({ genId: (() => { let n = 0; return () => `r${++n}`; })() });
    const tracker = createUpdatePromptTracker(manager);
    const pushes: unknown[] = [];
    tracker.shownIn(7);
    const first = manager.request(UPDATE_REQUEST_KEY, 1, (p) => pushes.push(p), { reason: 'update' });
    tracker.forget(8); // some other window: leaves the question alone
    expect(pushes).toHaveLength(1);
    tracker.forget(7);
    await expect(first).resolves.toEqual({ close: false });
    manager.request(UPDATE_REQUEST_KEY, 1, (p) => pushes.push(p), { reason: 'update' });
    expect(pushes).toHaveLength(2);
  });
});
