// The ids of automations changed on this device and not yet in the shared record (mesh-runs.ts), kept over a restart.
import path from 'node:path';
import { promises as fs } from 'node:fs';
import { atomicWrite } from '../atomic-write';

export function unsentFile(file: string): { list(): Promise<string[]>; add(id: string): Promise<void>; remove(id: string): Promise<void> } {
  let queue: Promise<unknown> = Promise.resolve();
  const list = async (): Promise<string[]> => {
    try { const v: unknown = JSON.parse(await fs.readFile(file, 'utf8')); return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []; }
    catch (err) { if ((err as NodeJS.ErrnoException).code === 'ENOENT' || err instanceof SyntaxError) return []; throw err; }
  };
  const change = (make: (ids: string[]) => string[]): Promise<void> => {
    const next = queue.then(async () => { await fs.mkdir(path.dirname(file), { recursive: true }); await atomicWrite(file, JSON.stringify(make(await list()))); });
    queue = next.catch(() => undefined /* benign: the caller has the failure */);
    return next;
  };
  return { list, add: (id) => change((ids) => [...ids.filter((x) => x !== id), id]), remove: (id) => change((ids) => ids.filter((x) => x !== id)) };
}
