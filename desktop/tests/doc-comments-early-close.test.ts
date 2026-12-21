// A chat's comment secret must stop working when the chat closes, also when it closes before its queue has finished starting.
import { EventEmitter } from 'node:events';
import { beforeEach, expect, it, vi } from 'vitest';

const started: Array<() => void> = [];
const live = new Map<string, string>(); // session -> secret the queue accepts
vi.mock('../src/main/doc-comments/pending-mutation-queue', () => ({
  startPendingMutationQueue: (id: string, _cwd: string, token: string) => new Promise<void>((r) => { started.push(() => { live.set(id, token); r(); }); }),
  stopPendingMutationQueue: async (id: string) => { live.delete(id); },
}));
import { wireDocCommentsSessionLifecycle } from '../src/main/doc-comments/session-lifecycle';

beforeEach(() => { started.length = 0; live.clear(); });

it('a chat closed while its queue is starting leaves no working secret', async () => {
  const manager = new EventEmitter(); wireDocCommentsSessionLifecycle(manager as any);
  manager.emit('doc-comments-mcp-attached', 'a', '/p', 'secret', 'server', '/nowhere/deploy');
  manager.emit('session-exit', 'a', 0);
  started[0]();
  await vi.waitFor(() => expect(live.size).toBe(0));
});

it('the same chat opened again in between keeps its new secret', async () => {
  const manager = new EventEmitter(); wireDocCommentsSessionLifecycle(manager as any);
  manager.emit('doc-comments-mcp-attached', 'a', '/p', 'old', 'server', '/nowhere/deploy');
  manager.emit('session-exit', 'a', 0);
  manager.emit('doc-comments-mcp-attached', 'a', '/p', 'new', 'server2', '/nowhere/deploy2');
  started[0](); started[1]();
  await new Promise((r) => setImmediate(r));
  expect(live.get('a')).toBe('new');
});
