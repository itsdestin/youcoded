// Shared rig for the storage-policy tests: REAL MeshServices over the in-memory relay on a virtual clock (service-world.ts). Synthetic data only; temp folders only.
import fs from 'node:fs';
import path from 'node:path';
import { cc } from '../../src/main/mesh/store/fixtures';
import type { Fs } from '../../src/main/mesh/store/fsio';
import { serviceWorld } from './service-world';

export const DAY = 24 * 3600 * 1000;
export const SESSION = '1c9a3e52-6c1e-4f0a-9d57-3a1c2e4b7f10';
export const CHAT = `claude-code:${SESSION}`;
export const exchange = (n: number, s = SESSION): Buffer[] => [cc.user(`question ${n}`, { sessionId: s }), cc.block(`m${n}a`, 'tool_use', 'tool_use', { sessionId: s }), cc.toolResult(), cc.block(`m${n}b`, 'end_turn', 'text', { sessionId: s }), cc.turnDuration()];
export type World = ReturnType<typeof serviceWorld>;
export type Dev = Awaited<ReturnType<World['boot']>>;

export interface Rig {
  W: World; file: Buffer;
  drive<T>(p: Promise<T>): Promise<T>;
  /** Jump the clock by `days`, then let it run normally long enough for the clock guard to trust it again (an hour and a bit). */
  age(days: number): Promise<void>;
  /** Jump the clock and run only a moment (the clock guard has NOT settled). */
  jump(days: number): Promise<void>;
  fileOf(n: string): string;
  row(n: string, chat?: string): Promise<any>;
  bytes(n: string): Promise<Buffer>;
  stored(n: string): Promise<string>;
}

/** names[0] writes and hosts one chat of `exchanges` exchanges (5 lines each). Devices in `recent` are set to "recent"; the others stay on the default ("everything"). `storeFs`: a file system for one device's store. */
export async function setup(names: string[], recent: string[], o: { exchanges?: number; storeFs?: Record<string, Fs> } = {}): Promise<Rig> {
  const W = serviceWorld(names, { sweepEveryMs: 1e15 });   // the tests start every pass themselves
  for (const n of names) await W.boot(n, o.storeFs?.[n] ? { storeFs: o.storeFs[n] } : {});
  await W.devs[names[0]].svc.createSet();
  for (const n of names.slice(1)) await W.pair(names[0], n);
  await W.until(() => names.every((n) => W.devs[n].svc.status().rosterCount >= names.length + 1), 'everyone knows everyone', 120_000);
  const fileOf = (n: string): string => { const dir = path.join(W.devs[n].claudeDir, '-synthetic-project'); fs.mkdirSync(dir, { recursive: true }); return path.join(dir, `${SESSION}.jsonl`); };
  const k = o.exchanges ?? 3; const lines = k * 5;
  fs.writeFileSync(fileOf(names[0]), Buffer.concat(Array.from({ length: k }, (_, i) => exchange(i + 1)).flat()));
  await W.devs[names[0]].svc.chatFeedPoke();
  for (const n of names.slice(1)) await W.until(async () => (await W.devs[n].svc.chats()).find((r) => r.chatId === CHAT)?.versions[0]?.lines === lines, `${n} holds the chat`, 8_000);
  for (const n of recent) await W.devs[n].svc.setStorageMode('recent');
  const row = async (n: string, chat = CHAT): Promise<any> => (await W.devs[n].svc.chats()).find((r) => r.chatId === chat);
  async function drive<T>(p: Promise<T>): Promise<T> {
    let done = false; let val: T | undefined; let err: unknown;
    p.then((v) => { val = v; done = true; }, (e: unknown) => { err = e; done = true; });
    await W.until(() => done, 'the operation finishes', 900_000, 250);
    if (err) throw err;
    return val as T;
  }
  const jump = async (days: number): Promise<void> => { W.clock.jump(days * DAY); await W.elapse(30_000, 1_000); };
  return {
    W, drive, row, file: fs.readFileSync(fileOf(names[0])), fileOf, jump,
    // WHY the last line: the sweep refuses a chat that is not in sync (by name, correctly); under a busy machine the heads exchange after the jump had not finished, so the test waits for the state the rule needs
    age: async (days: number) => { await jump(days); await W.elapse(75 * 60_000, 60_000); await W.inSync(); },
    bytes: async (n: string) => { const r = await row(n); const v = r.versions[0]; return Buffer.concat(await W.devs[n].svc.chatLines(v.version, 0, v.lines)); },
    stored: async (n: string) => (await row(n))?.versions[0]?.stored,
  };
}
/** All files of a device's folder that match. */
export function walk(dir: string, pred: (p: string) => boolean, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const p = path.join(dir, e.name); if (e.isDirectory()) walk(p, pred, out); else if (pred(p)) out.push(p); }
  return out;
}
