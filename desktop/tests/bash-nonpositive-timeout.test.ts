// A timeout of 0 or a negative number must fall back to the default rather
// than firing the timer immediately.
import { describe, it, expect } from 'vitest';
import * as os from 'os';
import { BashTool } from '../src/main/harness/tools/bash';
import type { ToolContext } from '../src/main/harness/tools/types';

const posix = process.platform !== 'win32';
function ctx(): ToolContext {
  return { sessionId: 'bash-nonpos-timeout', cwd: os.tmpdir(), signal: new AbortController().signal, readRegistry: new Map(), todos: [], toolCallId: 'toolu_x' } as ToolContext;
}

describe.skipIf(!posix)('Bash non-positive timeout', () => {
  for (const t of [0, -5]) {
    it(`timeout ${t} runs the command to completion`, async () => {
      const r = await BashTool.execute({ command: 'sleep 0.3; echo DONE', timeout: t }, ctx());
      expect(r.isError).toBeFalsy();
      expect(r.text).toContain('DONE');
      expect(r.text).not.toContain('timed out');
    });
  }
});
