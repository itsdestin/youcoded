// Holds ownership handoffs for windows that cannot receive them yet: Electron drops a send to a renderer with no
// listener. A window pulls once mounted (DETACH_CLAIM_PENDING); before that transfers queue, after they push.
// Ids are `webContents.id`, not BrowserWindow.id (see windowFromWcId in main.ts).
export class PendingAcquireQueue<T> {
  private readonly queued = new Map<number, T[]>();

  private readonly ready = new Set<number>();

  /** True once the window has pulled — i.e. its renderer is listening. */
  isReady(windowId: number): boolean {
    return this.ready.has(windowId);
  }

  /** Hold a payload for a window that has not pulled yet. */
  enqueue(windowId: number, payload: T): void {
    const list = this.queued.get(windowId);
    if (list) list.push(payload);
    else this.queued.set(windowId, [payload]);
  }

  /** Mark ready and drain. A second call returns nothing, so a remount cannot replay a handoff. */
  claim(windowId: number): T[] {
    this.ready.add(windowId);
    const list = this.queued.get(windowId) ?? [];
    this.queued.delete(windowId);
    return list;
  }

  /** A reload keeps ownership and the queue, but its listener is gone. */
  suspend(windowId: number): void { this.ready.delete(windowId); }

  /** Drop a closed window's queue so it does not leak. */
  forget(windowId: number): void {
    this.queued.delete(windowId);
    this.ready.delete(windowId);
  }
}
