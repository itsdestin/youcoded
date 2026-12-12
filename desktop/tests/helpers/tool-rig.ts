// Shared setup for the assistant's core tool tests: a fresh temp folder as the
// workspace and a fresh tool context (read-registry, to-do list) per test.
import { beforeEach, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { ToolContext } from '../../src/main/harness/tools/types';

// PER-PROCESS id: Bash spill files land under os.tmpdir() outside the HOME sandbox, so a shared id let
// concurrent test runs delete each other's spills.
export const TEST_SESSION_ID = `test-${process.pid}`;

export function makeCtx(cwd: string, signal?: AbortSignal): ToolContext {
  return { sessionId: TEST_SESSION_ID, cwd, signal: signal ?? new AbortController().signal, readRegistry: new Map(), todos: [] };
}

/** Registers the per-test folder lifecycle; read `.dir` / `.ctx` inside tests. */
export function toolSandbox() {
  const box = { dir: '', ctx: undefined as unknown as ToolContext };
  beforeEach(() => {
    box.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'native-tools-'));
    box.ctx = makeCtx(box.dir);
  });
  afterEach(() => {
    try { fs.rmSync(box.dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 }); } catch { /* best-effort */ }
  });
  return box;
}
