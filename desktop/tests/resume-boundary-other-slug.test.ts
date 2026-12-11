// A chat whose project was COPIED to this device is resumed in this device's own folder, but Claude Code keeps appending to the transcript under the slug of the folder the chat was written in on the other device.
// The chat view must follow THAT file (project-copy switch, live two-copy test U1: earlier messages gone, replies never shown).
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { findResumeBoundary, chooseTranscriptPath } from '../src/main/transcript-page-source';
import { ccProjectSlug } from '../src/main/slug-encoding';

const ID = 'conv-1';
let home: string; let prev: string | undefined; let prevProfile: string | undefined;
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-slug-'));
  prev = process.env.HOME; prevProfile = process.env.USERPROFILE;
  process.env.HOME = home; process.env.USERPROFILE = home;
});
afterEach(() => {
  if (prev === undefined) delete process.env.HOME; else process.env.HOME = prev;
  if (prevProfile === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prevProfile;
  fs.rmSync(home, { recursive: true, force: true });
});
const put = (cwd: string, text: string): string => {
  const dir = path.join(os.homedir(), '.claude', 'projects', ccProjectSlug(cwd));
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, `${ID}.jsonl`); fs.writeFileSync(f, text); return f;
};

describe('resolving the transcript of a resumed conversation by its id', () => {
  it('finds the file under the folder\'s own slug first', async () => {
    const own = put('/home/b/projT', 'x'.repeat(20));
    put('/home/a/projT', 'y'.repeat(10));
    expect((await findResumeBoundary('/home/b/projT', ID))?.jsonlPath).toBe(own);
  });
  it('finds the file under ANOTHER slug when the new folder holds none (the copied project)', async () => {
    const theirs = put('/home/a/projT', 'y'.repeat(10));
    fs.mkdirSync(path.join(os.homedir(), '.claude', 'projects', ccProjectSlug('/home/b/projT')), { recursive: true }); // the new folder's slug is an EMPTY directory
    const b = await findResumeBoundary('/home/b/projT', ID);
    expect(b).toEqual({ jsonlPath: theirs, offset: 10 });
    // and the watcher follows that file when Claude Code reports a path that does not exist
    const reported = path.join(os.homedir(), '.claude', 'projects', ccProjectSlug('/home/b/projT'), `${ID}.jsonl`);
    expect(chooseTranscriptPath(reported, b!.jsonlPath, ID)).toBe(theirs);
  });
  it('knows nothing for an id that is nowhere, and refuses an id that could shape a path', async () => {
    expect(await findResumeBoundary('/home/b/projT', ID)).toBeNull();
    expect(await findResumeBoundary('/home/b/projT', '../x')).toBeNull();
  });
});
