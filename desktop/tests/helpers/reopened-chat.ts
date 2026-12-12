// Shared rig for the "reopen a saved chat" tests: run a real turn, save its events the way the app does, and read
// them back so a test can compare what the model remembered live with what a reopen rebuilds.
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { HarnessSession } from '../../src/main/harness/harness-session';
import { NativeHome } from '../../src/main/native-home';
import { SessionStore, type NativeSessionHeader } from '../../src/main/harness/session-store';
import type { TranscriptEvent } from '../../src/shared/types';
import { makeOpts } from './harness-fakes';
import { collect } from './harness-turn';

const HEADER: NativeSessionHeader = {
  v: 1, sessionId: 's-1', harnessId: 'chat',
  binding: { providerId: 'openrouter', modelId: 'm' }, cwd: 'C:/proj', createdAt: 1,
};

/** Save events through a REAL SessionStore and read them back: exactly what resume feeds the rebuild
 *  (streamed deltas folded to one event per part, tool events verbatim). */
export async function throughStore(events: TranscriptEvent[]): Promise<TranscriptEvent[]> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'yc-rebuild-'));
  try {
    const store = new SessionStore(new NativeHome(root));
    await store.create(HEADER);
    for (const e of events) await store.append(HEADER.cwd, { ...e, sessionId: 's-1' } as any);
    await store.flushAll();
    return store.readEvents('s-1', HEADER.cwd);
  } finally {
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
  }
}

/** Runs one real turn over `model`; returns what the model remembers (`live`), the raw events and the saved copy. */
export async function liveTurn(model: any, over: Parameters<typeof makeOpts>[0] = {}, text = 'go') {
  const session = new HarnessSession(makeOpts(over), async () => model as any);
  const events = collect(session);
  await session.send(text);
  return { session, events, live: (session as any).history as any[], saved: await throughStore(events) };
}
