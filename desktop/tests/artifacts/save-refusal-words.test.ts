// @vitest-environment jsdom
// A save that cannot happen says why in words, never as an internal code.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { authorizeArtifactWrite } from '../../src/main/artifacts/write-authorization';
import { saveParkedDraft } from '../../src/renderer/components/artifact-views/ActiveArtifactView';

let root: string;
beforeEach(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ycd-save-words-'))); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

/** What the person is shown when the computer answers a save with `res`. */
async function shown(res: unknown): Promise<string> {
  (window as any).claude = { artifacts: { save: vi.fn().mockResolvedValue(res) } };
  const out = await saveParkedDraft({
    projectRoot: '/p', projectId: 'p', projectName: 'p', sessionId: 's', draft: 'x', baseMtimeMs: null, force: true,
    artifact: { id: 'a', kind: 'internal', path: 'docs/a.md' } as any,
  });
  return (out as { error: string }).error;
}

describe('saving a file whose folder is gone', () => {
  it('says the folder was moved or deleted', async () => {
    const res = await authorizeArtifactWrite({ projectRoot: root, fullPath: path.join(root, 'gone', 'a.md'), mustStayInRoot: true });
    expect(await shown(res)).toBe('Not saved: the folder this file was in was moved or deleted. Copy your text before closing.');
  });

  it('does not claim that for a file that is refused because it now leads outside the project', async () => {
    fs.symlinkSync(os.tmpdir(), path.join(root, 'out'));
    const res = await authorizeArtifactWrite({ projectRoot: root, fullPath: path.join(root, 'out', 'a.md'), mustStayInRoot: true });
    expect(await shown(res)).toBe('Not saved: YouCoded couldn’t find where this file belongs. Copy your text before closing.');
  });
});

describe('saving a locked file', () => {
  it('says it cannot be changed', async () => {
    expect(await shown({ ok: false, error: 'not-writable' })).toBe('Not saved: this file can’t be changed. It may be locked as read-only. Copy your text before closing.');
  });
});
