// "Resume session" for a chat held by another device did nothing when clicked: the "Resume this chat to read it." message filled the whole sheet and sat on top of the button (found by hit-testing the
// real window: the element under the button's centre was the message box). A layout cannot be hit-tested in jsdom, so this pins the one rule that fixes it: the box is only words and lets clicks through.
import { describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';

describe('resume preview message for a chat with nothing to read here', () => {
  it('lets clicks through to the action card under it', () => {
    const src = fs.readFileSync(path.join(__dirname, '../../src/renderer/components/ResumeBrowser.tsx'), 'utf8');
    const at = src.indexOf('{meshNoPreview(s) && s.mesh && (');
    expect(at).toBeGreaterThan(0);
    expect(src.slice(at, at + 900)).toMatch(/absolute inset-0 flex items-center justify-center px-8 pointer-events-none/);
  });
});
